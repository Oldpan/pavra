import type { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  PAVRA_TOPIC_REFRESH_MS,
  type PavraFeedBriefResult,
  type PavraJournalChange,
  type PavraJournalItem,
  type PavraSpacePage,
} from "@t3tools/contracts/pavraJournal";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import { assistantWorkspaceStore } from "./assistantWorkspace.ts";
import { AssistantFileError } from "./assistantHome.ts";
import { chatPinStore, type StoredChatPins } from "./chatPinStore.ts";
import { goalMetaStore } from "./goalMetaStore.ts";
import { dueTopics, finishTopic, mergeItems } from "./journalChanges.ts";
import {
  appendDigests,
  appendInstructionDigests,
  digestBatch,
  distillTasteThemeTags,
  eligibleExchanges,
  isSensitivePersonalClause,
  regenerateDigestBatch,
  sanitizeSavedExcerptForEditorial,
  topicBatch,
  type Exchange,
} from "./journalDigest.ts";
import {
  buildFeedGuidanceBlock,
  buildNewsBriefGuidance,
  FEED_REGENERATE_COOLDOWN_MS,
  feedBriefFile,
} from "./feedBriefStore.ts";
import {
  maybeSynthesizeTasteProjection,
  runScoredIdeasDiscovery,
  runTwoStageFeedResearch,
} from "./feedResearch.ts";
import {
  buildTasteSignalsBlock,
  feedTasteFile,
  type StoredEditorialProvenance,
  type StoredFeedEnrichment,
  type StoredPreferencesProjection,
} from "./feedTasteStore.ts";
import { ideaExecutionsStore, type StoredIdeaExecutionEntry } from "./ideaExecutionsStore.ts";
import { pruneBriefing } from "./briefing.ts";
import { conversationFile, pageForEditor, type Conversation } from "./journalStore.ts";
import {
  fingerprintSourceHandle,
  sha256Hex,
  stableSavedExcerptRef,
  textMatchesExclusionLookup,
  type ExclusionLookup,
} from "./memoryRedaction.ts";
import {
  buildExclusionLookup,
  memoryVersionStore,
  mergeExclusionLookups,
  readMemoryPaused,
  readPausedRanges,
  type MemoryExclusionsStore,
} from "./memoryVersioning.ts";
import {
  editionKindForDate,
  isWakingEditionSlot,
  localEditionDateSlug,
  nextScheduledSlotMs,
  proactiveEditionsStore,
  type ParsedProactivePolicy,
} from "./proactiveEditions.ts";
import { fetchTopicNews } from "./topicNews.ts";
import type { JournalWriter } from "./JournalWriter.ts";
import type { PavraAssistant } from "./PavraAssistant.ts";
import type { PavraBackgroundRunner } from "./PavraBackgroundRunner.ts";
import type { PavraWebResearch } from "./pavraWebResearch.ts";

