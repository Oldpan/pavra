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
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import { assistantWorkspaceStore } from "./assistantWorkspace.ts";
import { AssistantFileError } from "./assistantHome.ts";
import { goalMetaStore } from "./goalMetaStore.ts";
import { dueTopics, finishTopic } from "./journalChanges.ts";
import {
  appendDigests,
  appendInstructionDigests,
  digestBatch,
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
  buildTasteSignalsBlock,
  feedTasteFile,
  type StoredEditorialProvenance,
} from "./feedTasteStore.ts";
import { conversationFile, pageForEditor, type Conversation } from "./journalStore.ts";
import {
  filterExcludedMemoryLines,
  fingerprintSourceHandle,
  matchesExcludedContentHash,
  stableSavedExcerptRef,
  type ExclusionLookup,
} from "./memoryRedaction.ts";
import {
  buildExclusionLookup,
  memoryVersionStore,
  readMemoryPaused,
  readPausedRanges,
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
        // Fail closed on corrupt exclusions.json so forgotten exchanges never enter digest/Feed!
        const initialExclusionsStore = yield* file(() => versionStore.readExclusions(binding.id));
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

        const buildEditorialContextFromState = (
          ws: typeof workspace,
          goalMetaAvailableFlag: boolean,
          metaMap: ReadonlyMap<string, { readonly status?: string | undefined }>,
          briefState: typeof storedBrief,
          tasteState: typeof storedTaste,
          exclusions: ExclusionLookup,
        ) => {
          const isSavedEntryExcluded = (entry: (typeof ws.saved)[number]): boolean => {
            const ref = stableSavedExcerptRef(entry.source, entry.text);
            if (exclusions.sourceHandleHashes.has(fingerprintSourceHandle(ref))) return true;
            if (entry.source.kind === "message") {
              const msgHandle = `message:${entry.source.threadId}:${entry.source.messageId}`;
              const chatHandle = `chat:${entry.source.threadId}:${entry.source.messageId}`;
              if (
                exclusions.sourceHandleHashes.has(fingerprintSourceHandle(msgHandle)) ||
                exclusions.sourceHandleHashes.has(fingerprintSourceHandle(chatHandle))
              ) {
                return true;
              }
            }
            if (
              matchesExcludedContentHash(
                entry.text,
                exclusions.contentHashes,
                exclusions.legacyContentHashes,
              )
            ) {
              return true;
            }
            return filterExcludedMemoryLines(entry.text, exclusions).removedCount > 0;
          };
          const safeSavedExcerpts = ws.saved
            .filter((entry) => !isSavedEntryExcluded(entry))
            .map((entry) => sanitizeSavedExcerptForEditorial(entry.text))
            .filter((text): text is string => text !== null);
          const liveActiveGoals = goalMetaAvailableFlag
            ? ws.goals.filter((g) => {
                if (g.completed) return false;
                if (exclusions.sourceHandleHashes.has(fingerprintSourceHandle(`goal:${g.id}`))) {
                  return false;
                }
                const fullGoalText = g.detail ? `${g.title}: ${g.detail}` : g.title;
                if (
                  matchesExcludedContentHash(
                    fullGoalText,
                    exclusions.contentHashes,
                    exclusions.legacyContentHashes,
                  ) ||
                  matchesExcludedContentHash(
                    g.title,
                    exclusions.contentHashes,
                    exclusions.legacyContentHashes,
                  ) ||
                  filterExcludedMemoryLines(fullGoalText, exclusions).removedCount > 0
                ) {
                  return false;
                }
                const status = metaMap.get(g.id)?.status;
                return status !== "paused" && status !== "archived" && status !== "completed";
              })
            : [];
          const liveActiveGoalTitles = liveActiveGoals
            .filter((g) => !g.detail || !isSensitivePersonalClause(g.detail))
            .map((g) => sanitizeSavedExcerptForEditorial(g.title))
            .filter((title): title is string => title !== null)
            .slice(0, 6);
          const liveGuidance = buildFeedGuidanceBlock({
            feedBriefText: briefState.text,
            briefing: before.briefing,
            savedExcerpts: safeSavedExcerpts,
            tasteSignals: id === binding.threadId ? buildTasteSignalsBlock(tasteState) : null,
          });
          return {
            activeGoals: liveActiveGoals,
            activeGoalTitles: liveActiveGoalTitles,
            guidance: liveGuidance,
          };
        };

        // Untraced: shares the enclosing journal tick span.
        const loadLiveEditorialContext = Effect.fnUntraced(function* (exclusions: ExclusionLookup) {
          const [liveWs, liveBrief, liveTaste] = yield* Effect.all([
            file(() => assistantWorkspaceStore(stateDir).read(binding)),
            file(briefStore.read),
            file(() => feedTasteFile(stateDir, binding, id).read()),
          ]);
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
            liveMetaAvailable,
            liveMetaMap,
            liveBrief,
            liveTaste,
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
        const { activeGoals, activeGoalTitles, guidance } = buildEditorialContextFromState(
          workspace,
          goalMetaAvailable,
          metaById,
          storedBrief,
          storedTaste,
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
          options: {
            readonly digest?: boolean;
            readonly checkPaused?: boolean;
            readonly proactivePublish?: boolean;
            readonly urgent?: boolean;
            readonly editorialLinks?: readonly StoredEditorialProvenance[];
          },
          apply: (
            local: Conversation,
            liveExclusions: ExclusionLookup,
            livePolicy: ParsedProactivePolicy,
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
              // goal pausing, or cadence tightening (e.g. dailyEditionsMax -> 0) is never bypassed!
              const liveExclusionsStore = yield* file(() =>
                versionStore.readExclusions(binding.id),
              );
              const liveExclusions = buildExclusionLookup(liveExclusionsStore, id);
              const commitNowIso = DateTime.formatIso(yield* DateTime.now);
              const isUrgentRequested = Boolean(options.urgent);
              let isUrgent = false;
              let livePolicy = editionCheck.policy;
              let liveUrgentOnlyMode = false;
              let liveDueActiveGoals = dueActiveGoals;
              if (options.proactivePublish) {
                const liveEditorialState = yield* loadLiveEditorialContext(liveExclusions);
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
                  return { next: latest, feedChanged: false, blockedByCadence: true } as const;
                }
                liveUrgentOnlyMode =
                  !manualRegenerate && !liveRegularCadence.allowed && liveCadence.allowed;
              }
              const rawNext = apply(latest, liveExclusions, livePolicy);
              if (rawNext === latest) {
                return { next: latest, feedChanged: false, blockedByCadence: false } as const;
              }

              const priorFeedIds = new Set(latest.feed.map((item) => item.id));
              const priorIdeaIds = new Set(latest.ideas.map((item) => item.id));
              let next = rawNext;
              let addedFeedItems = next.feed.filter((item) => !priorFeedIds.has(item.id));
              let addedIdeaItems = next.ideas.filter((item) => !priorIdeaIds.has(item.id));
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
                  return { next: latest, feedChanged: false, blockedByCadence: true } as const;
                }
                const urgentIds = new Set(urgentAddedFeed.map((item) => item.id));
                next = {
                  ...rawNext,
                  feed: rawNext.feed.filter(
                    (item) => priorFeedIds.has(item.id) || urgentIds.has(item.id),
                  ),
                  ideas: latest.ideas,
                };
                addedFeedItems = urgentAddedFeed;
                addedIdeaItems = [];
              }
              const feedChanged = didFeedOrIdeasChange(latest, next);
              const addedFeedIds = addedFeedItems.map((item) => item.id);
              const addedIdeaIds = addedIdeaItems.map((item) => item.id);
              const deliveredCount = addedFeedIds.length + addedIdeaIds.length;
              const editionKind =
                manualRegenerate || visitEditionStale
                  ? ("adhoc" as const)
                  : editionKindForDate(commitNowIso);
              const keptDeliveredIds = new Set([...addedFeedIds, ...addedIdeaIds]);
              const incomingLinks = (options.editorialLinks ?? []).filter((link) =>
                keptDeliveredIds.has(link.itemId),
              );

              if (options.proactivePublish && deliveredCount > 0) {
                // Stage crash-recoverable edition accounting + editorial provenance BEFORE
                // committing conversation file so a crash after publish self-recovers both!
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
                  }),
                );
              }

              yield* input.saveLocal(next, localFile.write);

              if (options.proactivePublish && deliveredCount > 0) {
                // Keep pending marker intact UNTIL BOTH editions.json AND feed-taste provenance
                // links are durably committed so a transient taste I/O error never loses links!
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
                const latestTaste = yield* file(tasteStore.read);
                const mergedKinds =
                  addedFeedIds.length > 0
                    ? [
                        ...addedFeedIds.map((itemId) => ({ itemId, kind: editionKind })),
                        ...latestTaste.editionKinds.filter((e) => !addedFeedIds.includes(e.itemId)),
                      ].slice(0, 64)
                    : latestTaste.editionKinds;
                const incomingLinkIds = new Set(incomingLinks.map((row) => row.itemId));
                const mergedProvenance =
                  incomingLinks.length > 0
                    ? [
                        ...incomingLinks,
                        ...(latestTaste.editorialProvenance ?? []).filter(
                          (row) => !incomingLinkIds.has(row.itemId),
                        ),
                      ].slice(0, 64)
                    : latestTaste.editorialProvenance;
                yield* file(() =>
                  tasteStore.write({
                    ...latestTaste,
                    sequence: latestTaste.sequence + 1,
                    editionKinds: mergedKinds,
                    ...(mergedProvenance !== undefined
                      ? { editorialProvenance: mergedProvenance }
                      : {}),
                    ...(addedIdeaIds.length > 0 ? { onboardingSeenRealIdeas: true } : {}),
                    updatedAt: commitNowIso,
                  }),
                );
                yield* file(() => proactiveStore.clearPendingEdition());
                yield* input.notify;
              }
              return { next, feedChanged, blockedByCadence: false } as const;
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
              if (
                (!notesOnlyDueToCadence || urgentOnlyMode) &&
                editorialBatch &&
                !pausedMidFlight
              ) {
                if (yield* file(() => readMemoryPaused(stateDir, binding.id))) {
                  pausedMidFlight = true;
                } else {
                  const preEditExcl = buildExclusionLookup(
                    yield* file(() => versionStore.readExclusions(binding.id)),
                    id,
                  );
                  // Reload live conversation (for prior headlines!), workspace saved excerpts,
                  // goals, brief, and taste AFTER recent() and Stage 1 so any Forget or goal
                  // pause completed mid-tick NEVER leaks into Stage 2 prompts or bypasses cadence!
                  const [liveLocalForEdit, liveEditCtx] = yield* Effect.all([
                    file(localFile.read),
                    loadLiveEditorialContext(preEditExcl),
                  ]);
                  const liveDueGoalsNow = liveEditCtx.activeGoals.filter(
                    (g) => g.followUp?.threadId === id && g.followUp.state === "due",
                  );
                  const liveUrgentNow =
                    liveDueGoalsNow.length > 0 ||
                    liveLocalForEdit.feed.some(
                      (item) => item.reason === "waiting" || item.reason === "failed",
                    );
                  const stage2NowIso = DateTime.formatIso(yield* DateTime.now);
                  const stage2Cadence = yield* file(() =>
                    proactiveStore.canEmitEdition({
                      nowIso: stage2NowIso,
                      urgent: liveUrgentNow,
                      manual: manualRegenerate,
                      convSequence: liveLocalForEdit.sequence,
                    }),
                  );
                  const liveFreshForEdit = eligibleExchanges(
                    before,
                    fresh,
                    pausedRanges,
                    preEditExcl,
                  );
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
                    );
                    if (rawEditorial === null) modelUnavailable = true;
                    const editorialDigests = liveEditorialBatch.match(rawEditorial);
                    const editorialFinishedAt = DateTime.formatIso(yield* DateTime.now);
                    const collectedLinks: StoredEditorialProvenance[] = [];
                    const editorialCommitted = yield* commit(
                      {
                        checkPaused: true,
                        proactivePublish: true,
                        urgent: liveUrgentNow,
                        editorialLinks: collectedLinks,
                      },
                      (local, liveExclusions, livePolicy) => {
                        collectedLinks.length = 0;
                        return appendDigests(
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
                      },
                    );
                    if (!editorialCommitted) {
                      if (yield* file(() => readMemoryPaused(stateDir, binding.id))) {
                        pausedMidFlight = true;
                      }
                      return;
                    }
                    if (editorialCommitted.feedChanged) updatedAnything = true;
                    if (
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
              }
            }
          } else if (
            !pausedMidFlight &&
            (manualRegenerate || visitEditionStale || scheduledSlotDue) &&
            regenBatch
          ) {
            if (yield* file(() => readMemoryPaused(stateDir, binding.id))) {
              pausedMidFlight = true;
            } else {
              const preRegenExcl = buildExclusionLookup(
                yield* file(() => versionStore.readExclusions(binding.id)),
                id,
              );
              const [liveLocalForRegen, liveRegenCtx] = yield* Effect.all([
                file(localFile.read),
                loadLiveEditorialContext(preRegenExcl),
              ]);
              const preRegenNowIso = DateTime.formatIso(yield* DateTime.now);
              const preRegenCadence = yield* file(() =>
                proactiveStore.canEmitEdition({
                  nowIso: preRegenNowIso,
                  urgent: false,
                  manual: manualRegenerate,
                  convSequence: liveLocalForRegen.sequence,
                }),
              );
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
                );
                if (rawEntries === null) modelUnavailable = true;
                const finishedAt = DateTime.formatIso(yield* DateTime.now);
                const collectedLinks: StoredEditorialProvenance[] = [];
                const committed = yield* commit(
                  {
                    checkPaused: true,
                    proactivePublish: true,
                    urgent: false,
                    editorialLinks: collectedLinks,
                  },
                  (local, liveExclusions, livePolicy) => {
                    collectedLinks.length = 0;
                    if (liveRegenBatch.instructionOnly) {
                      return appendInstructionDigests(
                        local,
                        liveRegenBatch.match(rawEntries),
                        finishedAt,
                        {
                          maxTotalItems: livePolicy.maxItemsPerEdition,
                          exclusions: liveExclusions,
                        },
                      );
                    }
                    const digests = liveRegenBatch.match(rawEntries);
                    const regenThrough =
                      before.processedAt ??
                      liveRegenBatch.batch.at(-1)?.answer.updatedAt ??
                      finishedAt;
                    return appendDigests(
                      local,
                      liveRegenBatch.batch,
                      digests,
                      regenThrough,
                      finishedAt,
                      {
                        feedOnly: true,
                        editorialBoundary: true,
                        exclusions: liveExclusions,
                        maxTotalItems: livePolicy.maxItemsPerEdition,
                        onEditorialLink: (link) => collectedLinks.push(link),
                      },
                    );
                  },
                );
                if (committed) {
                  if (committed.feedChanged) updatedAnything = true;
                } else if (yield* file(() => readMemoryPaused(stateDir, binding.id))) {
                  pausedMidFlight = true;
                }
                if (scheduledSlotDue && !pausedMidFlight) {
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
