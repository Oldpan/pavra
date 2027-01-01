import {
  CommandId,
  MessageId,
  type IsoDateTime,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { isPavraSideChat } from "@t3tools/contracts/pavraWorkspace";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { ServerConfig } from "../config.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import {
  isAssistantFileError,
  isMissingFileError,
  sideChatProjectId,
  type Binding,
} from "./assistantHome.ts";
import { assistantWorkspaceStore, isValidSideChatId } from "./assistantWorkspace.ts";
import {
  buildChatHubReceiptKey,
  buildChatIdleSummaryEventKey,
  chatHubStore,
  compactChatHubText,
  formatMainChatSideBriefing,
  isChatHubEventKnown,
  type PendingChatHubNotice,
} from "./chatHubStore.ts";
import { chatPinStore, isDeletedSideChat } from "./chatPinStore.ts";
import { buildChatSeenMap, chatSeenStore, computeSideChatUnread } from "./chatSeenStore.ts";
import { completedExchanges, suitableForDigest } from "./journalDigest.ts";
import { conversationFile } from "./journalStore.ts";
import {
  filterExcludedMemoryLines,
  fingerprintSourceHandle,
  matchesExcludedContentHash,
  redactMemorySecrets,
  sha256Hex,
  stripSensitiveInput,
} from "./memoryRedaction.ts";
import {
  buildExclusionLookup,
  isTimestampInPausedRange,
  memoryVersionStore,
  readExclusionEpoch,
  readMemoryPaused,
  type PausedRange,
} from "./memoryVersioning.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import { taskHubStore, type StoredTaskHubState } from "./taskHubStore.ts";
import {
  pruneCoordinatorLocalTasks,
  taskKey,
  taskLedger,
  terminal,
  type Outbox,
} from "./taskLedger.ts";

export interface PavraChatInput {
  readonly action: "list" | "read" | "create" | "report";
  readonly threadId?: string | undefined;
  readonly limit?: number | undefined;
  readonly title?: string | undefined;
  readonly spaceId?: string | undefined;
  readonly initialPrompt?: string | undefined;
  readonly summary?: string | undefined;
  readonly requestId?: string | undefined;
}

export class PavraChatMcp extends Context.Service<
  PavraChatMcp,
  {
    readonly run: (
      callerThreadId: ThreadId,
      input: PavraChatInput,
    ) => Effect.Effect<{ readonly message: string }, OrchestratorMcpFailure>;
  }
>()("t3/pavra/PavraChatService/PavraChatMcp") {}

export class PavraChatService extends Context.Service<
  PavraChatService,
  {
    readonly run: (
      callerThreadId: ThreadId,
      input: PavraChatInput,
    ) => Effect.Effect<{ readonly message: string }, OrchestratorMcpFailure>;
    readonly drainBriefings: Effect.Effect<void>;
    readonly handoffIdleSideChats: Effect.Effect<void>;
    readonly tick: Effect.Effect<void>;
  }
>()("t3/pavra/PavraChatService") {}

const MAX_READ_OUTPUT_CHARS = 12_000;
const MAX_READ_LIMIT = 60;
const DEFAULT_READ_LIMIT = 20;
const SIDE_CHAT_IDLE_HANDOFF_MS = 5 * 60_000;
const MIN_SUBSTANTIVE_USER_CHARS = 12;
const MIN_SUBSTANTIVE_ANSWER_CHARS = 40;
const HUB_DISPATCH_MODES = {
  runtimeMode: "approval-required",
  interactionMode: "default",
} as const;