interface ScheduleInput {
  readonly assistant: PavraAssistant["Service"];
  readonly threads: ThreadManagementServiceShape;
  readonly writer: JournalWriter["Service"];
  readonly runner?: PavraBackgroundRunner["Service"] | undefined;
  readonly webResearch?: PavraWebResearch["Service"] | undefined;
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
  const pendingFollowUpRegenerate = new Set<ThreadId>();
  const deferredRegenAt = new Map<ThreadId, number>();
  const visitTriggerPending = new Set<ThreadId>();
  const lastVisitCheckAt = new Map<ThreadId, number>();
  const briefChangedRegen = new Set<ThreadId>();
  const generating = new Set<ThreadId>();
  const requests = yield* Queue.sliding<void>(1);
  const isGenerating = (id: ThreadId) =>
    generating.has(id) || regenerateRequested.has(id) || pendingFollowUpRegenerate.has(id);
  const requestRegenerate = Effect.fnUntraced(function* (
    id: ThreadId,
    options?: {
      readonly queueIfBusy?: boolean;
      readonly bypassCooldown?: boolean;
      readonly notBeforeMs?: number;
    },
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (options?.notBeforeMs !== undefined && options.notBeforeMs > nowMs && !generating.has(id)) {
      deferredRegenAt.set(id, options.notBeforeMs);
      briefChangedRegen.add(id);
      scheduled.set(id, { key: "", at: options.notBeforeMs });
      yield* Queue.offer(requests, undefined);
      return true;
    }
    if (options?.bypassCooldown) {
      briefChangedRegen.add(id);
    }
    deferredRegenAt.delete(id);
    if (generating.has(id)) {
      if (options?.queueIfBusy) {
        pendingFollowUpRegenerate.add(id);
        yield* input.notify;
        return true;
      }
      return false;
    }
    if (regenerateRequested.has(id)) return false;
    regenerateRequested.add(id);
    dirty.add(id);
    yield* input.notify;
    yield* Queue.offer(requests, undefined);
    return true;
  });
  const notifyFeedVisit = Effect.fnUntraced(function* (id: ThreadId) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const lastChecked = lastVisitCheckAt.get(id) ?? 0;
    if (nowMs - lastChecked < 30 * 60_000) return;
    lastVisitCheckAt.set(id, nowMs);
    visitTriggerPending.add(id);
    dirty.add(id);
    yield* Queue.offer(requests, undefined);
  });
  const invalidate = Effect.fnUntraced(function* (id: ThreadId, change: PavraJournalChange) {
    if (
      change.action === "briefFocus" ||
      change.action === "briefRead" ||
      change.action === "briefFeedback" ||
      change.action === "setFeedBrief" ||
      change.action === "regenerateFeed" ||
      change.action === "visitFeed" ||
      change.action === "feedReaction" ||
      change.action === "deleteFeedItem" ||
      change.action === "reorderFeed" ||
      change.action === "ideaFeedback" ||
      change.action === "activateIdea" ||
      change.action === "executeIdea" ||
      change.action === "resetIdeas" ||
      change.action === "checkHeartbeatNow"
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
    for (const [tid, dueAt] of deferredRegenAt) {
      if (!allowed.has(tid)) {
        deferredRegenAt.delete(tid);
      } else if (dueAt <= now) {
        deferredRegenAt.delete(tid);
        if (!generating.has(tid) && !regenerateRequested.has(tid)) {
          regenerateRequested.add(tid);
          dirty.add(tid);
          yield* input.notify;
        }
      }
    }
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
      const { manualRegenerate, bypassBriefCooldown } = yield* lock(
        Effect.sync(() => {
          if (!regenerateRequested.has(id)) {
            return { manualRegenerate: false, bypassBriefCooldown: false };
          }
          generating.add(id);
          regenerateRequested.delete(id);
          const bypass = briefChangedRegen.delete(id);
          return { manualRegenerate: true, bypassBriefCooldown: bypass };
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
        const versionStore = memoryVersionStore(stateDir);
        const memoryPaused = yield* file(() => readMemoryPaused(stateDir, binding.id));
        const pausedRanges = yield* file(() => readPausedRanges(stateDir, binding.id));
        // Fail closed on corrupt exclusions.json so forgotten exchanges never enter digest/Feed;
        // if chat-pins is unreadable, fail closed on ALL side-chat-originated saved excerpts/goals.
        const initialExclusionsStore = yield* file(() => versionStore.readExclusions(binding.id));
        const initialPinOutcome = yield* file(() => chatPinStore(stateDir).read(binding.id)).pipe(
          Effect.result,
        );
        const initialPinState = Result.isSuccess(initialPinOutcome)
          ? initialPinOutcome.success
          : null;
        const initialExclusions = buildExclusionLookup(initialExclusionsStore, id);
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
            !bypassBriefCooldown &&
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

        const exclusionsRevisionKey = (storeData: MemoryExclusionsStore): string =>
          `${storeData.exclusions.length}:${sha256Hex(storeData.exclusions.map((e) => e.id).join(","))}`;

        const isProvenanceLinkExcluded = (
          link: StoredEditorialProvenance,
          exclStore: MemoryExclusionsStore,
          baseLookup: ExclusionLookup,
          extraScopes?: ReadonlySet<ThreadId>,
        ): boolean => {
          const itemHandle =
            link.kind === "idea" ? `idea:${id}:${link.itemId}` : `feed:${id}:${link.itemId}`;
          if (baseLookup.sourceHandleHashes.has(fingerprintSourceHandle(itemHandle))) return true;
          const msgIds = [
            link.requestMessageId,
            link.answerMessageId,
            ...(link.extraMessageIds ?? []),
          ];
          const scopeIds = new Set<ThreadId>([id, binding.threadId]);
          if (extraScopes) {
            for (const s of extraScopes) scopeIds.add(s);
          }
          let mergedLookup = baseLookup;
          for (const scopeTid of scopeIds) {
            if (scopeTid !== id) {
              mergedLookup = mergeExclusionLookups(
                mergedLookup,
                buildExclusionLookup(exclStore, scopeTid),
              );
            }
          }
          for (const scopeTid of scopeIds) {
            for (const msgId of msgIds) {
              if (
                mergedLookup.sourceHandleHashes.has(
                  fingerprintSourceHandle(`message:${scopeTid}:${msgId}`),
                ) ||
                mergedLookup.sourceHandleHashes.has(
                  fingerprintSourceHandle(`chat:${scopeTid}:${msgId}`),
                )
              ) {
                return true;
              }
            }
          }
          return false;
        };

        const isEnrichmentExcluded = (
          enrichment: StoredFeedEnrichment,
          lookup: ExclusionLookup,
        ): boolean => {
          if (
            textMatchesExclusionLookup(enrichment.kicker, lookup) ||
            textMatchesExclusionLookup(enrichment.emoji, lookup) ||
            textMatchesExclusionLookup(enrichment.whyDidISeeThis, lookup) ||
            textMatchesExclusionLookup(enrichment.category, lookup)
          ) {
            return true;
          }
          for (const src of enrichment.sources ?? []) {
            if (
              textMatchesExclusionLookup(src.title, lookup) ||
              textMatchesExclusionLookup(src.publisher, lookup) ||
              isSensitivePersonalClause(src.title)
            ) {
              return true;
            }
          }
          return false;
        };

        const isIdeaMetaExcluded = (
          meta: StoredIdeaExecutionEntry,
          lookup: ExclusionLookup,
        ): boolean => {
          if (
            lookup.sourceHandleHashes.has(
              fingerprintSourceHandle(`idea:${meta.threadId}:${meta.itemId}`),
            )
          ) {
            return true;
          }
          return (
            textMatchesExclusionLookup(meta.actionPlan?.title, lookup) ||
            textMatchesExclusionLookup(meta.actionPlan?.detail, lookup) ||
            textMatchesExclusionLookup(meta.actionPlan?.prompt, lookup) ||
            textMatchesExclusionLookup(meta.error, lookup)
          );
        };

        const isJournalItemExcludedByLookup = (
          item: PavraJournalItem,
          kind: "feed" | "idea",
          exclStore: MemoryExclusionsStore,
          lookup: ExclusionLookup,
        ): boolean => {
          let itemLookup = lookup;
          const handles: string[] = [
            kind === "idea" ? `idea:${id}:${item.id}` : `feed:${id}:${item.id}`,
            ...(kind === "feed" ? [`brief:${id}:${item.id}`] : []),
          ];
          if (item.source.kind === "message") {
            if (item.source.threadId !== id) {
              itemLookup = mergeExclusionLookups(
                itemLookup,
                buildExclusionLookup(exclStore, item.source.threadId),
              );
            }
            handles.push(
              `message:${item.source.threadId}:${item.source.messageId}`,
              `chat:${item.source.threadId}:${item.source.messageId}`,
            );
          } else if (item.source.kind === "task") {
            handles.push(`task:${item.source.taskId}`);
          }
          if (handles.some((h) => itemLookup.sourceHandleHashes.has(fingerprintSourceHandle(h)))) {
            return true;
          }
          return (
            textMatchesExclusionLookup(item.title, itemLookup) ||
            textMatchesExclusionLookup(item.detail, itemLookup)
          );
        };

        const isGeneratedItemExcluded = (params: {
          readonly item: PavraJournalItem;
          readonly kind: "feed" | "idea";
          readonly exclStore: MemoryExclusionsStore;
          readonly lookup: ExclusionLookup;
          readonly extraScopes?: ReadonlySet<ThreadId>;
          readonly provenanceByItemId: ReadonlyMap<string, StoredEditorialProvenance>;
          readonly enrichmentByItemId?: ReadonlyMap<string, StoredFeedEnrichment>;
          readonly ideaMetaByItemId?: ReadonlyMap<string, StoredIdeaExecutionEntry>;
        }): boolean => {
          const { item, kind, exclStore, lookup } = params;
          if (isJournalItemExcludedByLookup(item, kind, exclStore, lookup)) {
            return true;
          }
          const itemLookup =
            item.source.kind === "message" && item.source.threadId !== id
              ? mergeExclusionLookups(lookup, buildExclusionLookup(exclStore, item.source.threadId))
              : lookup;
          const prov = params.provenanceByItemId.get(item.id);
          if (prov && isProvenanceLinkExcluded(prov, exclStore, itemLookup, params.extraScopes)) {
            return true;
          }
          if (kind === "feed") {
            const enr = params.enrichmentByItemId?.get(item.id);
            if (enr && isEnrichmentExcluded(enr, itemLookup)) return true;
          } else {
            const meta = params.ideaMetaByItemId?.get(item.id);
            if (meta && isIdeaMetaExcluded(meta, itemLookup)) return true;
          }
          return false;
        };

        const persistValidatedTasteProjection = Effect.fnUntraced(function* (params: {
          readonly projected: StoredPreferencesProjection;
          readonly preExclRevKey: string;
          readonly preExclusionEpoch: number;
          readonly contributingSideThreads?: ReadonlySet<ThreadId>;
          readonly contributingSourceHandles?: ReadonlySet<string>;
          readonly contributingSideInputs?: ReadonlyArray<{
            readonly threadId: ThreadId;
            readonly text: string;
          }>;
          readonly isPausedNow: Effect.Effect<boolean>;
          readonly updatedAt: IsoDateTime;
        }): Effect.fn.Return<boolean> {
          return yield* lock(
            Effect.gen(function* () {
              if (yield* params.isPausedNow) return false;
              const [liveExclStore, liveManifest] = yield* Effect.all([
                file(() => versionStore.readExclusions(binding.id)),
                file(() => versionStore.readManifestRaw(binding.id)).pipe(
                  Effect.orElseSucceed(() => null),
                ),
              ]);
              // Abort persistence if ANY Forget occurred mid-flight while LLM synthesized the projection!
              if (exclusionsRevisionKey(liveExclStore) !== params.preExclRevKey) {
                return false;
              }
              if (liveManifest && (liveManifest.exclusionEpoch ?? 0) !== params.preExclusionEpoch) {
                return false;
              }
              const baseLookup = buildExclusionLookup(liveExclStore, id);
              let liveLookup = baseLookup;
              const sideLookupCache = new Map<ThreadId, ExclusionLookup>();
              const sideLookupFor = (sideTid: ThreadId): ExclusionLookup => {
                let cached = sideLookupCache.get(sideTid);
                if (!cached) {
                  cached = buildExclusionLookup(liveExclStore, sideTid);
                  sideLookupCache.set(sideTid, cached);
                }
                return cached;
              };
              if (params.contributingSideThreads && params.contributingSideThreads.size > 0) {
                const liveGuardOutcome = yield* Effect.all([
                  file(() => assistantWorkspaceStore(stateDir).read(binding)),
                  file(() => chatPinStore(stateDir).read(binding.id)),
                ]).pipe(Effect.result);
                if (Result.isFailure(liveGuardOutcome)) {
                  return false;
                }
                const [liveWsForGuard, livePinsForGuard] = liveGuardOutcome.success;
                const liveInactiveSideChats = new Set<ThreadId>(
                  livePinsForGuard.deletedThreadIds.filter((tid) => tid !== binding.threadId),
                );
                for (const chat of liveWsForGuard.chats) {
                  if (chat.archived && chat.threadId !== binding.threadId) {
                    liveInactiveSideChats.add(chat.threadId);
                  }
                }
                for (const sideTid of params.contributingSideThreads) {
                  if (liveInactiveSideChats.has(sideTid)) {
                    return false;
                  }
                  liveLookup = mergeExclusionLookups(liveLookup, sideLookupFor(sideTid));
                }
                if (params.contributingSourceHandles && params.contributingSourceHandles.size > 0) {
                  for (const handle of params.contributingSourceHandles) {
                    if (liveLookup.sourceHandleHashes.has(fingerprintSourceHandle(handle))) {
                      return false;
                    }
                  }
                }
              }
              if (params.contributingSideInputs && params.contributingSideInputs.length > 0) {
                for (const row of params.contributingSideInputs) {
                  const sideLookup = sideLookupFor(row.threadId);
                  if (
                    textMatchesExclusionLookup(row.text, sideLookup) ||
                    textMatchesExclusionLookup(row.text, baseLookup)
                  ) {
                    return false;
                  }
                }
              }
              if (
                isSensitivePersonalClause(params.projected.summary) ||
                textMatchesExclusionLookup(params.projected.summary, liveLookup)
              ) {
                return false;
              }
              yield* file(() =>
                tasteStore.update((curTaste) => ({
                  ...curTaste,
                  sequence: curTaste.sequence + 1,
                  preferencesProjection: params.projected,
                  updatedAt: params.updatedAt,
                })),
              );
              return true;
            }),
          ).pipe(Effect.orElseSucceed(() => false));
        });

        const buildEditorialContextFromState = (
          ws: typeof workspace,
          pinState: StoredChatPins | null,
          goalMetaAvailableFlag: boolean,
          metaMap: ReadonlyMap<string, { readonly status?: string | undefined }>,
          briefState: typeof storedBrief,
          tasteState: typeof storedTaste,
          exclusionsStore: MemoryExclusionsStore,
          exclusions: ExclusionLookup,
        ) => {
          const deletedThreads = new Set<ThreadId>(pinState?.deletedThreadIds ?? []);
          const archivedChats = new Set<ThreadId>(
            ws.chats.filter((c) => c.archived).map((c) => c.threadId),
          );
          const isInactiveOriginSideChat = (originTid: ThreadId | undefined): boolean =>
            originTid !== undefined &&
            originTid !== binding.threadId &&
            (pinState === null || deletedThreads.has(originTid) || archivedChats.has(originTid));
          const originLookupCache = new Map<string, ExclusionLookup>([[id, exclusions]]);
          const lookupForScope = (scopeTid: ThreadId): ExclusionLookup => {
            let cached = originLookupCache.get(scopeTid);
            if (!cached) {
              cached = buildExclusionLookup(exclusionsStore, scopeTid);
              originLookupCache.set(scopeTid, cached);
            }
            return cached;
          };

          const isSavedEntryExcluded = (entry: (typeof ws.saved)[number]): boolean => {
            if (
              entry.source.kind === "message" &&
              isInactiveOriginSideChat(entry.source.threadId)
            ) {
              return true;
            }
            const ref = stableSavedExcerptRef(entry.source, entry.text);
            const handles: string[] = [ref];
            const scopes = new Set<ThreadId>([id, binding.threadId]);
            if (entry.source.kind === "message") {
              scopes.add(entry.source.threadId);
              handles.push(
                `message:${entry.source.threadId}:${entry.source.messageId}`,
                `chat:${entry.source.threadId}:${entry.source.messageId}`,
              );
            } else if (entry.source.kind === "task") {
              handles.push(`task:${entry.source.taskId}`);
            }
            for (const scopeTid of scopes) {
              const scopeLookup = lookupForScope(scopeTid);
              if (
                handles.some((h) => scopeLookup.sourceHandleHashes.has(fingerprintSourceHandle(h)))
              ) {
                return true;
              }
              if (textMatchesExclusionLookup(entry.text, scopeLookup)) {
                return true;
              }
            }
            return false;
          };
          const contributingSideThreads = new Set<ThreadId>();
          const contributingSideSourceHandles = new Set<string>();
          const contributingSideInputs: Array<{
            readonly threadId: ThreadId;
            readonly text: string;
          }> = [];
          const seenSideInputs = new Set<string>();
          const recordContributingSideThread = (tid: ThreadId | undefined) => {
            if (tid && tid !== binding.threadId) {
              contributingSideThreads.add(tid);
            }
          };
          const recordContributingSideInput = (
            tid: ThreadId | undefined,
            text: string | undefined,
          ) => {
            if (!tid || tid === binding.threadId) return;
            const trimmed = text?.trim();
            if (!trimmed) return;
            const dedupeKey = `${tid}\0${trimmed}`;
            if (seenSideInputs.has(dedupeKey)) return;
            seenSideInputs.add(dedupeKey);
            contributingSideInputs.push({ threadId: tid, text: trimmed });
          };
          const safeSavedExcerpts: string[] = [];
          for (const entry of ws.saved) {
            if (isSavedEntryExcluded(entry)) continue;
            const safeText = sanitizeSavedExcerptForEditorial(entry.text);
            if (safeText === null) continue;
            safeSavedExcerpts.push(safeText);
            if (entry.source.kind === "message" && entry.source.threadId !== binding.threadId) {
              recordContributingSideThread(entry.source.threadId);
              contributingSideSourceHandles.add(stableSavedExcerptRef(entry.source, entry.text));
              contributingSideSourceHandles.add(
                `message:${entry.source.threadId}:${entry.source.messageId}`,
              );
              contributingSideSourceHandles.add(
                `chat:${entry.source.threadId}:${entry.source.messageId}`,
              );
              recordContributingSideInput(entry.source.threadId, entry.text);
              recordContributingSideInput(entry.source.threadId, safeText);
            }
          }
          const liveActiveGoals = goalMetaAvailableFlag
            ? ws.goals.filter((g) => {
                if (g.completed) return false;
                if (
                  (g.source?.kind === "message" && isInactiveOriginSideChat(g.source.threadId)) ||
                  (g.followUp && isInactiveOriginSideChat(g.followUp.threadId))
                ) {
                  return false;
                }
                const handles: string[] = [`goal:${g.id}`];
                const scopes = new Set<ThreadId>([id, binding.threadId]);
                if (g.source?.kind === "message") {
                  scopes.add(g.source.threadId);
                  handles.push(
                    `message:${g.source.threadId}:${g.source.messageId}`,
                    `chat:${g.source.threadId}:${g.source.messageId}`,
                  );
                } else if (g.source?.kind === "task") {
                  handles.push(`task:${g.source.taskId}`);
                }
                if (g.followUp) {
                  scopes.add(g.followUp.threadId);
                }
                const fullGoalText = g.detail ? `${g.title}: ${g.detail}` : g.title;
                for (const scopeTid of scopes) {
                  const scopeLookup = lookupForScope(scopeTid);
                  if (
                    handles.some((h) =>
                      scopeLookup.sourceHandleHashes.has(fingerprintSourceHandle(h)),
                    )
                  ) {
                    return false;
                  }
                  if (
                    textMatchesExclusionLookup(g.title, scopeLookup) ||
                    textMatchesExclusionLookup(g.detail, scopeLookup) ||
                    textMatchesExclusionLookup(fullGoalText, scopeLookup)
                  ) {
                    return false;
                  }
                }
                const status = metaMap.get(g.id)?.status;
                return status !== "paused" && status !== "archived" && status !== "completed";
              })
            : [];
          const includedTitleGoals = liveActiveGoals
            .filter((g) => !g.detail || !isSensitivePersonalClause(g.detail))
            .map((g) => ({ goal: g, title: sanitizeSavedExcerptForEditorial(g.title) }))
            .filter(
              (row): row is { readonly goal: (typeof ws.goals)[number]; readonly title: string } =>
                row.title !== null,
            )
            .slice(0, 6);
          const liveActiveGoalTitles = includedTitleGoals.map((row) => row.title);
          const recordContributingGoal = (g: (typeof ws.goals)[number]) => {
            const hasSideOrigin =
              (g.source?.kind === "message" && g.source.threadId !== binding.threadId) ||
              (g.followUp !== undefined && g.followUp.threadId !== binding.threadId);
            if (!hasSideOrigin) return;
            const sideScopeIds = new Set<ThreadId>();
            if (g.source?.kind === "message") {
              recordContributingSideThread(g.source.threadId);
              if (g.source.threadId !== binding.threadId) {
                sideScopeIds.add(g.source.threadId);
              }
              contributingSideSourceHandles.add(
                `message:${g.source.threadId}:${g.source.messageId}`,
              );
              contributingSideSourceHandles.add(`chat:${g.source.threadId}:${g.source.messageId}`);
            } else if (g.source?.kind === "task") {
              contributingSideSourceHandles.add(`task:${g.source.taskId}`);
            }
            if (g.followUp) {
              recordContributingSideThread(g.followUp.threadId);
              if (g.followUp.threadId !== binding.threadId) {
                sideScopeIds.add(g.followUp.threadId);
              }
            }
            contributingSideSourceHandles.add(`goal:${g.id}`);
            for (const sideTid of sideScopeIds) {
              recordContributingSideInput(sideTid, g.title);
              if (g.detail) {
                recordContributingSideInput(sideTid, g.detail);
                recordContributingSideInput(sideTid, `${g.title}: ${g.detail}`);
              }
            }
          };
          for (const row of includedTitleGoals) {
            recordContributingGoal(row.goal);
          }
          for (const g of liveActiveGoals) {
            if (g.followUp?.threadId === id && g.followUp.state === "due") {
              recordContributingGoal(g);
            }
          }
          const liveGuidance = buildFeedGuidanceBlock({
            feedBriefText: briefState.text,
            briefing: before.briefing,
            savedExcerpts: safeSavedExcerpts,
            tasteSignals: id === binding.threadId ? buildTasteSignalsBlock(tasteState) : null,
          });
          return {
            activeGoals: liveActiveGoals,
            activeGoalTitles: liveActiveGoalTitles,
            safeSavedExcerpts,
            guidance: liveGuidance,
            contributingSideThreads,
            contributingSideSourceHandles,
            contributingSideInputs,
          };
        };

        // Untraced: shares the enclosing journal tick span.
        const loadLiveEditorialContext = Effect.fnUntraced(function* (
          exclusionsStore: MemoryExclusionsStore,
          exclusions: ExclusionLookup,
        ) {
          const [liveWs, livePinOutcome, liveBrief, liveTaste] = yield* Effect.all([
            file(() => assistantWorkspaceStore(stateDir).read(binding)),
            file(() => chatPinStore(stateDir).read(binding.id)).pipe(Effect.result),
            file(briefStore.read),
            file(() => feedTasteFile(stateDir, binding, id).read()),
          ]);
          const livePinState = Result.isSuccess(livePinOutcome) ? livePinOutcome.success : null;
          const liveMetaOutcome = yield* file(() =>
            goalMetaStore(stateDir).read(binding.id, liveWs.revision),
          ).pipe(Effect.result);
          const liveMetaAvailable = Result.isSuccess(liveMetaOutcome);
          const liveMetaMap = new Map(
            liveMetaAvailable
              ? liveMetaOutcome.success.entries.map((entry) => [entry.goalId, entry] as const)
              : [],
          );
          return buildEditorialContextFromState(
            liveWs,
            livePinState,
            liveMetaAvailable,
            liveMetaMap,
            liveBrief,
            liveTaste,
            exclusionsStore,
            exclusions,
          );
        });

        const goalMetaOutcome = yield* file(() =>
          goalMetaStore(stateDir).read(binding.id, workspace.revision),
        ).pipe(Effect.result);
        const goalMetaAvailable = Result.isSuccess(goalMetaOutcome);
        const metaById = new Map(
          goalMetaAvailable
            ? goalMetaOutcome.success.entries.map((entry) => [entry.goalId, entry] as const)
            : [],
        );
        // Fail closed when goal metadata is unreadable so paused/archived goals can neither
        // re-enter editorial prompts nor bypass Feed cadence via urgent slots!
        const { activeGoals, activeGoalTitles, safeSavedExcerpts, guidance } =
          buildEditorialContextFromState(
            workspace,
            initialPinState,
            goalMetaAvailable,
            metaById,
            storedBrief,
            storedTaste,
            initialExclusionsStore,
            initialExclusions,
          );
        const newsGuidance = buildNewsBriefGuidance(storedBrief.text);
        const dueActiveGoals = activeGoals.filter(
          (g) => g.followUp?.threadId === id && g.followUp.state === "due",
        );
        const hasUrgentSignal =
          dueActiveGoals.length > 0 ||
          before.feed.some((item) => item.reason === "waiting" || item.reason === "failed");
        const visitRequested = visitTriggerPending.delete(id);
        const [regularEditionCheck, editionCheck, editionsLedger] = yield* Effect.all([
          file(() =>
            proactiveStore.canEmitEdition({
              nowIso,
              urgent: false,
              manual: manualRegenerate,
              convSequence: before.sequence,
            }),
          ),
          file(() =>
            proactiveStore.canEmitEdition({
              nowIso,
              urgent: hasUrgentSignal,
              manual: manualRegenerate,
              convSequence: before.sequence,
            }),
          ),
          file(() => proactiveStore.read(before.sequence)),
        ]);

        // An urgent slot (when regular daily edition budget is exhausted) is ONLY granted for
        // actually urgent items (waiting/failed tasks or items tied to a due active goal) — NEVER
        // for an unrelated routine brief or topic card!
        const urgentOnlyMode =
          !manualRegenerate && !regularEditionCheck.allowed && editionCheck.allowed;
        const URGENT_STOPWORDS = new Set([
          "the",
          "and",
          "for",
          "with",
          "from",
          "this",
          "that",
          "your",
          "my",
          "our",
          "about",
          "into",
          "onto",
          "to",
          "of",
          "in",
          "on",
          "at",
          "by",
          "is",
          "be",
          "it",
        ]);
        const URGENT_GENERIC_VERBS = new Set([
          "call",
          "check",
          "review",
          "update",
          "plan",
          "send",
          "make",
          "fix",
          "buy",
          "get",
          "set",
          "run",
          "open",
          "read",
          "write",
          "meet",
          "talk",
          "pay",
          "renew",
          "submit",
          "file",
          "schedule",
          "book",
          "finish",
          "complete",
          "start",
          "work",
          "help",
          "remind",
          "follow",
          "up",
          "todo",
          "task",
          "note",
          "goal",
        ]);
        const itemMatchesUrgentSignal = (
          item: {
            readonly reason: string;
            readonly title: string;
            readonly detail: string;
          },
          dueGoals: typeof dueActiveGoals = dueActiveGoals,
        ): boolean => {
          if (item.reason === "waiting" || item.reason === "failed") return true;
          if (dueGoals.length === 0) return false;
          const hay = `${item.title} ${item.detail}`.toLowerCase();
          return dueGoals.some((g) => {
            const normTitle = g.title.trim().toLowerCase();
            if (normTitle.length < 2) return false;
            if (/^[a-z0-9\s]+$/u.test(normTitle)) {
              const escaped = normTitle
                .split(/\s+/u)
                .map((w) => w.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
                .join("\\s+");
              if (new RegExp(`\\b${escaped}\\b`, "u").test(hay)) return true;
            } else if (hay.includes(normTitle)) {
              return true;
            }
            const allTokens = Array.from(
              normTitle.matchAll(/\p{Script=Han}{2,}|[a-z0-9]{2,}/gu),
              (m) => m[0],
            ).filter((tok) => !URGENT_STOPWORDS.has(tok));
            if (allTokens.length === 0) return false;
            const topicTokens = allTokens.filter((tok) => !URGENT_GENERIC_VERBS.has(tok));
            const requiredTokens = topicTokens.length > 0 ? topicTokens : allTokens;
            return requiredTokens.every((tok) =>
              /^\p{Script=Han}+$/u.test(tok)
                ? hay.includes(tok)
                : new RegExp(`\\b${tok.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`, "u").test(hay),
            );
          });
        };

        const feedDeliveryAllowed = manualRegenerate || regularEditionCheck.allowed;
        const notesOnlyDueToCadence = !feedDeliveryAllowed;

        // Enforce proactive cadence admission: when daily edition budget is exhausted or quiet
        // hours are active (and not manual), NEVER publish new topic news or unrelated Feed/Idea cards!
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
        const visitEditionStale =
          visitRequested &&
          feedDeliveryAllowed &&
          before.preferences.autoBriefs &&
          (before.feed.length === 0 ||
            nowMs - Date.parse(before.feed[0]!.updatedAt) >= 4 * 60 * 60_000);
        // Independent scheduled time-of-day Feed slot evaluation (morning/midday/evening) for
        // configured daily briefs even when there is no recent chat or topic news!
        const currentSlotKind = editionKindForDate(nowIso);
        const todaySlotSlug = localEditionDateSlug(nowIso);
        const currentSlotKey = `${todaySlotSlug}:${currentSlotKind}`;
        const lastAttemptSlotKey = storedBrief.lastAttemptAt
          ? `${localEditionDateSlug(storedBrief.lastAttemptAt)}:${editionKindForDate(storedBrief.lastAttemptAt)}`
          : null;
        const slotAlreadyPublishedToday = editionsLedger.editions.some(
          (e) => localEditionDateSlug(e.at) === todaySlotSlug && e.kind === currentSlotKind,
        );
        const slotAlreadyEvaluated =
          storedBrief.lastScheduledSlot === currentSlotKey ||
          lastAttemptSlotKey === currentSlotKey ||
          slotAlreadyPublishedToday;
        const scheduledSlotDue =
          !memoryPaused &&
          !manualRegenerate &&
          !visitEditionStale &&
          feedDeliveryAllowed &&
          before.preferences.autoBriefs &&
          storedBrief.text.trim().length > 0 &&
          isWakingEditionSlot(nowIso) &&
          !slotAlreadyEvaluated;
        const readMessages =
          !memoryPaused &&
          (manualRegenerate || visitEditionStale || scheduledSlotDue
            ? before.preferences.autoBriefs && !!shell.latestRunId
            : (before.preferences.autoNotes ||
                (before.preferences.autoBriefs && (feedDeliveryAllowed || urgentOnlyMode))) &&
              !shell.activeRunId &&
              nowMs >= eligibleAt &&
              !!shell.latestRunId &&
              (!before.processedAt || idleSince(shell) > Date.parse(before.processedAt)));
        const pairs = readMessages ? yield* input.recent(id) : [];
        // Re-read pause and exclusions AFTER collecting recent messages so any Forget or Pause
        // completed during `recent()` NEVER reaches private-note or editorial writer prompts!
        const postRecentPaused = yield* file(() => readMemoryPaused(stateDir, binding.id));
        const postRecentExclusionsStore = yield* file(() =>
          versionStore.readExclusions(binding.id),
        );
        const postRecentExclusions = buildExclusionLookup(postRecentExclusionsStore, id);
        const through = pairs.at(-1)?.answer.updatedAt;
        const process =
          !postRecentPaused &&
          !!through &&
          (!before.processedAt || Date.parse(through) > Date.parse(before.processedAt));
        const fresh = process
          ? eligibleExchanges(before, pairs, pausedRanges, postRecentExclusions)
          : [];
        // Muse 04 §4 strict separation:
        // Stage 1 extracts private notes only (never emits Feed/Ideas from raw transcripts);
        // Stage 2 generates editorial Feed & Ideas solely from anonymized taste themes + guidance.
        const notesBatch =
          !postRecentPaused && before.preferences.autoNotes && fresh.length > 0
            ? digestBatch(before, fresh, started - idleMs, null, {
                notesOnly: true,
                exclusions: postRecentExclusions,
              })
            : null;
        const editorialBatch =
          !postRecentPaused &&
          (feedDeliveryAllowed || urgentOnlyMode) &&
          before.preferences.autoBriefs &&
          fresh.length > 0
            ? digestBatch(before, fresh, started - idleMs, guidance, {
                feedOnly: true,
                activeGoalTitles,
                exclusions: postRecentExclusions,
              })
            : null;
        const regenBatch =
          !postRecentPaused &&
          (manualRegenerate || visitEditionStale || scheduledSlotDue) &&
          !editorialBatch
            ? regenerateDigestBatch(before, pairs, guidance, pausedRanges, postRecentExclusions, {
                activeGoalTitles,
              })
            : null;
        // Restrict web research strictly to Main Chat so side-chat themes are never sent in
        // outbound search queries (matching scoredIdeasEligible and taste projection).
        const webResearchEligible = Boolean(
          input.runner &&
          input.webResearch &&
          id === binding.threadId &&
          before.preferences.autoBriefs &&
          !postRecentPaused &&
          (feedDeliveryAllowed || urgentOnlyMode) &&
          (manualRegenerate || visitEditionStale || scheduledSlotDue || editorialBatch !== null) &&
          (storedBrief.text.trim().length > 0 ||
            activeGoalTitles.length > 0 ||
            before.topics.some((t) => t.enabled) ||
            Boolean(storedTaste.preferencesProjection?.summary) ||
            editorialBatch !== null),
        );
        const scoredIdeasEligible = Boolean(
          input.runner &&
          id === binding.threadId &&
          before.preferences.autoBriefs &&
          feedDeliveryAllowed &&
          !postRecentPaused &&
          (manualRegenerate || visitEditionStale || scheduledSlotDue || editorialBatch !== null) &&
          (activeGoalTitles.length > 0 ||
            storedBrief.text.trim().length > 0 ||
            safeSavedExcerpts.length > 0 ||
            before.ideas.some((item) => item.source.kind === "task")),
        );
        const deferred =
          !manualRegenerate &&
          (notesBatch !== null || editorialBatch !== null) &&
          writerBudget === 0;
        const nextSlotWakeMs =
          before.preferences.autoBriefs && storedBrief.text.trim().length > 0
            ? nextScheduledSlotMs(nowIso)
            : Number.POSITIVE_INFINITY;
        const nextWake = Math.min(
          due.length > (topic ? 1 : 0) || deferred ? nowMs : Number.POSITIVE_INFINITY,
          before.topics.some((item) => item.enabled) && before.preferences.autoBriefs
            ? nowMs + topicCheckMs
            : Number.POSITIVE_INFINITY,
          !shell.activeRunId && eligibleAt > nowMs ? eligibleAt : Number.POSITIVE_INFINITY,
          nextSlotWakeMs,
        );
        if (
          (!process || deferred) &&
          !topic &&
          !regenBatch &&
          !webResearchEligible &&
          !scoredIdeasEligible
        ) {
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
          options: {
            readonly digest?: boolean;
            readonly checkPaused?: boolean;
            readonly proactivePublish?: boolean;
            readonly urgent?: boolean;
            readonly contributingSideThreads?: ReadonlySet<ThreadId>;
            readonly contributingSourceHandles?: ReadonlySet<string>;
            readonly contributingSideInputs?: ReadonlyArray<{
              readonly threadId: ThreadId;
              readonly text: string;
            }>;
            readonly editorialLinks?: readonly StoredEditorialProvenance[];
            readonly feedEnrichments?: readonly StoredFeedEnrichment[];
            readonly ideaExecMeta?: readonly StoredIdeaExecutionEntry[];
          },
          apply: (
            local: Conversation,
            liveExclusions: ExclusionLookup,
            livePolicy: ParsedProactivePolicy,
            liveExclusionsStore: MemoryExclusionsStore,
          ) => Conversation,
        ) =>
          lock(
            Effect.gen(function* () {
              const current = yield* assistant.resolvePersonalConversation(id);
              if (
                current.binding.id !== binding.id ||
                current.archived ||
                (yield* Deferred.isDone(stop))
              )
                return false as const;
              const latest = yield* file(localFile.read);
              if (options.digest || options.checkPaused) {
                if (yield* file(() => readMemoryPaused(stateDir, binding.id))) {
                  return false as const;
                }
              }
              if (options.digest) {
                const live = yield* threads.getThreadShell(id);
                if (!live || stamp(live) !== key || latest.processedAt !== before.processedAt)
                  return false as const;
              }
              // Re-read live exclusions, live active due goals, AND live regular/urgent cadence
              // policy INSIDE the journal lock right before publication so mid-synthesis Forget,
              // contributing side-chat archive/delete, goal pausing, or cadence tightening is never bypassed!
              const liveExclusionsStore = yield* file(() =>
                versionStore.readExclusions(binding.id),
              );
              const baseLiveExclusions = buildExclusionLookup(liveExclusionsStore, id);
              let liveExclusions = baseLiveExclusions;
              const liveSideLookupByThread = new Map<ThreadId, ExclusionLookup>();
              const liveSideLookupFor = (sideTid: ThreadId): ExclusionLookup => {
                let cached = liveSideLookupByThread.get(sideTid);
                if (!cached) {
                  cached = buildExclusionLookup(liveExclusionsStore, sideTid);
                  liveSideLookupByThread.set(sideTid, cached);
                }
                return cached;
              };
              const contributingSideThreads = options.contributingSideThreads;
              if (contributingSideThreads && contributingSideThreads.size > 0) {
                const liveGuardOutcome = yield* Effect.all([
                  file(() => assistantWorkspaceStore(stateDir).read(binding)),
                  file(() => chatPinStore(stateDir).read(binding.id)),
                ]).pipe(Effect.result);
                if (Result.isFailure(liveGuardOutcome)) {
                  return {
                    next: latest,
                    feedChanged: false,
                    blockedByCadence: false,
                    abortedByOriginChange: true,
                  } as const;
                }
                const [liveWsForGuard, livePinsForGuard] = liveGuardOutcome.success;
                const liveInactiveSideChats = new Set<ThreadId>(
                  livePinsForGuard.deletedThreadIds.filter((tid) => tid !== binding.threadId),
                );
                for (const chat of liveWsForGuard.chats) {
                  if (chat.archived && chat.threadId !== binding.threadId) {
                    liveInactiveSideChats.add(chat.threadId);
                  }
                }
                for (const sideTid of contributingSideThreads) {
                  if (liveInactiveSideChats.has(sideTid)) {
                    return {
                      next: latest,
                      feedChanged: false,
                      blockedByCadence: false,
                      abortedByOriginChange: true,
                    } as const;
                  }
                  liveExclusions = mergeExclusionLookups(
                    liveExclusions,
                    liveSideLookupFor(sideTid),
                  );
                }
                if (
                  options.contributingSourceHandles &&
                  options.contributingSourceHandles.size > 0
                ) {
                  for (const handle of options.contributingSourceHandles) {
                    if (liveExclusions.sourceHandleHashes.has(fingerprintSourceHandle(handle))) {
                      return {
                        next: latest,
                        feedChanged: false,
                        blockedByCadence: false,
                        abortedByOriginChange: true,
                      } as const;
                    }
                  }
                }
              }
              if (options.contributingSideInputs && options.contributingSideInputs.length > 0) {
                for (const row of options.contributingSideInputs) {
                  const sideLookup = liveSideLookupFor(row.threadId);
                  if (
                    textMatchesExclusionLookup(row.text, sideLookup) ||
                    textMatchesExclusionLookup(row.text, baseLiveExclusions)
                  ) {
                    return {
                      next: latest,
                      feedChanged: false,
                      blockedByCadence: false,
                      abortedByOriginChange: true,
                    } as const;
                  }
                }
              }
              const commitNowIso = DateTime.formatIso(yield* DateTime.now);
              const isUrgentRequested = Boolean(options.urgent);
              let isUrgent = false;
              let livePolicy = editionCheck.policy;
              let liveUrgentOnlyMode = false;
              let liveDueActiveGoals = dueActiveGoals;
              if (options.proactivePublish) {
                const liveEditorialState = yield* loadLiveEditorialContext(
                  liveExclusionsStore,
                  baseLiveExclusions,
                );
                liveDueActiveGoals = liveEditorialState.activeGoals.filter(
                  (g) => g.followUp?.threadId === id && g.followUp.state === "due",
                );
                const liveHasUrgentSignal =
                  liveDueActiveGoals.length > 0 ||
                  latest.feed.some((item) => item.reason === "waiting" || item.reason === "failed");
                isUrgent = isUrgentRequested && liveHasUrgentSignal;
                const [liveRegularCadence, liveCadence] = yield* Effect.all([
                  file(() =>
                    proactiveStore.canEmitEdition({
                      nowIso: commitNowIso,
                      urgent: false,
                      manual: manualRegenerate,
                      convSequence: latest.sequence,
                    }),
                  ),
                  file(() =>
                    proactiveStore.canEmitEdition({
                      nowIso: commitNowIso,
                      urgent: isUrgent,
                      manual: manualRegenerate,
                      convSequence: latest.sequence,
                    }),
                  ),
                ]);
                livePolicy = liveCadence.policy;
                if (!liveCadence.allowed) {
                  return {
                    next: latest,
                    feedChanged: false,
                    blockedByCadence: true,
                    abortedByOriginChange: false,
                  } as const;
                }
                liveUrgentOnlyMode =
                  !manualRegenerate && !liveRegularCadence.allowed && liveCadence.allowed;
              }
              const rawNext = apply(latest, liveExclusions, livePolicy, liveExclusionsStore);
              if (rawNext === latest) {
                return {
                  next: latest,
                  feedChanged: false,
                  blockedByCadence: false,
                  abortedByOriginChange: false,
                } as const;
              }

              const priorFeedById = new Map(latest.feed.map((item) => [item.id, item] as const));
              const priorIdeaById = new Map(latest.ideas.map((item) => [item.id, item] as const));
              const isItemModified = (
                prev: PavraJournalItem | undefined,
                item: PavraJournalItem,
              ): boolean =>
                prev !== undefined &&
                (prev.title !== item.title ||
                  prev.detail !== item.detail ||
                  prev.updatedAt !== item.updatedAt);
              let next = rawNext;
              let addedFeedItems = next.feed.filter((item) => !priorFeedById.has(item.id));
              let addedIdeaItems = next.ideas.filter((item) => !priorIdeaById.has(item.id));
              const hasModifiedFeed = next.feed.some((item) =>
                isItemModified(priorFeedById.get(item.id), item),
              );
              const hasModifiedIdeas = next.ideas.some((item) =>
                isItemModified(priorIdeaById.get(item.id), item),
              );
              const blockedModifiedFeedIds = new Set<string>();
              const blockedModifiedIdeaIds = new Set<string>();
              // Defense-in-depth post-filter across ALL feed/idea commit paths (including offline
              // JournalWriter regenerateFeed in-place item replacement and news briefs) using
              // merged `liveExclusions` (token + CJK spans + handles + side scopes).
              if (
                addedFeedItems.length + addedIdeaItems.length > 0 ||
                hasModifiedFeed ||
                hasModifiedIdeas
              ) {
                let feedMutatedByFilter = false;
                let keptModifiedFeedCount = 0;
                let droppedPriorFeedCount = 0;
                const filteredFeed: PavraJournalItem[] = [];
                const safeAddedFeed: PavraJournalItem[] = [];
                for (const item of next.feed) {
                  const prev = priorFeedById.get(item.id);
                  if (!prev) {
                    if (
                      isJournalItemExcludedByLookup(
                        item,
                        "feed",
                        liveExclusionsStore,
                        liveExclusions,
                      )
                    ) {
                      feedMutatedByFilter = true;
                      continue;
                    }
                    safeAddedFeed.push(item);
                    filteredFeed.push(item);
                  } else if (isItemModified(prev, item)) {
                    if (
                      isJournalItemExcludedByLookup(
                        item,
                        "feed",
                        liveExclusionsStore,
                        liveExclusions,
                      )
                    ) {
                      feedMutatedByFilter = true;
                      blockedModifiedFeedIds.add(item.id);
                      if (
                        !isJournalItemExcludedByLookup(
                          prev,
                          "feed",
                          liveExclusionsStore,
                          liveExclusions,
                        )
                      ) {
                        filteredFeed.push(prev);
                      } else {
                        droppedPriorFeedCount += 1;
                      }
                      continue;
                    }
                    keptModifiedFeedCount += 1;
                    filteredFeed.push(item);
                  } else {
                    filteredFeed.push(item);
                  }
                }

                let ideasMutatedByFilter = false;
                let keptModifiedIdeaCount = 0;
                let droppedPriorIdeaCount = 0;
                const filteredIdeas: PavraJournalItem[] = [];
                const safeAddedIdeas: PavraJournalItem[] = [];
                for (const item of next.ideas) {
                  const prev = priorIdeaById.get(item.id);
                  if (!prev) {
                    if (
                      isJournalItemExcludedByLookup(
                        item,
                        "idea",
                        liveExclusionsStore,
                        liveExclusions,
                      )
                    ) {
                      ideasMutatedByFilter = true;
                      continue;
                    }
                    safeAddedIdeas.push(item);
                    filteredIdeas.push(item);
                  } else if (isItemModified(prev, item)) {
                    if (
                      isJournalItemExcludedByLookup(
                        item,
                        "idea",
                        liveExclusionsStore,
                        liveExclusions,
                      )
                    ) {
                      ideasMutatedByFilter = true;
                      blockedModifiedIdeaIds.add(item.id);
                      if (
                        !isJournalItemExcludedByLookup(
                          prev,
                          "idea",
                          liveExclusionsStore,
                          liveExclusions,
                        )
                      ) {
                        filteredIdeas.push(prev);
                      } else {
                        droppedPriorIdeaCount += 1;
                      }
                      continue;
                    }
                    keptModifiedIdeaCount += 1;
                    filteredIdeas.push(item);
                  } else {
                    filteredIdeas.push(item);
                  }
                }

                if (feedMutatedByFilter || ideasMutatedByFilter) {
                  addedFeedItems = safeAddedFeed;
                  addedIdeaItems = safeAddedIdeas;
                  const finalFeed =
                    feedMutatedByFilter &&
                    safeAddedFeed.length === 0 &&
                    keptModifiedFeedCount === 0 &&
                    droppedPriorFeedCount === 0 &&
                    next.topics === latest.topics
                      ? latest.feed
                      : filteredFeed;
                  const finalIdeas =
                    ideasMutatedByFilter &&
                    safeAddedIdeas.length === 0 &&
                    keptModifiedIdeaCount === 0 &&
                    droppedPriorIdeaCount === 0 &&
                    next.topics === latest.topics
                      ? latest.ideas
                      : filteredIdeas;
                  const candidateNext: Conversation = {
                    ...next,
                    feed: finalFeed,
                    ideas: finalIdeas,
                    reminders: next.reminders.filter((rid) =>
                      finalFeed.some((item) => item.id === rid),
                    ),
                  };
                  if (
                    !didFeedOrIdeasChange(latest, candidateNext) &&
                    candidateNext.notes === latest.notes &&
                    candidateNext.processedAt === latest.processedAt &&
                    candidateNext.topics === latest.topics &&
                    candidateNext.ignored === latest.ignored &&
                    candidateNext.reminders.length === latest.reminders.length &&
                    candidateNext.reminders.every((rid, idx) => latest.reminders[idx] === rid)
                  ) {
                    return {
                      next: latest,
                      feedChanged: false,
                      blockedByCadence: false,
                      abortedByOriginChange: false,
                    } as const;
                  }
                  next = candidateNext;
                }
              }
              // When regular edition budget is exhausted (at start OR tightened mid-synthesis),
              // allow ONLY newly added Feed items that genuinely address a LIVE urgent signal
              // (dropping unrelated cards even in a mixed batch, and never publishing Ideas)!
              if (
                options.proactivePublish &&
                !manualRegenerate &&
                liveUrgentOnlyMode &&
                addedFeedItems.length + addedIdeaItems.length > 0
              ) {
                const urgentAddedFeed = addedFeedItems.filter((item) =>
                  itemMatchesUrgentSignal(item, liveDueActiveGoals),
                );
                if (urgentAddedFeed.length === 0) {
                  return {
                    next: latest,
                    feedChanged: false,
                    blockedByCadence: true,
                    abortedByOriginChange: false,
                  } as const;
                }
                const urgentIds = new Set(urgentAddedFeed.map((item) => item.id));
                next = {
                  ...next,
                  feed: next.feed.filter(
                    (item) => priorFeedById.has(item.id) || urgentIds.has(item.id),
                  ),
                  ideas: latest.ideas,
                };
                addedFeedItems = urgentAddedFeed;
                addedIdeaItems = [];
              }
              const feedChanged = didFeedOrIdeasChange(latest, next);
              const keptFeedIds = new Set(next.feed.map((item) => item.id));
              const keptIdeaIds = new Set(next.ideas.map((item) => item.id));
              const addedFeedIds = addedFeedItems.map((item) => item.id);
              const addedIdeaIds = addedIdeaItems.map((item) => item.id);
              const deliveredCount = addedFeedIds.length + addedIdeaIds.length;
              const editionKind =
                manualRegenerate || visitEditionStale
                  ? ("adhoc" as const)
                  : editionKindForDate(commitNowIso);
              const keptDeliveredIds = new Set([...addedFeedIds, ...addedIdeaIds]);
              const incomingLinks = (options.editorialLinks ?? []).filter(
                (link) =>
                  keptDeliveredIds.has(link.itemId) &&
                  !blockedModifiedFeedIds.has(link.itemId) &&
                  !blockedModifiedIdeaIds.has(link.itemId) &&
                  (link.kind === "idea"
                    ? keptIdeaIds.has(link.itemId)
                    : keptFeedIds.has(link.itemId)) &&
                  !isProvenanceLinkExcluded(
                    link,
                    liveExclusionsStore,
                    liveExclusions,
                    contributingSideThreads,
                  ),
              );
              const incomingEnrichments = (options.feedEnrichments ?? []).filter(
                (row) =>
                  addedFeedIds.includes(row.itemId) &&
                  !blockedModifiedFeedIds.has(row.itemId) &&
                  keptFeedIds.has(row.itemId) &&
                  !isEnrichmentExcluded(row, liveExclusions),
              );
              const incomingIdeaMeta = (options.ideaExecMeta ?? []).filter(
                (row) =>
                  addedIdeaIds.includes(row.itemId) &&
                  !blockedModifiedIdeaIds.has(row.itemId) &&
                  keptIdeaIds.has(row.itemId) &&
                  !isIdeaMetaExcluded(row, liveExclusions),
              );

              if (options.proactivePublish && deliveredCount > 0) {
                // Stage crash-recoverable edition accounting + editorial provenance + optional
                // Phase 2B feedEnrichment & ideaExecMeta BEFORE committing conversation file!
                yield* file(() =>
                  proactiveStore.stagePendingEdition({
                    expectedConvSequence: next.sequence,
                    at: commitNowIso,
                    kind: editionKind,
                    urgent: isUrgent,
                    itemCount: deliveredCount,
                    summary: `${editionKind} edition (${deliveredCount} items)`,
                    addedFeedIds,
                    addedIdeaIds,
                    editorialLinks: incomingLinks,
                    ...(incomingEnrichments.length > 0
                      ? { feedEnrichment: incomingEnrichments }
                      : {}),
                    ...(incomingIdeaMeta.length > 0 ? { ideaExecMeta: incomingIdeaMeta } : {}),
                  }),
                );
              }

              yield* input.saveLocal(next, localFile.write);

              if (options.proactivePublish && deliveredCount > 0) {
                // Keep pending marker intact UNTIL BOTH editions.json AND feed-taste/idea-exec
                // sidecars are durably committed so a transient I/O error never drops links or metadata!
                yield* file(() =>
                  proactiveStore.recordEdition({
                    at: commitNowIso,
                    kind: editionKind,
                    urgent: isUrgent,
                    itemCount: deliveredCount,
                    summary: `${editionKind} edition (${deliveredCount} items)`,
                    keepPending: true,
                  }),
                );
                const incomingLinkIds = new Set(incomingLinks.map((row) => row.itemId));
                const incomingEnrichIds = new Set(incomingEnrichments.map((row) => row.itemId));
                yield* file(() =>
                  tasteStore.update((latestTaste) => {
                    const mergedKinds =
                      addedFeedIds.length > 0
                        ? [
                            ...addedFeedIds.map((itemId) => ({ itemId, kind: editionKind })),
                            ...latestTaste.editionKinds.filter(
                              (e) => !addedFeedIds.includes(e.itemId),
                            ),
                          ].slice(0, 64)
                        : latestTaste.editionKinds;
                    const mergedProvenance =
                      incomingLinks.length > 0
                        ? [
                            ...incomingLinks,
                            ...(latestTaste.editorialProvenance ?? []).filter(
                              (row) => !incomingLinkIds.has(row.itemId),
                            ),
                          ].slice(0, 64)
                        : latestTaste.editorialProvenance;
                    const mergedEnrichments =
                      incomingEnrichments.length > 0
                        ? [
                            ...incomingEnrichments,
                            ...(latestTaste.feedEnrichment ?? []).filter(
                              (row) => !incomingEnrichIds.has(row.itemId),
                            ),
                          ].slice(0, 48)
                        : latestTaste.feedEnrichment;
                    return {
                      ...latestTaste,
                      sequence: latestTaste.sequence + 1,
                      editionKinds: mergedKinds,
                      ...(mergedProvenance !== undefined
                        ? { editorialProvenance: mergedProvenance }
                        : {}),
                      ...(mergedEnrichments !== undefined
                        ? { feedEnrichment: mergedEnrichments }
                        : {}),
                      ...(addedIdeaIds.length > 0 ? { onboardingSeenRealIdeas: true } : {}),
                      updatedAt: commitNowIso,
                    };
                  }),
                );
                if (incomingIdeaMeta.length > 0) {
                  yield* file(() =>
                    ideaExecutionsStore(stateDir).upsertMetadata(binding.id, incomingIdeaMeta),
                  );
                }
                yield* file(() => proactiveStore.clearPendingEdition());
                yield* input.notify;
              }
              return {
                next,
                feedChanged,
                blockedByCadence: false,
                abortedByOriginChange: false,
              } as const;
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
            const refreshed = yield* commit({ proactivePublish: true }, (local) =>
              finishTopic(local, topic.id, articles, checked),
            );
            if (!refreshed) return;
            if (refreshed.feedChanged) updatedAnything = true;
            // Public news synthesis strictly excludes private saved excerpts & chat guidance,
            // and is fenced on live memoryPaused state before model invocation AND commit.
            if (
              !refreshed.blockedByCadence &&
              !editorialBatch &&
              (writerBudget > 0 || manualRegenerate) &&
              articles?.length
            ) {
              const pausedNow = yield* file(() => readMemoryPaused(stateDir, binding.id));
              if (pausedNow) {
                pausedMidFlight = true;
              } else {
                const news = topicBatch(before, refreshed.next, topic.id, newsGuidance);
                if (news) {
                  if (writerBudget > 0) writerBudget--;
                  const entries = yield* input.writer.write(
                    binding.projectId,
                    news.prompt,
                    binding.threadId,
                  );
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
              // Stage 1: Private note extraction (never produces Feed/Ideas from raw chat text).
              // Re-check live exclusions immediately before invoking writer so any Forget right
              // before dispatch discards or rebuilds stale batches!
              let noteDigests: ReturnType<NonNullable<typeof notesBatch>["match"]> | undefined;
              if (notesBatch) {
                const preNotesExcl = buildExclusionLookup(
                  yield* file(() => versionStore.readExclusions(binding.id)),
                  id,
                );
                const liveFreshForNotes = eligibleExchanges(
                  before,
                  fresh,
                  pausedRanges,
                  preNotesExcl,
                );
                const liveNotesBatch =
                  liveFreshForNotes.length > 0
                    ? digestBatch(before, liveFreshForNotes, started - idleMs, null, {
                        notesOnly: true,
                        exclusions: preNotesExcl,
                      })
                    : null;
                if (liveNotesBatch) {
                  if (writerBudget > 0) writerBudget--;
                  const rawNotes = yield* input.writer.write(
                    binding.projectId,
                    liveNotesBatch.prompt,
                    binding.threadId,
                  );
                  if (rawNotes === null) modelUnavailable = true;
                  noteDigests = liveNotesBatch.match(rawNotes);
                }
              }
              const notesFinishedAt = DateTime.formatIso(yield* DateTime.now);
              const notesCommitted = yield* commit(
                { digest: true, checkPaused: true },
                (local, liveExclusions) =>
                  appendDigests(local, fresh, noteDigests, through, notesFinishedAt, {
                    notesOnly: true,
                    exclusions: liveExclusions,
                  }),
              );
              if (!notesCommitted) {
                if (yield* file(() => readMemoryPaused(stateDir, binding.id))) {
                  pausedMidFlight = true;
                }
                return;
              }

              // Stage 2: Editorial Feed & Ideas synthesis from anonymized taste summary ONLY.
              let webFeedCommitted = false;
              let pendingScoredIdeas: {
                readonly ideas: readonly PavraJournalItem[];
                readonly metadata: readonly StoredIdeaExecutionEntry[];
                readonly provenanceLinks: readonly StoredEditorialProvenance[];
              } | null = null;
              if ((!notesOnlyDueToCadence || urgentOnlyMode) && !pausedMidFlight) {
                const isPausedNow = file(() => readMemoryPaused(stateDir, binding.id)).pipe(
                  Effect.orElseSucceed(() => true),
                );
                if (yield* isPausedNow) {
                  pausedMidFlight = true;
                } else {
                  const preEditExclStore = yield* file(() =>
                    versionStore.readExclusions(binding.id),
                  );
                  const preEditManifest = yield* file(() =>
                    versionStore.readManifestRaw(binding.id),
                  ).pipe(Effect.orElseSucceed(() => null));
                  const preEditExcl = buildExclusionLookup(preEditExclStore, id);
                  const [liveLocalForEdit, liveEditCtx, liveTasteForEdit, liveBriefForEdit] =
                    yield* Effect.all([
                      file(localFile.read),
                      loadLiveEditorialContext(preEditExclStore, preEditExcl),
                      file(tasteStore.read),
                      file(briefStore.read),
                    ]);
                  const liveDueGoalsNow = liveEditCtx.activeGoals.filter(
                    (g) => g.followUp?.threadId === id && g.followUp.state === "due",
                  );
                  const liveUrgentNow =
                    liveDueGoalsNow.length > 0 ||
                    liveLocalForEdit.feed.some(
                      (item) => item.reason === "waiting" || item.reason === "failed",
                    );
                  const stage2NowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
                  const stage2NowMs = DateTime.toEpochMillis(yield* DateTime.now);
                  const stage2Cadence = yield* file(() =>
                    proactiveStore.canEmitEdition({
                      nowIso: stage2NowIso,
                      urgent: liveUrgentNow,
                      manual: manualRegenerate,
                      convSequence: liveLocalForEdit.sequence,
                    }),
                  );

                  // Periodic LLM Taste Projection (Main Chat only) before pulse:pick.
                  let effectiveTasteSummary = buildTasteSignalsBlock(liveTasteForEdit);
                  if (input.runner && id === binding.threadId && !pausedMidFlight) {
                    const preProjExclRevKey = exclusionsRevisionKey(preEditExclStore);
                    const preProjEpoch = preEditManifest?.exclusionEpoch ?? 0;
                    const avoidTerms = (liveLocalForEdit.briefing?.signals ?? [])
                      .filter((s) => s.kind === "irrelevant")
                      .flatMap((s) => s.terms);
                    const repetitiveTerms = (liveLocalForEdit.briefing?.signals ?? [])
                      .filter((s) => s.kind === "repetitive")
                      .flatMap((s) => s.terms);
                    const projectedTaste = yield* maybeSynthesizeTasteProjection({
                      runner: input.runner,
                      bindingId: binding.id,
                      projectId: binding.projectId,
                      mainThreadId: binding.threadId,
                      taste: liveTasteForEdit,
                      ...(liveLocalForEdit.briefing?.focus
                        ? { focusText: liveLocalForEdit.briefing.focus }
                        : {}),
                      avoidTerms,
                      repetitiveTerms,
                      exclusions: preEditExcl,
                      nowIso: stage2NowIso,
                      nowMs: stage2NowMs,
                      isPaused: isPausedNow,
                    });
                    if (projectedTaste) {
                      const persisted = yield* persistValidatedTasteProjection({
                        projected: projectedTaste,
                        preExclRevKey: preProjExclRevKey,
                        preExclusionEpoch: preProjEpoch,
                        contributingSideThreads: liveEditCtx.contributingSideThreads,
                        contributingSourceHandles: liveEditCtx.contributingSideSourceHandles,
                        contributingSideInputs: liveEditCtx.contributingSideInputs,
                        isPausedNow,
                        updatedAt: stage2NowIso,
                      });
                      if (persisted) {
                        effectiveTasteSummary = projectedTaste.summary;
                      }
                    }
                  }

                  const liveFreshForEdit = eligibleExchanges(
                    before,
                    fresh,
                    pausedRanges,
                    preEditExcl,
                  );
                  const anonymizedThemes = Array.from(
                    new Set(liveFreshForEdit.flatMap((p) => distillTasteThemeTags(p).topics)),
                  ).slice(0, 8);
                  const safePriorHeadlines = liveLocalForEdit.feed
                    .filter((item) => !isSensitivePersonalClause(item.title))
                    .slice(0, 8)
                    .map((item) => item.title);
                  const originatingMessages = liveFreshForEdit.map((p) => ({
                    requestMessageId: p.request.messageId,
                    answerMessageId: p.answer.messageId,
                  }));

                  // Independent Scored Ideas discovery (Main Chat, objective: "ideas").
                  if (
                    input.runner &&
                    id === binding.threadId &&
                    stage2Cadence.allowed &&
                    scoredIdeasEligible &&
                    !pausedMidFlight
                  ) {
                    const recurringTaskPatterns = liveLocalForEdit.ideas
                      .filter((item) => item.source.kind === "task")
                      .map((item) => item.title)
                      .slice(0, 4);
                    const ideasRes = yield* runScoredIdeasDiscovery({
                      runner: input.runner,
                      bindingId: binding.id,
                      projectId: binding.projectId,
                      mainThreadId: binding.threadId,
                      threadId: id,
                      activeGoalTitles: liveEditCtx.activeGoalTitles,
                      recurringTaskPatterns,
                      savedExcerpts: liveEditCtx.safeSavedExcerpts,
                      feedBriefText: liveBriefForEdit.text,
                      tasteSummary: effectiveTasteSummary,
                      priorIdeaTitles: liveLocalForEdit.ideas
                        .map((item) => item.title)
                        .slice(0, 10),
                      originatingMessages,
                      exclusions: preEditExcl,
                      nowIso: stage2NowIso,
                      manual: manualRegenerate,
                      maxIdeas: Math.min(3, stage2Cadence.policy.maxItemsPerEdition),
                      isPaused: isPausedNow,
                    });
                    if (ideasRes.kind === "paused") {
                      pausedMidFlight = true;
                    } else if (ideasRes.kind === "ok") {
                      pendingScoredIdeas = ideasRes;
                    }
                  }

                  // Stage 1 (pulse:pick) -> Stage 2 (pulse:research) web-researched editorial Feed (Main Chat only).
                  if (
                    input.runner &&
                    input.webResearch &&
                    id === binding.threadId &&
                    stage2Cadence.allowed &&
                    webResearchEligible &&
                    !pausedMidFlight
                  ) {
                    const webRes = yield* runTwoStageFeedResearch({
                      runner: input.runner,
                      webResearch: input.webResearch,
                      bindingId: binding.id,
                      projectId: binding.projectId,
                      mainThreadId: binding.threadId,
                      threadId: id,
                      feedBriefText: liveBriefForEdit.text,
                      activeGoalTitles: liveEditCtx.activeGoalTitles,
                      tasteSummary: effectiveTasteSummary,
                      enabledTopics: liveLocalForEdit.topics
                        .filter((t) => t.enabled)
                        .map((t) => t.query),
                      tasteThemes: anonymizedThemes,
                      priorHeadlines: safePriorHeadlines,
                      originatingMessages,
                      exclusions: preEditExcl,
                      nowIso: stage2NowIso,
                      manual: manualRegenerate,
                      maxItems: stage2Cadence.policy.maxItemsPerEdition,
                      isPaused: isPausedNow,
                    });
                    if (webRes.kind === "paused") {
                      pausedMidFlight = true;
                    } else if (webRes.kind === "ok") {
                      const finishedAt = DateTime.formatIso(yield* DateTime.now);
                      const combinedLinks: StoredEditorialProvenance[] = [
                        ...webRes.provenanceLinks,
                        ...(pendingScoredIdeas?.provenanceLinks ?? []),
                      ];
                      const provenanceByItemId = new Map(
                        combinedLinks.map((row) => [row.itemId, row] as const),
                      );
                      const enrichmentByItemId = new Map(
                        webRes.enrichments.map((row) => [row.itemId, row] as const),
                      );
                      const ideaMetaByItemId = new Map(
                        (pendingScoredIdeas?.metadata ?? []).map(
                          (row) => [row.itemId, row] as const,
                        ),
                      );
                      const webCommitted = yield* commit(
                        {
                          checkPaused: true,
                          proactivePublish: true,
                          urgent: liveUrgentNow,
                          contributingSideThreads: liveEditCtx.contributingSideThreads,
                          contributingSourceHandles: liveEditCtx.contributingSideSourceHandles,
                          contributingSideInputs: liveEditCtx.contributingSideInputs,
                          editorialLinks: combinedLinks,
                          feedEnrichments: webRes.enrichments,
                          ...(pendingScoredIdeas
                            ? { ideaExecMeta: pendingScoredIdeas.metadata }
                            : {}),
                        },
                        (local, liveExclusions, livePolicy, liveExclusionsStore) => {
                          const safeFeed = webRes.items
                            .filter(
                              (item) =>
                                !isGeneratedItemExcluded({
                                  item,
                                  kind: "feed",
                                  exclStore: liveExclusionsStore,
                                  lookup: liveExclusions,
                                  extraScopes: liveEditCtx.contributingSideThreads,
                                  provenanceByItemId,
                                  enrichmentByItemId,
                                }),
                            )
                            .slice(0, livePolicy.maxItemsPerEdition);
                          const remainingForIdeas = Math.max(
                            0,
                            livePolicy.maxItemsPerEdition - safeFeed.length,
                          );
                          const safeIdeas = (pendingScoredIdeas?.ideas ?? [])
                            .filter(
                              (item) =>
                                !isGeneratedItemExcluded({
                                  item,
                                  kind: "idea",
                                  exclStore: liveExclusionsStore,
                                  lookup: liveExclusions,
                                  extraScopes: liveEditCtx.contributingSideThreads,
                                  provenanceByItemId,
                                  ideaMetaByItemId,
                                }),
                            )
                            .slice(0, remainingForIdeas > 0 ? remainingForIdeas : 2);
                          if (safeFeed.length === 0 && safeIdeas.length === 0) return local;
                          const commitMs = Date.parse(finishedAt);
                          const briefing = pruneBriefing(local.briefing, { nowMs: commitMs });
                          const mergeOpts = { briefing, topics: local.topics, nowMs: commitMs };
                          const combinedFeed = mergeItems(
                            safeFeed,
                            local.feed,
                            local.ignored,
                            24,
                            undefined,
                            mergeOpts,
                          );
                          return {
                            ...local,
                            sequence: local.sequence + 1,
                            feed: combinedFeed,
                            ideas: mergeItems(
                              safeIdeas,
                              local.ideas,
                              local.ignored,
                              12,
                              undefined,
                              {
                                ...mergeOpts,
                                dedupeIdeas: true,
                              },
                            ),
                            reminders: local.reminders.filter((rid) =>
                              combinedFeed.some((item) => item.id === rid),
                            ),
                            ...(briefing !== undefined ? { briefing } : {}),
                          };
                        },
                      );
                      if (!webCommitted) {
                        if (yield* isPausedNow) pausedMidFlight = true;
                        return;
                      }
                      webFeedCommitted = true;
                      pendingScoredIdeas = null;
                      if (webCommitted.feedChanged) updatedAnything = true;
                      if (
                        !webCommitted.abortedByOriginChange &&
                        !manualRegenerate &&
                        !pausedMidFlight &&
                        storedBrief.text.trim().length > 0 &&
                        isWakingEditionSlot(nowIso)
                      ) {
                        yield* lock(
                          Effect.gen(function* () {
                            const latestBrief = yield* file(briefStore.read);
                            yield* file(() =>
                              briefStore.write({
                                ...latestBrief,
                                lastScheduledSlot: currentSlotKey,
                                lastAttemptAt: finishedAt,
                                ...(webCommitted.feedChanged
                                  ? { lastGeneratedAt: finishedAt }
                                  : {}),
                              }),
                            );
                          }),
                        ).pipe(Effect.ignore);
                      }
                    }
                  }

                  // Graceful offline fallback: existing JournalWriter editorial Feed path.
                  if (!webFeedCommitted && !pausedMidFlight && editorialBatch) {
                    const liveEditorialBatch =
                      stage2Cadence.allowed && liveFreshForEdit.length > 0
                        ? digestBatch(
                            liveLocalForEdit,
                            liveFreshForEdit,
                            started - idleMs,
                            liveEditCtx.guidance,
                            {
                              feedOnly: true,
                              activeGoalTitles: liveEditCtx.activeGoalTitles,
                              exclusions: preEditExcl,
                            },
                          )
                        : null;
                    if (liveEditorialBatch) {
                      const rawEditorial = yield* input.writer.write(
                        binding.projectId,
                        liveEditorialBatch.prompt,
                        binding.threadId,
                      );
                      if (rawEditorial === null) modelUnavailable = true;
                      const editorialDigests = liveEditorialBatch.match(rawEditorial);
                      const editorialFinishedAt = DateTime.formatIso(yield* DateTime.now);
                      const collectedLinks: StoredEditorialProvenance[] = [];
                      const ideasToAttach = pendingScoredIdeas;
                      const editorialCommitted = yield* commit(
                        {
                          checkPaused: true,
                          proactivePublish: true,
                          urgent: liveUrgentNow,
                          contributingSideThreads: liveEditCtx.contributingSideThreads,
                          contributingSourceHandles: liveEditCtx.contributingSideSourceHandles,
                          contributingSideInputs: liveEditCtx.contributingSideInputs,
                          editorialLinks: collectedLinks,
                          ...(ideasToAttach ? { ideaExecMeta: ideasToAttach.metadata } : {}),
                        },
                        (local, liveExclusions, livePolicy, liveExclusionsStore) => {
                          collectedLinks.length = 0;
                          const withEditorial = appendDigests(
                            local,
                            liveFreshForEdit,
                            editorialDigests,
                            through,
                            editorialFinishedAt,
                            {
                              feedOnly: true,
                              editorialBoundary: true,
                              exclusions: liveExclusions,
                              maxTotalItems: livePolicy.maxItemsPerEdition,
                              onEditorialLink: (link) => collectedLinks.push(link),
                            },
                          );
                          if (!ideasToAttach) return withEditorial;
                          const ideaProvByItemId = new Map(
                            ideasToAttach.provenanceLinks.map((row) => [row.itemId, row] as const),
                          );
                          const ideaMetaByItemId = new Map(
                            ideasToAttach.metadata.map((row) => [row.itemId, row] as const),
                          );
                          const safeIdeas = ideasToAttach.ideas.filter(
                            (item) =>
                              !isGeneratedItemExcluded({
                                item,
                                kind: "idea",
                                exclStore: liveExclusionsStore,
                                lookup: liveExclusions,
                                extraScopes: liveEditCtx.contributingSideThreads,
                                provenanceByItemId: ideaProvByItemId,
                                ideaMetaByItemId,
                              }),
                          );
                          if (safeIdeas.length === 0) return withEditorial;
                          for (const link of ideasToAttach.provenanceLinks) {
                            collectedLinks.push(link);
                          }
                          const commitMs = Date.parse(editorialFinishedAt);
                          const briefing = pruneBriefing(withEditorial.briefing, {
                            nowMs: commitMs,
                          });
                          return {
                            ...withEditorial,
                            sequence:
                              withEditorial === local ? local.sequence + 1 : withEditorial.sequence,
                            ideas: mergeItems(
                              safeIdeas,
                              withEditorial.ideas,
                              withEditorial.ignored,
                              12,
                              undefined,
                              {
                                briefing,
                                topics: withEditorial.topics,
                                nowMs: commitMs,
                                dedupeIdeas: true,
                              },
                            ),
                            ...(briefing !== undefined ? { briefing } : {}),
                          };
                        },
                      );
                      if (!editorialCommitted) {
                        if (yield* isPausedNow) {
                          pausedMidFlight = true;
                        }
                        return;
                      }
                      pendingScoredIdeas = null;
                      if (editorialCommitted.feedChanged) updatedAnything = true;
                      if (
                        !editorialCommitted.abortedByOriginChange &&
                        !manualRegenerate &&
                        !pausedMidFlight &&
                        storedBrief.text.trim().length > 0 &&
                        isWakingEditionSlot(nowIso)
                      ) {
                        yield* lock(
                          Effect.gen(function* () {
                            const latestBrief = yield* file(briefStore.read);
                            yield* file(() =>
                              briefStore.write({
                                ...latestBrief,
                                lastScheduledSlot: currentSlotKey,
                                lastAttemptAt: editorialFinishedAt,
                                ...(editorialCommitted.feedChanged
                                  ? { lastGeneratedAt: editorialFinishedAt }
                                  : {}),
                              }),
                            );
                          }),
                        ).pipe(Effect.ignore);
                      }
                    }
                  }

                  // Commit standalone scored Ideas if neither web feed nor offline editorial ran.
                  if (!pausedMidFlight && pendingScoredIdeas) {
                    const ideasFinishedAt = DateTime.formatIso(yield* DateTime.now);
                    const standaloneIdeas = pendingScoredIdeas;
                    const ideasCommitted = yield* commit(
                      {
                        checkPaused: true,
                        proactivePublish: true,
                        urgent: false,
                        contributingSideThreads: liveEditCtx.contributingSideThreads,
                        contributingSourceHandles: liveEditCtx.contributingSideSourceHandles,
                        contributingSideInputs: liveEditCtx.contributingSideInputs,
                        editorialLinks: standaloneIdeas.provenanceLinks,
                        ideaExecMeta: standaloneIdeas.metadata,
                      },
                      (local, liveExclusions, _livePolicy, liveExclusionsStore) => {
                        const ideaProvByItemId = new Map(
                          standaloneIdeas.provenanceLinks.map((row) => [row.itemId, row] as const),
                        );
                        const ideaMetaByItemId = new Map(
                          standaloneIdeas.metadata.map((row) => [row.itemId, row] as const),
                        );
                        const safeIdeas = standaloneIdeas.ideas.filter(
                          (item) =>
                            !isGeneratedItemExcluded({
                              item,
                              kind: "idea",
                              exclStore: liveExclusionsStore,
                              lookup: liveExclusions,
                              extraScopes: liveEditCtx.contributingSideThreads,
                              provenanceByItemId: ideaProvByItemId,
                              ideaMetaByItemId,
                            }),
                        );
                        if (safeIdeas.length === 0) return local;
                        const commitMs = Date.parse(ideasFinishedAt);
                        const briefing = pruneBriefing(local.briefing, { nowMs: commitMs });
                        return {
                          ...local,
                          sequence: local.sequence + 1,
                          ideas: mergeItems(safeIdeas, local.ideas, local.ignored, 12, undefined, {
                            briefing,
                            topics: local.topics,
                            nowMs: commitMs,
                            dedupeIdeas: true,
                          }),
                          ...(briefing !== undefined ? { briefing } : {}),
                        };
                      },
                    );
                    pendingScoredIdeas = null;
                    if (ideasCommitted && ideasCommitted.feedChanged) updatedAnything = true;
                  }
                }
              }
            }
          } else if (
            !pausedMidFlight &&
            (manualRegenerate || visitEditionStale || scheduledSlotDue) &&
            (regenBatch || webResearchEligible || scoredIdeasEligible)
          ) {
            const isPausedNow = file(() => readMemoryPaused(stateDir, binding.id)).pipe(
              Effect.orElseSucceed(() => true),
            );
            if (yield* isPausedNow) {
              pausedMidFlight = true;
            } else {
              const preRegenExclStore = yield* file(() => versionStore.readExclusions(binding.id));
              const preRegenManifest = yield* file(() =>
                versionStore.readManifestRaw(binding.id),
              ).pipe(Effect.orElseSucceed(() => null));
              const preRegenExcl = buildExclusionLookup(preRegenExclStore, id);
              const [liveLocalForRegen, liveRegenCtx, liveTasteForRegen, liveBriefForRegen] =
                yield* Effect.all([
                  file(localFile.read),
                  loadLiveEditorialContext(preRegenExclStore, preRegenExcl),
                  file(tasteStore.read),
                  file(briefStore.read),
                ]);
              const preRegenNowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
              const preRegenNowMs = DateTime.toEpochMillis(yield* DateTime.now);
              const preRegenCadence = yield* file(() =>
                proactiveStore.canEmitEdition({
                  nowIso: preRegenNowIso,
                  urgent: false,
                  manual: manualRegenerate,
                  convSequence: liveLocalForRegen.sequence,
                }),
              );

              // Periodic LLM Taste Projection (Main Chat only) before pulse:pick.
              let effectiveTasteSummary = buildTasteSignalsBlock(liveTasteForRegen);
              if (input.runner && id === binding.threadId && !pausedMidFlight) {
                const preProjExclRevKey = exclusionsRevisionKey(preRegenExclStore);
                const preProjEpoch = preRegenManifest?.exclusionEpoch ?? 0;
                const avoidTerms = (liveLocalForRegen.briefing?.signals ?? [])
                  .filter((s) => s.kind === "irrelevant")
                  .flatMap((s) => s.terms);
                const repetitiveTerms = (liveLocalForRegen.briefing?.signals ?? [])
                  .filter((s) => s.kind === "repetitive")
                  .flatMap((s) => s.terms);
                const projectedTaste = yield* maybeSynthesizeTasteProjection({
                  runner: input.runner,
                  bindingId: binding.id,
                  projectId: binding.projectId,
                  mainThreadId: binding.threadId,
                  taste: liveTasteForRegen,
                  ...(liveLocalForRegen.briefing?.focus
                    ? { focusText: liveLocalForRegen.briefing.focus }
                    : {}),
                  avoidTerms,
                  repetitiveTerms,
                  exclusions: preRegenExcl,
                  nowIso: preRegenNowIso,
                  nowMs: preRegenNowMs,
                  isPaused: isPausedNow,
                });
                if (projectedTaste) {
                  const persisted = yield* persistValidatedTasteProjection({
                    projected: projectedTaste,
                    preExclRevKey: preProjExclRevKey,
                    preExclusionEpoch: preProjEpoch,
                    contributingSideThreads: liveRegenCtx.contributingSideThreads,
                    contributingSourceHandles: liveRegenCtx.contributingSideSourceHandles,
                    contributingSideInputs: liveRegenCtx.contributingSideInputs,
                    isPausedNow,
                    updatedAt: preRegenNowIso,
                  });
                  if (persisted) {
                    effectiveTasteSummary = projectedTaste.summary;
                  }
                }
              }

              const safePriorHeadlines = liveLocalForRegen.feed
                .filter((item) => !isSensitivePersonalClause(item.title))
                .slice(0, 8)
                .map((item) => item.title);
              const liveRegenPairs = eligibleExchanges(
                { ...liveLocalForRegen, processedAt: null },
                pairs,
                pausedRanges,
                preRegenExcl,
              ).slice(-4);
              const anonymizedThemes = Array.from(
                new Set(liveRegenPairs.flatMap((p) => distillTasteThemeTags(p).topics)),
              ).slice(0, 8);
              const originatingMessages = liveRegenPairs.map((p) => ({
                requestMessageId: p.request.messageId,
                answerMessageId: p.answer.messageId,
              }));

              let regenScoredIdeas: {
                readonly ideas: readonly PavraJournalItem[];
                readonly metadata: readonly StoredIdeaExecutionEntry[];
                readonly provenanceLinks: readonly StoredEditorialProvenance[];
              } | null = null;

              if (
                input.runner &&
                id === binding.threadId &&
                preRegenCadence.allowed &&
                scoredIdeasEligible &&
                !pausedMidFlight
              ) {
                const recurringTaskPatterns = liveLocalForRegen.ideas
                  .filter((item) => item.source.kind === "task")
                  .map((item) => item.title)
                  .slice(0, 4);
                const ideasRes = yield* runScoredIdeasDiscovery({
                  runner: input.runner,
                  bindingId: binding.id,
                  projectId: binding.projectId,
                  mainThreadId: binding.threadId,
                  threadId: id,
                  activeGoalTitles: liveRegenCtx.activeGoalTitles,
                  recurringTaskPatterns,
                  savedExcerpts: liveRegenCtx.safeSavedExcerpts,
                  feedBriefText: liveBriefForRegen.text,
                  tasteSummary: effectiveTasteSummary,
                  priorIdeaTitles: liveLocalForRegen.ideas.map((item) => item.title).slice(0, 10),
                  originatingMessages,
                  exclusions: preRegenExcl,
                  nowIso: preRegenNowIso,
                  manual: manualRegenerate,
                  maxIdeas: Math.min(3, preRegenCadence.policy.maxItemsPerEdition),
                  isPaused: isPausedNow,
                });
                if (ideasRes.kind === "paused") {
                  pausedMidFlight = true;
                } else if (ideasRes.kind === "ok") {
                  regenScoredIdeas = ideasRes;
                }
              }

              let regenWebCommitted = false;
              if (
                input.runner &&
                input.webResearch &&
                id === binding.threadId &&
                preRegenCadence.allowed &&
                webResearchEligible &&
                !pausedMidFlight
              ) {
                const webRes = yield* runTwoStageFeedResearch({
                  runner: input.runner,
                  webResearch: input.webResearch,
                  bindingId: binding.id,
                  projectId: binding.projectId,
                  mainThreadId: binding.threadId,
                  threadId: id,
                  feedBriefText: liveBriefForRegen.text,
                  activeGoalTitles: liveRegenCtx.activeGoalTitles,
                  tasteSummary: effectiveTasteSummary,
                  enabledTopics: liveLocalForRegen.topics
                    .filter((t) => t.enabled)
                    .map((t) => t.query),
                  tasteThemes: anonymizedThemes,
                  priorHeadlines: safePriorHeadlines,
                  originatingMessages,
                  exclusions: preRegenExcl,
                  nowIso: preRegenNowIso,
                  manual: manualRegenerate,
                  maxItems: preRegenCadence.policy.maxItemsPerEdition,
                  isPaused: isPausedNow,
                });
                if (webRes.kind === "paused") {
                  pausedMidFlight = true;
                } else if (webRes.kind === "ok") {
                  const finishedAt = DateTime.formatIso(yield* DateTime.now);
                  const combinedLinks: StoredEditorialProvenance[] = [
                    ...webRes.provenanceLinks,
                    ...(regenScoredIdeas?.provenanceLinks ?? []),
                  ];
                  const provenanceByItemId = new Map(
                    combinedLinks.map((row) => [row.itemId, row] as const),
                  );
                  const enrichmentByItemId = new Map(
                    webRes.enrichments.map((row) => [row.itemId, row] as const),
                  );
                  const ideaMetaByItemId = new Map(
                    (regenScoredIdeas?.metadata ?? []).map((row) => [row.itemId, row] as const),
                  );
                  const committed = yield* commit(
                    {
                      checkPaused: true,
                      proactivePublish: true,
                      urgent: false,
                      contributingSideThreads: liveRegenCtx.contributingSideThreads,
                      contributingSourceHandles: liveRegenCtx.contributingSideSourceHandles,
                      contributingSideInputs: liveRegenCtx.contributingSideInputs,
                      editorialLinks: combinedLinks,
                      feedEnrichments: webRes.enrichments,
                      ...(regenScoredIdeas ? { ideaExecMeta: regenScoredIdeas.metadata } : {}),
                    },
                    (local, liveExclusions, livePolicy, liveExclusionsStore) => {
                      const safeFeed = webRes.items
                        .filter(
                          (item) =>
                            !isGeneratedItemExcluded({
                              item,
                              kind: "feed",
                              exclStore: liveExclusionsStore,
                              lookup: liveExclusions,
                              extraScopes: liveRegenCtx.contributingSideThreads,
                              provenanceByItemId,
                              enrichmentByItemId,
                            }),
                        )
                        .slice(0, livePolicy.maxItemsPerEdition);
                      const remainingForIdeas = Math.max(
                        0,
                        livePolicy.maxItemsPerEdition - safeFeed.length,
                      );
                      const safeIdeas = (regenScoredIdeas?.ideas ?? [])
                        .filter(
                          (item) =>
                            !isGeneratedItemExcluded({
                              item,
                              kind: "idea",
                              exclStore: liveExclusionsStore,
                              lookup: liveExclusions,
                              extraScopes: liveRegenCtx.contributingSideThreads,
                              provenanceByItemId,
                              ideaMetaByItemId,
                            }),
                        )
                        .slice(0, remainingForIdeas > 0 ? remainingForIdeas : 2);
                      if (safeFeed.length === 0 && safeIdeas.length === 0) return local;
                      const commitMs = Date.parse(finishedAt);
                      const briefing = pruneBriefing(local.briefing, { nowMs: commitMs });
                      const mergeOpts = { briefing, topics: local.topics, nowMs: commitMs };
                      const combinedFeed = mergeItems(
                        safeFeed,
                        local.feed,
                        local.ignored,
                        24,
                        undefined,
                        mergeOpts,
                      );
                      return {
                        ...local,
                        sequence: local.sequence + 1,
                        feed: combinedFeed,
                        ideas: mergeItems(safeIdeas, local.ideas, local.ignored, 12, undefined, {
                          ...mergeOpts,
                          dedupeIdeas: true,
                        }),
                        reminders: local.reminders.filter((rid) =>
                          combinedFeed.some((item) => item.id === rid),
                        ),
                        ...(briefing !== undefined ? { briefing } : {}),
                      };
                    },
                  );
                  if (committed) {
                    if (committed.feedChanged) updatedAnything = true;
                    regenWebCommitted = true;
                    regenScoredIdeas = null;
                  } else if (yield* isPausedNow) {
                    pausedMidFlight = true;
                  }
                  if (
                    scheduledSlotDue &&
                    !pausedMidFlight &&
                    !(committed && committed.abortedByOriginChange)
                  ) {
                    yield* lock(
                      Effect.gen(function* () {
                        const latestBrief = yield* file(briefStore.read);
                        yield* file(() =>
                          briefStore.write({
                            ...latestBrief,
                            lastScheduledSlot: currentSlotKey,
                            lastAttemptAt: finishedAt,
                            ...(committed && committed.feedChanged
                              ? { lastGeneratedAt: finishedAt }
                              : {}),
                          }),
                        );
                      }),
                    ).pipe(Effect.ignore);
                  }
                }
              }

              // Graceful offline fallback: existing JournalWriter regenerate path.
              if (!regenWebCommitted && !pausedMidFlight) {
                const liveRegenBatch = preRegenCadence.allowed
                  ? regenerateDigestBatch(
                      liveLocalForRegen,
                      pairs,
                      liveRegenCtx.guidance,
                      pausedRanges,
                      preRegenExcl,
                      { activeGoalTitles: liveRegenCtx.activeGoalTitles },
                    )
                  : null;
                if (liveRegenBatch) {
                  const rawEntries = yield* input.writer.write(
                    binding.projectId,
                    liveRegenBatch.prompt,
                    binding.threadId,
                  );
                  if (rawEntries === null) modelUnavailable = true;
                  const finishedAt = DateTime.formatIso(yield* DateTime.now);
                  const collectedLinks: StoredEditorialProvenance[] = [];
                  const ideasToAttach = regenScoredIdeas;
                  const committed = yield* commit(
                    {
                      checkPaused: true,
                      proactivePublish: true,
                      urgent: false,
                      contributingSideThreads: liveRegenCtx.contributingSideThreads,
                      contributingSourceHandles: liveRegenCtx.contributingSideSourceHandles,
                      contributingSideInputs: liveRegenCtx.contributingSideInputs,
                      editorialLinks: collectedLinks,
                      ...(ideasToAttach ? { ideaExecMeta: ideasToAttach.metadata } : {}),
                    },
                    (local, liveExclusions, livePolicy, liveExclusionsStore) => {
                      collectedLinks.length = 0;
                      const withRegen = liveRegenBatch.instructionOnly
                        ? appendInstructionDigests(
                            local,
                            liveRegenBatch.match(rawEntries),
                            finishedAt,
                            {
                              maxTotalItems: livePolicy.maxItemsPerEdition,
                              exclusions: liveExclusions,
                            },
                          )
                        : appendDigests(
                            local,
                            liveRegenBatch.batch,
                            liveRegenBatch.match(rawEntries),
                            before.processedAt ??
                              liveRegenBatch.batch.at(-1)?.answer.updatedAt ??
                              finishedAt,
                            finishedAt,
                            {
                              feedOnly: true,
                              editorialBoundary: true,
                              exclusions: liveExclusions,
                              maxTotalItems: livePolicy.maxItemsPerEdition,
                              onEditorialLink: (link) => collectedLinks.push(link),
                            },
                          );
                      if (!ideasToAttach) return withRegen;
                      const ideaProvByItemId = new Map(
                        ideasToAttach.provenanceLinks.map((row) => [row.itemId, row] as const),
                      );
                      const ideaMetaByItemId = new Map(
                        ideasToAttach.metadata.map((row) => [row.itemId, row] as const),
                      );
                      const safeIdeas = ideasToAttach.ideas.filter(
                        (item) =>
                          !isGeneratedItemExcluded({
                            item,
                            kind: "idea",
                            exclStore: liveExclusionsStore,
                            lookup: liveExclusions,
                            extraScopes: liveRegenCtx.contributingSideThreads,
                            provenanceByItemId: ideaProvByItemId,
                            ideaMetaByItemId,
                          }),
                      );
                      if (safeIdeas.length === 0) return withRegen;
                      for (const link of ideasToAttach.provenanceLinks) {
                        collectedLinks.push(link);
                      }
                      const commitMs = Date.parse(finishedAt);
                      const briefing = pruneBriefing(withRegen.briefing, { nowMs: commitMs });
                      return {
                        ...withRegen,
                        sequence: withRegen === local ? local.sequence + 1 : withRegen.sequence,
                        ideas: mergeItems(
                          safeIdeas,
                          withRegen.ideas,
                          withRegen.ignored,
                          12,
                          undefined,
                          {
                            briefing,
                            topics: withRegen.topics,
                            nowMs: commitMs,
                            dedupeIdeas: true,
                          },
                        ),
                        ...(briefing !== undefined ? { briefing } : {}),
                      };
                    },
                  );
                  regenScoredIdeas = null;
                  if (committed) {
                    if (committed.feedChanged) updatedAnything = true;
                  } else if (yield* isPausedNow) {
                    pausedMidFlight = true;
                  }
                  if (
                    scheduledSlotDue &&
                    !pausedMidFlight &&
                    !(committed && committed.abortedByOriginChange)
                  ) {
                    yield* lock(
                      Effect.gen(function* () {
                        const latestBrief = yield* file(briefStore.read);
                        yield* file(() =>
                          briefStore.write({
                            ...latestBrief,
                            lastScheduledSlot: currentSlotKey,
                            lastAttemptAt: finishedAt,
                            ...(committed && committed.feedChanged
                              ? { lastGeneratedAt: finishedAt }
                              : {}),
                          }),
                        );
                      }),
                    ).pipe(Effect.ignore);
                  }
                } else if (regenScoredIdeas) {
                  const finishedAt = DateTime.formatIso(yield* DateTime.now);
                  const standaloneIdeas = regenScoredIdeas;
                  const committed = yield* commit(
                    {
                      checkPaused: true,
                      proactivePublish: true,
                      urgent: false,
                      contributingSideThreads: liveRegenCtx.contributingSideThreads,
                      contributingSourceHandles: liveRegenCtx.contributingSideSourceHandles,
                      contributingSideInputs: liveRegenCtx.contributingSideInputs,
                      editorialLinks: standaloneIdeas.provenanceLinks,
                      ideaExecMeta: standaloneIdeas.metadata,
                    },
                    (local, liveExclusions, _livePolicy, liveExclusionsStore) => {
                      const ideaProvByItemId = new Map(
                        standaloneIdeas.provenanceLinks.map((row) => [row.itemId, row] as const),
                      );
                      const ideaMetaByItemId = new Map(
                        standaloneIdeas.metadata.map((row) => [row.itemId, row] as const),
                      );
                      const safeIdeas = standaloneIdeas.ideas.filter(
                        (item) =>
                          !isGeneratedItemExcluded({
                            item,
                            kind: "idea",
                            exclStore: liveExclusionsStore,
                            lookup: liveExclusions,
                            extraScopes: liveRegenCtx.contributingSideThreads,
                            provenanceByItemId: ideaProvByItemId,
                            ideaMetaByItemId,
                          }),
                      );
                      if (safeIdeas.length === 0) return local;
                      const commitMs = Date.parse(finishedAt);
                      const briefing = pruneBriefing(local.briefing, { nowMs: commitMs });
                      return {
                        ...local,
                        sequence: local.sequence + 1,
                        ideas: mergeItems(safeIdeas, local.ideas, local.ignored, 12, undefined, {
                          briefing,
                          topics: local.topics,
                          nowMs: commitMs,
                          dedupeIdeas: true,
                        }),
                        ...(briefing !== undefined ? { briefing } : {}),
                      };
                    },
                  );
                  regenScoredIdeas = null;
                  if (committed && committed.feedChanged) updatedAnything = true;
                }
              }
            }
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
              if (pendingFollowUpRegenerate.delete(id)) {
                regenerateRequested.add(id);
                dirty.add(id);
                yield* Queue.offer(requests, undefined);
              }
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
  const nextWakeWait = Effect.gen(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    let waitMs = 30_000;
    for (const dueAt of deferredRegenAt.values()) {
      waitMs = Math.min(waitMs, Math.max(50, dueAt - nowMs));
    }
    return waitMs;
  });
  const run = tick.pipe(
    Effect.andThen(
      nextWakeWait.pipe(
        Effect.flatMap((ms) => Queue.take(requests).pipe(Effect.timeoutOption(`${ms} millis`))),
      ),
    ),
    Effect.forever,
  );
  return { invalidate, isGenerating, requestRegenerate, notifyFeedVisit, tick, run };
});