function sliceSafeUtf16Prefix(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (maxUnits >= text.length) return text;
  let end = maxUnits;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const badRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const failed = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

const isValidSideShell = (
  binding: Binding,
  shell: OrchestrationV2ThreadShell | null,
): shell is OrchestrationV2ThreadShell =>
  shell !== null &&
  shell.deletedAt === null &&
  isValidSideChatId(shell.id) &&
  shell.projectId === sideChatProjectId(binding, shell.id) &&
  shell.lineage.parentThreadId === null &&
  shell.forkedFrom === null &&
  shell.worktreePath === null;

function summarizeSettledSideExchange(userText: string, answerText: string): string {
  const cleanUser = stripSensitiveInput(userText)
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const cleanAnswer = stripSensitiveInput(answerText)
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (
    cleanUser.length < MIN_SUBSTANTIVE_USER_CHARS ||
    cleanAnswer.length < MIN_SUBSTANTIVE_ANSWER_CHARS
  ) {
    return "";
  }
  const topic = compactChatHubText(cleanUser, 140);
  const takeaway = compactChatHubText(cleanAnswer, 420);
  if (!topic || !takeaway) return "";
  return compactChatHubText(`Topic: ${topic}. Takeaway: ${takeaway}`, 600);
}

const make = Effect.gen(function* () {
  const { stateDir, secretsDir } = yield* ServerConfig;
  const assistant = yield* PavraAssistant;
  const threads = yield* ThreadManagementService;
  const memStore = memoryVersionStore(stateDir);
  const hubStore = chatHubStore(stateDir);
  const wsStore = assistantWorkspaceStore(stateDir);
  const pinStore = chatPinStore(stateDir);
  const seenStore = chatSeenStore(stateDir);

  const tryFiles = <A>(load: () => Promise<A>) =>
    Effect.tryPromise({
      try: load,
      catch: (cause) =>
        failed(
          isAssistantFileError(cause)
            ? cause.message
            : "Pavra could not access assistant chat state.",
        ),
    });

  const deliverChatHubBriefing = Effect.fnUntraced(function* (
    binding: Binding,
    entry: PendingChatHubNotice,
    originTitle: string,
  ): Effect.fn.Return<boolean> {
    const liveMain = yield* assistant
      .resolvePersonalConversation(binding.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      !liveMain ||
      liveMain.binding.id !== binding.id ||
      liveMain.binding.threadId !== binding.threadId ||
      liveMain.archived
    ) {
      return false;
    }
    const liveOrigin = yield* assistant
      .resolvePersonalConversation(entry.originChatId)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      !liveOrigin ||
      liveOrigin.binding.id !== binding.id ||
      liveOrigin.binding.threadId !== binding.threadId ||
      liveOrigin.archived
    ) {
      return false;
    }
    const receiptKey = buildChatHubReceiptKey(entry.eventKey);
    const commandId = CommandId.make("pavra-" + receiptKey);
    const messageId = MessageId.make("pavra-message-" + receiptKey);
    const alreadySent = yield* threads
      .hasReceipt(commandId)
      .pipe(Effect.orElseSucceed(() => false));
    if (!alreadySent) {
      const text = formatMainChatSideBriefing({
        ...entry,
        originChatTitle: compactChatHubText(originTitle, 120) || "Side chat",
      });
      const sendRes = yield* Effect.result(
        threads
          .sendToThread({
            commandId,
            projectId: liveMain.projectId,
            threadId: binding.threadId,
            messageId,
            text,
            attachments: [],
            mode: "queue",
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(Effect.provideService(DispatchModeLimit, HUB_DISPATCH_MODES)),
      );
      if (Result.isFailure(sendRes)) return false;
    }
    const deliveredAt = DateTime.formatIso(yield* DateTime.now);
    const marked = yield* Effect.tryPromise({
      try: () =>
        hubStore.markDelivered(binding.id, {
          eventKey: entry.eventKey,
          kind: entry.kind,
          originChatId: entry.originChatId,
          summaryHash: entry.summaryHash,
          ...(entry.sourceMessageId !== undefined
            ? { sourceMessageId: entry.sourceMessageId }
            : {}),
          ...(entry.sourceAnswerMessageId !== undefined
            ? { sourceAnswerMessageId: entry.sourceAnswerMessageId }
            : {}),
          deliveredAt,
        }),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    if (marked !== null && assistant.notifyChatActivity) {
      yield* assistant.notifyChatActivity(binding.threadId).pipe(Effect.ignore);
    }
    return marked !== null;
  });

  const drainBriefingsForBinding = Effect.fn("PavraChatService.drainBriefingsForBinding")(
    function* (binding: Binding) {
      if (assistant.network?.role === "member") return;
      const liveMain = yield* assistant
        .resolvePersonalConversation(binding.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (
        !liveMain ||
        liveMain.binding.id !== binding.id ||
        liveMain.binding.threadId !== binding.threadId ||
        liveMain.archived
      ) {
        return;
      }
      const loaded = yield* tryFiles(() =>
        Promise.all([
          hubStore.read(binding.id),
          wsStore.read(binding),
          pinStore.read(binding.id),
          memStore.readExclusions(binding.id),
          readMemoryPaused(stateDir, binding.id),
        ]),
      ).pipe(Effect.orElseSucceed(() => null));
      if (!loaded) return;
      let [hubState, workspace, pinState, exclusionsStore, memoryPaused] = loaded;
      if (hubState.pending.length === 0 && hubState.delivered.length === 0) return;

      const deletedSet = new Set(pinState.deletedThreadIds);
      const chatById = new Map(workspace.chats.map((c) => [c.threadId, c] as const));
      const candidateRetired = new Set<ThreadId>();
      for (const item of hubState.pending) {
        if (deletedSet.has(item.originChatId) || !chatById.has(item.originChatId)) {
          candidateRetired.add(item.originChatId);
        }
      }
      for (const item of hubState.delivered) {
        if (deletedSet.has(item.originChatId) || !chatById.has(item.originChatId)) {
          candidateRetired.add(item.originChatId);
        }
      }
      if (candidateRetired.size > 0) {
        const confirmed = new Set<ThreadId>(
          yield* assistant
            .retiredTaskOrigins(candidateRetired)
            .pipe(Effect.orElseSucceed(() => new Set<ThreadId>())),
        );
        for (const tid of candidateRetired) {
          if (deletedSet.has(tid)) confirmed.add(tid);
        }
        if (confirmed.size > 0) {
          hubState = yield* tryFiles(() =>
            hubStore.pruneRetiredOrigins(binding.id, confirmed),
          ).pipe(Effect.orElseSucceed(() => hubState));
        }
      }

      const toDrop = new Set<string>();
      const convCache = new Map<
        ThreadId,
        Awaited<ReturnType<ReturnType<typeof conversationFile>["read"]>> | null
      >();
      const messageTimeCache = new Map<ThreadId, ReadonlyMap<string, number> | null>();
      for (const entry of hubState.pending) {
        const chat = chatById.get(entry.originChatId);
        if (!chat || deletedSet.has(entry.originChatId) || chat.archived) continue;
        if (entry.kind === "idle_summary" && memoryPaused) continue;

        if (entry.kind === "idle_summary") {
          let conv = convCache.get(entry.originChatId);
          if (conv === undefined) {
            conv = yield* tryFiles(() =>
              conversationFile(stateDir, binding, entry.originChatId).read(),
            ).pipe(Effect.orElseSucceed(() => null));
            convCache.set(entry.originChatId, conv);
          }
          if (!conv) continue;
          if (!conv.preferences.autoNotes) {
            toDrop.add(entry.eventKey);
            continue;
          }
          const ignoredSet = new Set(conv.ignored);
          if (
            (entry.sourceMessageId !== undefined &&
              (ignoredSet.has(entry.sourceMessageId) ||
                ignoredSet.has(taskKey("note", entry.originChatId, entry.sourceMessageId)))) ||
            (entry.sourceAnswerMessageId !== undefined &&
              ignoredSet.has(entry.sourceAnswerMessageId))
          ) {
            toDrop.add(entry.eventKey);
            continue;
          }
          if (conv.notesAfter) {
            const notesAfterMs = Date.parse(conv.notesAfter);
            if (Number.isFinite(notesAfterMs)) {
              const createdMs = Date.parse(entry.createdAt);
              let sourceMs =
                entry.sourceRequestAt !== undefined
                  ? Date.parse(entry.sourceRequestAt)
                  : Number.NaN;
              if (!Number.isFinite(sourceMs) && entry.sourceMessageId !== undefined) {
                let msgTimes = messageTimeCache.get(entry.originChatId);
                if (msgTimes === undefined) {
                  const page = yield* threads
                    .getTimelinePage(entry.originChatId, {
                      view: "messages",
                      limit: 60,
                      beforePosition: Number.POSITIVE_INFINITY,
                    })
                    .pipe(Effect.orElseSucceed(() => null));
                  if (page) {
                    const map = new Map<string, number>();
                    for (const row of page.items) {
                      if (
                        row.visibility === "local" &&
                        row.item.threadId === entry.originChatId &&
                        (row.item.type === "user_message" || row.item.type === "assistant_message")
                      ) {
                        map.set(row.item.messageId, DateTime.toEpochMillis(row.item.updatedAt));
                      }
                    }
                    msgTimes = map;
                  } else {
                    msgTimes = null;
                  }
                  messageTimeCache.set(entry.originChatId, msgTimes);
                }
                const foundMs = msgTimes?.get(entry.sourceMessageId);
                if (foundMs !== undefined && Number.isFinite(foundMs)) {
                  sourceMs = foundMs;
                }
              }
              const effectiveEntryMs =
                Number.isFinite(sourceMs) && Number.isFinite(createdMs)
                  ? Math.min(sourceMs, createdMs)
                  : Number.isFinite(sourceMs)
                    ? sourceMs
                    : createdMs;
              if (Number.isFinite(effectiveEntryMs) && effectiveEntryMs <= notesAfterMs) {
                toDrop.add(entry.eventKey);
                continue;
              }
            }
          }
        }

        const lookup = buildExclusionLookup(exclusionsStore, entry.originChatId);
        const msgExcluded =
          (entry.sourceMessageId !== undefined &&
            (lookup.sourceHandleHashes.has(
              fingerprintSourceHandle(`message:${entry.originChatId}:${entry.sourceMessageId}`),
            ) ||
              lookup.sourceHandleHashes.has(
                fingerprintSourceHandle(`chat:${entry.originChatId}:${entry.sourceMessageId}`),
              ))) ||
          (entry.sourceAnswerMessageId !== undefined &&
            (lookup.sourceHandleHashes.has(
              fingerprintSourceHandle(
                `message:${entry.originChatId}:${entry.sourceAnswerMessageId}`,
              ),
            ) ||
              lookup.sourceHandleHashes.has(
                fingerprintSourceHandle(
                  `chat:${entry.originChatId}:${entry.sourceAnswerMessageId}`,
                ),
              )));
        const textExcluded =
          matchesExcludedContentHash(
            entry.summary,
            lookup.contentHashes,
            lookup.legacyContentHashes,
          ) || filterExcludedMemoryLines(entry.summary, lookup).removedCount > 0;
        if (msgExcluded || textExcluded) {
          toDrop.add(entry.eventKey);
          continue;
        }
        yield* deliverChatHubBriefing(binding, entry, chat.title);
      }
      if (toDrop.size > 0) {
        yield* tryFiles(() => hubStore.dropPending(binding.id, toDrop)).pipe(Effect.ignore);
      }
    },
  );

  const handoffIdleSideChatsForBinding = Effect.fn(
    "PavraChatService.handoffIdleSideChatsForBinding",
  )(function* (binding: Binding) {
    if (assistant.network?.role === "member") return;
    const liveMain = yield* assistant
      .resolvePersonalConversation(binding.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      !liveMain ||
      liveMain.binding.id !== binding.id ||
      liveMain.binding.threadId !== binding.threadId ||
      liveMain.archived
    ) {
      return;
    }
    const manifestResult = yield* tryFiles(() => memStore.readManifestRaw(binding.id)).pipe(
      Effect.result,
    );
    if (Result.isFailure(manifestResult)) return;
    const manifest = manifestResult.success;
    if (manifest?.memoryPaused) return;
    if (
      yield* tryFiles(() => readMemoryPaused(stateDir, binding.id)).pipe(
        Effect.orElseSucceed(() => true),
      )
    ) {
      return;
    }

    const loaded = yield* tryFiles(() =>
      Promise.all([
        wsStore.read(binding),
        pinStore.read(binding.id),
        memStore.readExclusions(binding.id),
        memStore.readSideCapture(binding.id),
        hubStore.read(binding.id),
      ]),
    ).pipe(Effect.orElseSucceed(() => null));
    if (!loaded) return;
    const [workspace, pinState, exclusionsStore, sideCapture, chatHubState] = loaded;
    const deletedSet = new Set(pinState.deletedThreadIds);
    const activeSides = workspace.chats.filter(
      (chat) => !chat.archived && !deletedSet.has(chat.threadId),
    );
    if (activeSides.length === 0) return;

    let outbox: readonly Outbox[] = [];
    let taskHubState: StoredTaskHubState | null = null;
    if (assistant.network?.role === "coordinator") {
      // Fail CLOSED if `taskLedger.read()` or `taskHubStore.read()` fails with I/O or
      // JSON/schema corruption. Genuinely missing files return empty defaults.
      const ledgerResult = yield* Effect.tryPromise({
        try: () => taskLedger(secretsDir, assistant.network!.id).read(),
        catch: (cause): "missing" | "failed" => (isMissingFileError(cause) ? "missing" : "failed"),
      }).pipe(Effect.result);
      if (Result.isFailure(ledgerResult)) {
        if (ledgerResult.failure !== "missing") return;
      } else {
        outbox = pruneCoordinatorLocalTasks(ledgerResult.success).outbox;
      }

      const taskHubResult = yield* tryFiles(() => taskHubStore(stateDir).read(binding.id)).pipe(
        Effect.result,
      );
      if (Result.isFailure(taskHubResult)) {
        return;
      }
      taskHubState = taskHubResult.success;
    }

    const watermarkByThread = new Map(
      sideCapture.chats.map((entry) => [entry.threadId, entry] as const),
    );
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = DateTime.formatIso(now);

    for (const chat of activeSides) {
      const owned = yield* assistant
        .resolvePersonalConversation(chat.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (
        !owned ||
        owned.binding.id !== binding.id ||
        owned.binding.threadId !== binding.threadId ||
        owned.archived
      ) {
        continue;
      }

      // Skip any side chat that currently has an active (non-terminal) worker task.
      const sideTasks = outbox.filter((row) => row.assistant === chat.threadId);
      if (sideTasks.some((row) => !terminal(row.status))) continue;

      const shell = yield* threads
        .getThreadShell(chat.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (
        !isValidSideShell(binding, shell) ||
        shell.archivedAt !== null ||
        shell.activeRunId !== null
      ) {
        continue;
      }

      const convResult = yield* tryFiles(() =>
        conversationFile(stateDir, binding, chat.threadId).read(),
      ).pipe(Effect.result);
      if (Result.isFailure(convResult)) continue;
      const conv = convResult.success;
      if (!conv.preferences.autoNotes) continue;

      const page = yield* threads
        .getTimelinePage(chat.threadId, {
          view: "messages",
          limit: 60,
          beforePosition: Number.POSITIVE_INFINITY,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (!page || page.items.length === 0) continue;

      const exchanges = completedExchanges(chat.threadId, page.items);
      if (exchanges.length === 0) continue;
      const latest = exchanges[exchanges.length - 1]!;
      const requestMs = Date.parse(latest.request.updatedAt);
      const answerMs = Date.parse(latest.answer.updatedAt);
      if (!Number.isFinite(requestMs) || !Number.isFinite(answerMs)) continue;

      const lastActivityMs = Math.max(
        answerMs,
        shell.latestRunCompletedAt ? DateTime.toEpochMillis(shell.latestRunCompletedAt) : 0,
        shell.latestUserMessageAt ? DateTime.toEpochMillis(shell.latestUserMessageAt) : 0,
      );
      if (nowMs - lastActivityMs < SIDE_CHAT_IDLE_HANDOFF_MS) continue;

      const watermark = watermarkByThread.get(chat.threadId);
      if (watermark?.lastBriefedMessageId === latest.answer.messageId) continue;
      if (watermark?.lastBriefedAt && answerMs <= Date.parse(watermark.lastBriefedAt)) continue;

      const notesAfterMs = conv.notesAfter ? Date.parse(conv.notesAfter) : Number.NEGATIVE_INFINITY;
      if (Number.isFinite(notesAfterMs) && requestMs <= notesAfterMs) continue;

      const pausedRanges = manifest?.pausedRanges;
      if (
        isTimestampInPausedRange(requestMs, pausedRanges) ||
        isTimestampInPausedRange(answerMs, pausedRanges)
      ) {
        continue;
      }

      const ignoredSet = new Set(conv.ignored);
      const derivedNoteId = taskKey("note", chat.threadId, latest.request.messageId);
      if (
        ignoredSet.has(derivedNoteId) ||
        ignoredSet.has(latest.request.messageId) ||
        ignoredSet.has(latest.answer.messageId)
      ) {
        continue;
      }

      // Never duplicate explicit `pavra_chat report` or worker task briefings for this exchange!
      const alreadyReportedExplicitly =
        chatHubState.pending.some(
          (item) =>
            item.originChatId === chat.threadId &&
            item.kind === "explicit_report" &&
            (item.sourceAnswerMessageId === latest.answer.messageId ||
              item.sourceMessageId === latest.request.messageId ||
              Date.parse(item.createdAt) >= requestMs),
        ) ||
        chatHubState.delivered.some(
          (item) =>
            item.originChatId === chat.threadId &&
            item.kind === "explicit_report" &&
            (item.sourceAnswerMessageId === latest.answer.messageId ||
              item.sourceMessageId === latest.request.messageId ||
              Date.parse(item.deliveredAt) >= requestMs),
        );
      const coveredByWorkerTask =
        sideTasks.some((row) => {
          if (row.routine === true) return false;
          const tMs = row.updatedAt ? Date.parse(row.updatedAt) : Number.NaN;
          return Number.isFinite(tMs) && tMs >= requestMs - 5_000;
        }) ||
        (taskHubState !== null &&
          (taskHubState.pending.some(
            (item) =>
              item.originChatId === chat.threadId && Date.parse(item.createdAt) >= requestMs,
          ) ||
            taskHubState.delivered.some(
              (item) =>
                item.originChatId === chat.threadId && Date.parse(item.deliveredAt) >= requestMs,
            )));
      if (alreadyReportedExplicitly || coveredByWorkerTask) {
        yield* tryFiles(() =>
          memStore.updateSideCapture(binding.id, (current) => {
            const existing = current.chats.find((e) => e.threadId === chat.threadId);
            return {
              ...current,
              chats: [
                ...current.chats.filter((e) => e.threadId !== chat.threadId),
                {
                  ...(existing ?? { threadId: chat.threadId }),
                  lastBriefedMessageId: latest.answer.messageId,
                  lastBriefedAt: latest.answer.updatedAt as IsoDateTime,
                },
              ],
            };
          }),
        ).pipe(Effect.ignore);
        continue;
      }

      if (!suitableForDigest(latest.request.text) || !suitableForDigest(latest.answer.text)) {
        continue;
      }

      const sideLookup = buildExclusionLookup(exclusionsStore, chat.threadId);
      const reqHandle = `message:${chat.threadId}:${latest.request.messageId}`;
      const ansHandle = `message:${chat.threadId}:${latest.answer.messageId}`;
      const reqChatHandle = `chat:${chat.threadId}:${latest.request.messageId}`;
      const ansChatHandle = `chat:${chat.threadId}:${latest.answer.messageId}`;
      const redactedReqText = redactMemorySecrets(latest.request.text).text;
      const redactedAnsText = redactMemorySecrets(latest.answer.text).text;
      const matchesExchangeExclusions = (lookup: ReturnType<typeof buildExclusionLookup>) =>
        lookup.sourceHandleHashes.has(fingerprintSourceHandle(reqHandle)) ||
        lookup.sourceHandleHashes.has(fingerprintSourceHandle(ansHandle)) ||
        lookup.sourceHandleHashes.has(fingerprintSourceHandle(reqChatHandle)) ||
        lookup.sourceHandleHashes.has(fingerprintSourceHandle(ansChatHandle)) ||
        matchesExcludedContentHash(
          latest.request.text,
          lookup.contentHashes,
          lookup.legacyContentHashes,
        ) ||
        matchesExcludedContentHash(
          redactedReqText,
          lookup.contentHashes,
          lookup.legacyContentHashes,
        ) ||
        matchesExcludedContentHash(
          latest.answer.text,
          lookup.contentHashes,
          lookup.legacyContentHashes,
        ) ||
        matchesExcludedContentHash(
          redactedAnsText,
          lookup.contentHashes,
          lookup.legacyContentHashes,
        ) ||
        filterExcludedMemoryLines(latest.request.text, lookup).removedCount > 0 ||
        filterExcludedMemoryLines(redactedReqText, lookup).removedCount > 0 ||
        filterExcludedMemoryLines(latest.answer.text, lookup).removedCount > 0 ||
        filterExcludedMemoryLines(redactedAnsText, lookup).removedCount > 0;
      if (matchesExchangeExclusions(sideLookup)) {
        continue;
      }

      const summary = summarizeSettledSideExchange(latest.request.text, latest.answer.text);
      if (!summary) continue;
      if (
        matchesExcludedContentHash(
          summary,
          sideLookup.contentHashes,
          sideLookup.legacyContentHashes,
        ) ||
        filterExcludedMemoryLines(summary, sideLookup).removedCount > 0
      ) {
        continue;
      }

      const eventKey = buildChatIdleSummaryEventKey(chat.threadId, latest.answer.messageId);
      if (isChatHubEventKnown(chatHubState, eventKey)) continue;

      // Re-verify live pause, ownership, non-archived, non-deleted, and ALL live exclusions before enqueue!
      const recheck = yield* tryFiles(async () => {
        if (await readMemoryPaused(stateDir, binding.id)) return null;
        const [liveWs, livePin, liveConv, liveExclStore] = await Promise.all([
          wsStore.read(binding),
          pinStore.read(binding.id),
          conversationFile(stateDir, binding, chat.threadId).read(),
          memStore.readExclusions(binding.id),
        ]);
        if (livePin.deletedThreadIds.includes(chat.threadId)) return null;
        const liveChat = liveWs.chats.find((c) => c.threadId === chat.threadId);
        if (!liveChat || liveChat.archived || !liveConv.preferences.autoNotes) return null;
        const liveIgnoredSet = new Set(liveConv.ignored);
        if (
          liveIgnoredSet.has(derivedNoteId) ||
          liveIgnoredSet.has(latest.request.messageId) ||
          liveIgnoredSet.has(latest.answer.messageId)
        ) {
          return null;
        }
        const liveAfterMs = liveConv.notesAfter
          ? Date.parse(liveConv.notesAfter)
          : Number.NEGATIVE_INFINITY;
        if (Number.isFinite(liveAfterMs) && requestMs <= liveAfterMs) return null;
        const liveLookup = buildExclusionLookup(liveExclStore, chat.threadId);
        if (
          matchesExchangeExclusions(liveLookup) ||
          matchesExcludedContentHash(
            summary,
            liveLookup.contentHashes,
            liveLookup.legacyContentHashes,
          ) ||
          filterExcludedMemoryLines(summary, liveLookup).removedCount > 0
        ) {
          return null;
        }
        return liveChat;
      }).pipe(Effect.orElseSucceed(() => null));
      if (!recheck) continue;

      const enqueued = yield* tryFiles(() =>
        hubStore.enqueueIdleSummary(binding.id, {
          eventKey,
          kind: "idle_summary",
          originChatId: chat.threadId,
          originChatTitle: recheck.title,
          summary,
          summaryHash: sha256Hex(summary),
          sourceMessageId: latest.request.messageId,
          sourceAnswerMessageId: latest.answer.messageId,
          sourceRequestAt: latest.request.updatedAt as IsoDateTime,
          createdAt: nowIso,
        }),
      ).pipe(Effect.orElseSucceed(() => null));
      if (!enqueued || !enqueued.accepted) continue;

      yield* tryFiles(() =>
        memStore.updateSideCapture(binding.id, (current) => {
          const existing = current.chats.find((e) => e.threadId === chat.threadId);
          return {
            ...current,
            chats: [
              ...current.chats.filter((e) => e.threadId !== chat.threadId),
              {
                ...(existing ?? { threadId: chat.threadId }),
                lastBriefedMessageId: latest.answer.messageId,
                lastBriefedAt: latest.answer.updatedAt as IsoDateTime,
              },
            ],
          };
        }),
      ).pipe(Effect.ignore);
    }

    yield* drainBriefingsForBinding(binding);
  });

  const readBoundedSideChatTurns = Effect.fnUntraced(function* (
    targetThreadId: ThreadId,
    options: {
      readonly limit: number;
      readonly pausedRanges?: readonly PausedRange[] | undefined;
      readonly exclusions: ReturnType<typeof buildExclusionLookup>;
    },
  ) {
    const fetchLimit = Math.min(200, Math.max(40, options.limit * 3));
    const page = yield* threads
      .getTimelinePage(targetThreadId, {
        view: "messages",
        limit: fetchLimit,
        beforePosition: Number.POSITIVE_INFINITY,
      })
      .pipe(Effect.mapError(() => failed("Could not read side-chat history.")));

    const rawRows = [...page.items];
    // Fetch one boundary provenance page if any assistant reply in the window lacks its
    // originating user message, so excluded/paused user prompts never leak assistant echoes!
    if (page.hasEarlier && rawRows.length > 0) {
      const oldestPos = rawRows[0]!.position;
      const observedUserRuns = new Set<string>();
      for (const row of rawRows) {
        if (row.item.type === "user_message" && row.item.runId) {
          observedUserRuns.add(row.item.runId);
        }
      }
      const needsBoundary = rawRows.some(
        (row) =>
          row.item.type === "assistant_message" &&
          row.item.runId &&
          !observedUserRuns.has(row.item.runId),
      );
      if (needsBoundary && typeof oldestPos === "number" && Number.isFinite(oldestPos)) {
        const boundaryPage = yield* threads
          .getTimelinePage(targetThreadId, {
            view: "messages",
            limit: 120,
            beforePosition: oldestPos,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (boundaryPage && boundaryPage.items.length > 0) {
          for (const extraRow of boundaryPage.items) {
            if (extraRow.item.type === "user_message") {
              rawRows.push(extraRow);
            }
          }
        }
      }
    }

    rawRows.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    const blockedRuns = new Set<string>();
    const eligibleUserRuns = new Set<string>();
    const collected: Array<{
      readonly runId: string | null;
      readonly messageId: string;
      readonly role: "user" | "assistant";
      readonly text: string;
      readonly at: string;
    }> = [];

    for (const row of rawRows) {
      const item = row.item;
      if (
        row.visibility !== "local" ||
        row.sourceThreadId !== targetThreadId ||
        item.threadId !== targetThreadId ||
        (item.type !== "user_message" && item.type !== "assistant_message")
      ) {
        continue;
      }
      const at = DateTime.formatIso(item.updatedAt);
      const observedMs = Date.parse(at);
      const runId = item.runId ?? null;
      const inPaused =
        options.pausedRanges &&
        options.pausedRanges.length > 0 &&
        isTimestampInPausedRange(observedMs, options.pausedRanges);
      const msgHandle = `message:${targetThreadId}:${item.messageId}`;
      const chatHandle = `chat:${targetThreadId}:${item.messageId}`;
      const redactedText = redactMemorySecrets(item.text).text;
      const isExcluded =
        options.exclusions.sourceHandleHashes.has(fingerprintSourceHandle(msgHandle)) ||
        options.exclusions.sourceHandleHashes.has(fingerprintSourceHandle(chatHandle)) ||
        matchesExcludedContentHash(
          item.text,
          options.exclusions.contentHashes,
          options.exclusions.legacyContentHashes,
        ) ||
        matchesExcludedContentHash(
          redactedText,
          options.exclusions.contentHashes,
          options.exclusions.legacyContentHashes,
        ) ||
        filterExcludedMemoryLines(item.text, options.exclusions).removedCount > 0 ||
        filterExcludedMemoryLines(redactedText, options.exclusions).removedCount > 0;

      if (item.type === "user_message") {
        const isHubInitPrompt =
          item.creationSource === "server" &&
          item.createdBy === "agent" &&
          item.messageId.startsWith("pavra-chat-init-msg-");
        const disallowedSynthetic =
          Boolean(item.senderThreadId) ||
          Boolean(item.linkedSender) ||
          Boolean(item.scheduledTaskId) ||
          Boolean(item.workflowScript) ||
          Boolean(item.idleCompaction) ||
          item.status === "cancelled" ||
          (!isHubInitPrompt &&
            (item.createdBy !== "user" ||
              item.creationSource === "server" ||
              item.creationSource === "mcp" ||
              item.creationSource === "provider"));
        if (disallowedSynthetic || inPaused || isExcluded) {
          if (runId) blockedRuns.add(runId);
          continue;
        }
        const safeText = filterExcludedMemoryLines(redactedText, options.exclusions).content.trim();
        if (!safeText) {
          if (runId) blockedRuns.add(runId);
          continue;
        }
        if (runId) eligibleUserRuns.add(runId);
        collected.push({
          runId,
          messageId: item.messageId,
          role: "user",
          text: safeText,
          at,
        });
        continue;
      }

      if (
        item.streaming ||
        item.status !== "completed" ||
        Boolean(item.delivery) ||
        item.phase === "commentary" ||
        item.phase === "partial_answer"
      ) {
        continue;
      }
      if (inPaused || isExcluded) {
        if (runId) blockedRuns.add(runId);
        continue;
      }
      if (runId && (blockedRuns.has(runId) || !eligibleUserRuns.has(runId))) {
        continue;
      }
      if (!runId) continue;
      const safeText = filterExcludedMemoryLines(redactedText, options.exclusions).content.trim();
      if (!safeText) continue;
      collected.push({
        runId,
        messageId: item.messageId,
        role: "assistant",
        text: safeText,
        at,
      });
    }

    return collected
      .filter((entry) => !entry.runId || !blockedRuns.has(entry.runId))
      .slice(-options.limit)
      .map(({ messageId, role, text, at }) => ({ messageId, role, text, at }));
  });

  const run = Effect.fn("PavraChatService.run")(function* (
    callerThreadId: ThreadId,
    input: PavraChatInput,
  ) {
    if (assistant.network?.role === "member") {
      return yield* denied("pavra_chat is only available on the personal assistant host.");
    }
    const resolvedCaller = yield* assistant
      .resolvePersonalConversation(callerThreadId)
      .pipe(Effect.mapError((err) => denied(err.message)));
    const { binding, archived: callerArchived } = resolvedCaller;
    const isMainChat = callerThreadId === binding.threadId;

    if (input.action === "list") {
      if (!isMainChat) {
        return yield* denied("Only the main personal assistant chat can list side chats.");
      }
      const [workspace, pinState, seenState] = yield* tryFiles(() =>
        Promise.all([wsStore.read(binding), pinStore.read(binding.id), seenStore.read(binding.id)]),
      );
      const deletedSet = new Set(pinState.deletedThreadIds);
      const candidateChats = workspace.chats.filter(
        (chat) => isValidSideChatId(chat.threadId) && !deletedSet.has(chat.threadId),
      );
      const shellById = new Map<ThreadId, OrchestrationV2ThreadShell>();
      if (candidateChats.length > 0) {
        const snapshot = yield* threads
          .getShellSnapshot({ threadIds: candidateChats.map((c) => c.threadId) })
          .pipe(Effect.mapError(() => failed("Could not inspect side-chat shells.")));
        for (const shell of [...snapshot.threads, ...snapshot.archivedThreads]) {
          if (isValidSideShell(binding, shell)) {
            shellById.set(shell.id, shell);
          }
        }
      }
      const activeTasksByChat = new Map<ThreadId, number>();
      if (assistant.network?.role === "coordinator") {
        const outbox = yield* tryFiles(() =>
          taskLedger(secretsDir, assistant.network!.id).read(),
        ).pipe(
          Effect.map((ledger) => pruneCoordinatorLocalTasks(ledger).outbox),
          Effect.orElseSucceed(() => []),
        );
        for (const row of outbox) {
          if (!terminal(row.status)) {
            activeTasksByChat.set(row.assistant, (activeTasksByChat.get(row.assistant) ?? 0) + 1);
          }
        }
      }
      // Re-verify live Main Chat binding before returning.
      const recheckMain = yield* assistant
        .resolvePersonalConversation(callerThreadId)
        .pipe(Effect.mapError((err) => denied(err.message)));
      if (
        recheckMain.binding.id !== binding.id ||
        recheckMain.binding.threadId !== binding.threadId
      ) {
        return yield* denied("This personal assistant conversation is no longer active.");
      }

      const seenMap = buildChatSeenMap(seenState);
      const chats = candidateChats
        .filter((chat) => shellById.has(chat.threadId))
        .map((chat) => {
          const shell = shellById.get(chat.threadId)!;
          const runCompletedAt = shell.latestRunCompletedAt
            ? DateTime.toEpochMillis(shell.latestRunCompletedAt)
            : 0;
          const visibleMsgAt = shell.latestVisibleMessage?.updatedAt
            ? DateTime.toEpochMillis(shell.latestVisibleMessage.updatedAt)
            : 0;
          const latestMs = Math.max(runCompletedAt, visibleMsgAt);
          const latestActivityAt =
            latestMs > 0 ? DateTime.formatIso(DateTime.makeUnsafe(latestMs)) : null;
          const unreadState = computeSideChatUnread({
            archived: chat.archived || shell.archivedAt !== null,
            chatUpdatedAt: chat.updatedAt,
            seenAt: seenMap.get(chat.threadId),
            latestActivityAt,
            latestMessageRole:
              shell.latestVisibleMessage?.role === "user"
                ? "user"
                : shell.latestVisibleMessage?.role === "assistant"
                  ? "assistant"
                  : null,
          });
          return {
            threadId: chat.threadId,
            title: compactChatHubText(chat.title, 120) || "Side chat",
            spaceId: chat.spaceId,
            archived: chat.archived || shell.archivedAt !== null,
            unread: unreadState.unread,
            activeTaskCount: activeTasksByChat.get(chat.threadId) ?? 0,
            lastActivityAt: unreadState.lastActivityAt ?? chat.updatedAt,
          };
        });
      return { message: encodeJson({ chats }) };
    }

    if (input.action === "read") {
      if (!isMainChat) {
        return yield* denied("Only the main personal assistant chat can read side-chat history.");
      }
      const rawTarget = input.threadId?.trim();
      if (!rawTarget || !isPavraSideChat(rawTarget) || !isValidSideChatId(rawTarget as ThreadId)) {
        return yield* badRequest("Provide a valid side chat `threadId` from `pavra_chat list`.");
      }
      const targetThreadId = rawTarget as ThreadId;
      // Respect `memoryPaused` FAIL-CLOSED before reading private side-chat content!
      const pausedBefore = yield* tryFiles(() => readMemoryPaused(stateDir, binding.id)).pipe(
        Effect.orElseSucceed(() => true),
      );
      if (pausedBefore) {
        return yield* denied("Memory is paused. Resume memory before reading side-chat history.");
      }
      const [workspace, pinState, manifest, exclusionsStore, preMainEpoch, preSideEpoch] =
        yield* tryFiles(() =>
          Promise.all([
            wsStore.read(binding),
            pinStore.read(binding.id),
            memStore.readManifestRaw(binding.id),
            memStore.readExclusions(binding.id),
            readExclusionEpoch(stateDir, binding.id),
            memStore.readSideExclusionIndicator(binding.id, targetThreadId),
          ]),
        );
      if (manifest?.memoryPaused) {
        return yield* denied("Memory is paused. Resume memory before reading side-chat history.");
      }
      if (isDeletedSideChat(pinState, targetThreadId)) {
        return yield* badRequest("That side chat is not available.");
      }
      const chatEntry = workspace.chats.find((c) => c.threadId === targetThreadId);
      if (!chatEntry) {
        return yield* badRequest("That side chat is not available.");
      }
      const liveTarget = yield* assistant
        .resolvePersonalConversation(targetThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (
        !liveTarget ||
        liveTarget.binding.id !== binding.id ||
        liveTarget.binding.threadId !== binding.threadId
      ) {
        return yield* badRequest("That side chat is not available.");
      }

      const limit = Math.min(MAX_READ_LIMIT, Math.max(1, input.limit ?? DEFAULT_READ_LIMIT));
      const exclusions = buildExclusionLookup(exclusionsStore, targetThreadId);
      const messages = yield* readBoundedSideChatTurns(targetThreadId, {
        limit,
        pausedRanges: manifest?.pausedRanges,
        exclusions,
      });

      // Post-read TOCTOU re-verification: ownership, non-deleted, !memoryPaused, and exclusion epochs!
      const [postPaused, postPin, postMainEpoch, postSideEpoch] = yield* tryFiles(() =>
        Promise.all([
          readMemoryPaused(stateDir, binding.id),
          pinStore.read(binding.id),
          readExclusionEpoch(stateDir, binding.id),
          memStore.readSideExclusionIndicator(binding.id, targetThreadId),
        ]),
      );
      if (postPaused) {
        return yield* denied("Memory is paused. Resume memory before reading side-chat history.");
      }
      if (isDeletedSideChat(postPin, targetThreadId)) {
        return yield* badRequest("That side chat is no longer available.");
      }
      const [postMain, postTarget] = yield* Effect.all([
        assistant
          .resolvePersonalConversation(callerThreadId)
          .pipe(Effect.orElseSucceed(() => null)),
        assistant
          .resolvePersonalConversation(targetThreadId)
          .pipe(Effect.orElseSucceed(() => null)),
      ]);
      if (
        !postMain ||
        postMain.binding.id !== binding.id ||
        postMain.binding.threadId !== binding.threadId ||
        !postTarget ||
        postTarget.binding.id !== binding.id ||
        postTarget.binding.threadId !== binding.threadId
      ) {
        return yield* badRequest("That side chat is no longer available.");
      }
      if (postMainEpoch !== preMainEpoch || postSideEpoch !== preSideEpoch) {
        return yield* failed("Memory exclusions changed while reading side-chat history. Retry.");
      }

      // Enforce hard <= 12,000-char total JSON output ceiling by capping long individual turns,
      // dropping oldest turns, and binary-searching a safe UTF-16 prefix of `kept[0].text` so
      // even worst-case JSON control-character escaping NEVER exceeds MAX_READ_OUTPUT_CHARS!
      const safeTitle = compactChatHubText(chatEntry.title, 120) || "Side chat";
      const normalized = messages.map((msg) => ({
        ...msg,
        text:
          msg.text.length > 2_000
            ? `${sliceSafeUtf16Prefix(msg.text, 1_999).trimEnd()}…`
            : msg.text,
      }));
      const kept = [...normalized];
      const buildPayload = (rows: typeof kept, isTruncated: boolean) =>
        encodeJson({
          threadId: targetThreadId,
          title: safeTitle,
          archived: chatEntry.archived || postTarget.archived,
          truncated: isTruncated,
          messages: rows,
        });
      let serialized = buildPayload(kept, false);
      while (serialized.length > MAX_READ_OUTPUT_CHARS && kept.length > 1) {
        kept.shift();
        serialized = buildPayload(kept, true);
      }
      if (serialized.length > MAX_READ_OUTPUT_CHARS && kept.length === 1) {
        const only = kept[0]!;
        const emptySerialized = buildPayload([{ ...only, text: "" }], true);
        if (emptySerialized.length <= MAX_READ_OUTPUT_CHARS) {
          let low = 0;
          let high = only.text.length;
          let bestText = "";
          let bestSerialized = emptySerialized;
          while (low <= high) {
            const mid = Math.floor((low + high) / 2);
            const prefix = sliceSafeUtf16Prefix(only.text, mid).trimEnd();
            const candidateText = prefix.length > 0 ? `${prefix}…` : "";
            const candidateSerialized = buildPayload([{ ...only, text: candidateText }], true);
            if (candidateSerialized.length <= MAX_READ_OUTPUT_CHARS) {
              bestText = candidateText;
              bestSerialized = candidateSerialized;
              low = mid + 1;
            } else {
              high = mid - 1;
            }
          }
          kept[0] = { ...only, text: bestText };
          serialized = bestSerialized;
        } else {
          serialized = buildPayload([], true);
        }
      }
      return { message: serialized };
    }

    if (input.action === "create") {
      if (!isMainChat) {
        return yield* denied("Only the main personal assistant chat can create side chats.");
      }
      if (callerArchived) {
        return yield* denied(
          "Restore the main personal assistant conversation before creating a side chat.",
        );
      }
      if (!input.title?.trim() || !input.requestId?.trim()) {
        return yield* badRequest("Provide `title` and `requestId` to create a side chat.");
      }
      if (!assistant.createSideChatForHub) {
        return yield* failed("Side-chat creation is unavailable on this host.");
      }
      const created = yield* assistant.createSideChatForHub({
        callerThreadId,
        requestId: input.requestId.trim(),
        title: input.title.trim(),
        spaceId: input.spaceId?.trim() || null,
        ...(input.initialPrompt?.trim() ? { initialPrompt: input.initialPrompt.trim() } : {}),
      });
      return { message: encodeJson(created) };
    }

    // `action === "report"` (Active non-archived Side Chat only)
    if (isMainChat) {
      return yield* denied("Only an active side chat can report takeaways to the main chat.");
    }
    if (callerArchived) {
      return yield* denied("Archived side chats cannot send reports to the main chat.");
    }
    const rawSummary = input.summary?.trim();
    const rawRequestId = input.requestId?.trim();
    if (!rawSummary || rawSummary.length > 1200) {
      return yield* badRequest("Provide a concise `summary` (1-1200 characters) to report.");
    }
    if (!rawRequestId || rawRequestId.length > 150) {
      return yield* badRequest("Provide a stable `requestId` (1-150 characters) for `report`.");
    }

    const [workspace, pinState, exclusionsStore] = yield* tryFiles(() =>
      Promise.all([
        wsStore.read(binding),
        pinStore.read(binding.id),
        memStore.readExclusions(binding.id),
      ]),
    );
    if (isDeletedSideChat(pinState, callerThreadId)) {
      return yield* denied("This side chat is no longer active.");
    }
    const sideEntry = workspace.chats.find((c) => c.threadId === callerThreadId);
    if (!sideEntry || sideEntry.archived) {
      return yield* denied("Archived or unregistered side chats cannot report to the main chat.");
    }

    const exclusions = buildExclusionLookup(exclusionsStore, callerThreadId);
    if (
      matchesExcludedContentHash(
        rawSummary,
        exclusions.contentHashes,
        exclusions.legacyContentHashes,
      ) ||
      filterExcludedMemoryLines(rawSummary, exclusions).removedCount > 0
    ) {
      return yield* badRequest(
        "This summary matches forgotten content and cannot be reported to the main chat.",
      );
    }
    const redactedSummary = compactChatHubText(rawSummary, 1000);
    if (!redactedSummary) {
      return yield* badRequest("Summary is empty after secret redaction.");
    }
    if (
      matchesExcludedContentHash(
        redactedSummary,
        exclusions.contentHashes,
        exclusions.legacyContentHashes,
      ) ||
      filterExcludedMemoryLines(redactedSummary, exclusions).removedCount > 0
    ) {
      return yield* badRequest(
        "This summary matches forgotten content and cannot be reported to the main chat.",
      );
    }

    // Record accurate exchange provenance so automatic idle summary handoff never duplicates
    // an explicit `pavra_chat report` AND mid-turn calls (Turn 2 activeRunId !== null) NEVER
    // misattribute the report to Turn 1's completed message IDs!
    const [callerShell, latestPage] = yield* Effect.all([
      threads.getThreadShell(callerThreadId).pipe(Effect.orElseSucceed(() => null)),
      threads
        .getTimelinePage(callerThreadId, {
          view: "messages",
          limit: 20,
          beforePosition: Number.POSITIVE_INFINITY,
        })
        .pipe(Effect.orElseSucceed(() => null)),
    ]);
    const isMidTurn = callerShell !== null && callerShell.activeRunId !== null;
    let sourceMessageId: string | undefined;
    let sourceAnswerMessageId: string | undefined;
    let completedExchangeForWatermark:
      | { readonly answerMessageId: string; readonly answerUpdatedAt: string }
      | undefined;
    if (isMidTurn && callerShell) {
      const activeUserRow = latestPage?.items.find(
        (row) =>
          row.visibility === "local" &&
          row.sourceThreadId === callerThreadId &&
          row.item.threadId === callerThreadId &&
          row.item.type === "user_message" &&
          row.item.runId === callerShell.activeRunId,
      );
      if (activeUserRow && activeUserRow.item.type === "user_message") {
        sourceMessageId = activeUserRow.item.messageId;
      }
    } else {
      const latestExchanges = latestPage
        ? completedExchanges(callerThreadId, latestPage.items)
        : [];
      const latestExchange =
        latestExchanges.length > 0 ? latestExchanges[latestExchanges.length - 1] : undefined;
      if (latestExchange) {
        sourceMessageId = latestExchange.request.messageId;
        sourceAnswerMessageId = latestExchange.answer.messageId;
        completedExchangeForWatermark = {
          answerMessageId: latestExchange.answer.messageId,
          answerUpdatedAt: latestExchange.answer.updatedAt,
        };
      }
    }

    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const nowMs = DateTime.toEpochMillis(now);

    const recorded = yield* tryFiles(() =>
      hubStore.recordExplicitReport(binding.id, {
        originChatId: callerThreadId,
        originChatTitle: sideEntry.title,
        requestId: rawRequestId,
        summary: redactedSummary,
        ...(sourceMessageId !== undefined ? { sourceMessageId } : {}),
        ...(sourceAnswerMessageId !== undefined ? { sourceAnswerMessageId } : {}),
        nowIso,
        nowMs,
      }),
    );

    if (recorded.status === "conflict") {
      return yield* badRequest("That requestId was already used for a different report summary.");
    }
    if (recorded.status === "rate_limited") {
      return yield* badRequest(
        "Too many recent reports from this side chat. Wait a few minutes before reporting again.",
      );
    }
    if (recorded.status === "backpressure") {
      return yield* failed("Main chat briefing queue is full. Try again shortly.");
    }

    if (recorded.status === "queued" && completedExchangeForWatermark) {
      yield* tryFiles(() =>
        memStore.updateSideCapture(binding.id, (current) => {
          const existing = current.chats.find((e) => e.threadId === callerThreadId);
          return {
            ...current,
            chats: [
              ...current.chats.filter((e) => e.threadId !== callerThreadId),
              {
                ...(existing ?? { threadId: callerThreadId }),
                lastBriefedMessageId: completedExchangeForWatermark.answerMessageId,
                lastBriefedAt: completedExchangeForWatermark.answerUpdatedAt as IsoDateTime,
              },
            ],
          };
        }),
      ).pipe(Effect.ignore);
    }

    // Attempt immediate delivery into Main Chat (if Main Chat is busy/archived, it remains durably
    // queued in `chat-hub/<bindingId>.json` and drains on the next tick).
    yield* drainBriefingsForBinding(binding).pipe(Effect.ignore);
    return {
      message: encodeJson({
        status: recorded.status,
        eventKey: recorded.eventKey,
      }),
    };
  });

  const drainBriefings = Effect.gen(function* () {
    if (assistant.network?.role === "member") return;
    const binding = yield* assistant.resolve("personal").pipe(Effect.option);
    if (Option.isNone(binding)) return;
    yield* drainBriefingsForBinding(binding.value);
  });

  const handoffIdleSideChats = Effect.gen(function* () {
    if (assistant.network?.role === "member") return;
    const binding = yield* assistant.resolve("personal").pipe(Effect.option);
    if (Option.isNone(binding)) return;
    yield* handoffIdleSideChatsForBinding(binding.value);
  });

  const tick = Effect.gen(function* () {
    if (assistant.network?.role === "member") return;
    const binding = yield* assistant.resolve("personal").pipe(Effect.option);
    if (Option.isNone(binding)) return;
    yield* drainBriefingsForBinding(binding.value).pipe(Effect.ignore);
    yield* handoffIdleSideChatsForBinding(binding.value).pipe(Effect.ignore);
  });

  return PavraChatService.of({
    run,
    drainBriefings,
    handoffIdleSideChats,
    tick,
  });
});

export const layer = Layer.effect(
  PavraChatMcp,
  Effect.map(PavraChatService, (service) => PavraChatMcp.of({ run: service.run })),
).pipe(Layer.provideMerge(Layer.effect(PavraChatService, make)));
