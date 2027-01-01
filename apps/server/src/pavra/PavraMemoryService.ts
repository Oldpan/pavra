// oxlint-disable effecttsgo/node-builtin-import -- Server-owned memory control plane, Dreaming scheduler, and scoped MCP retrieval.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import type { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PAVRA_MEMORY_CHARS, PAVRA_MEMORY_LINES } from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_MEMORY_CLAIMS_MAX,
  type PavraChatSearchHit,
  PavraMemoryCommandInput,
  type PavraMemoryCommandResult,
  PavraMemorySnapshot,
  type PavraMemoryClaim,
} from "@t3tools/contracts/pavraMemory";
import { isPavraSideChat } from "@t3tools/contracts/pavraWorkspace";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ServerConfig } from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import {
  assistantHome,
  isAssistantFileError,
  readPrivateFile,
  type Binding,
} from "./assistantHome.ts";
import { assistantWorkspaceStore } from "./assistantWorkspace.ts";
import { chatPinStore } from "./chatPinStore.ts";
import { completedExchanges, suitableForDigest } from "./journalDigest.ts";
import { conversationFile, pageFile } from "./journalStore.ts";
import * as JournalWriter from "./JournalWriter.ts";
import { PavraBackgroundRunner } from "./PavraBackgroundRunner.ts";
import {
  buildDreamingExtractionPrompt,
  buildDreamingSnapshot,
  buildSideChatDreamingSnapshot,
  canRunAutomaticDreaming,
  commitDreamingPlan,
  consolidateDreamCandidates,
  parseDreamCandidates,
  validateDreamExtractionEntries,
  type DreamingSnapshot,
} from "./memoryDreaming.ts";
import {
  runReflectiveDreamingWithRunner,
  type ReflectiveDreamOutputs,
} from "./memoryReflectiveDreaming.ts";
import { buildEmbeddingModelKey, memoryEmbeddingIndexStore } from "./memoryEmbeddingIndex.ts";
import {
  buildForgetPlan,
  executeForgetSweep,
  type JournalForgetRequest,
  type StoredForgetPlan,
  type WorkspaceForgetRequest,
  type WorkspaceForgetRollback,
} from "./memoryForget.ts";
import {
  filterExcludedMemoryLines,
  fingerprintMemoryContentCandidates,
  fingerprintSourceHandle,
  formatCanonicalMemoryBullet,
  matchesExcludedContentHash,
  normalizeMemoryBulletKey,
  redactMemorySecrets,
  sha256Hex,
} from "./memoryRedaction.ts";
import {
  explainScopedClaims,
  getScopedMemoryRef,
  reindexScopedMemory,
  resolveOriginBoundApiKey,
  searchScopedMemory,
  testRetrievalEndpoints,
  validateRetrievalBaseUrl,
  type RetrievalSourceKind,
  type ScopedChatHistorySnippet,
} from "./memoryRetrieval.ts";
import {
  appendDailyMemoryEntry,
  countReflectiveArtifacts,
  deleteAssistantLibraryFile,
  listAssistantLibraryFiles,
  listStandingIdentityFiles,
  mkdirAssistantLibrary,
  parseAlignmentSynthesisProvenance,
  readAssistantLibraryFile,
  readStandingIdentityFile,
  rebuildAlignmentSynthesis,
  renameAssistantLibraryFile,
  saveStandingIdentityFile,
  writeAssistantLibraryFile,
} from "./memoryStandingFiles.ts";
import {
  applyPauseTransition,
  buildClaimExclusionFilter,
  buildConflictExclusionFilter,
  buildExclusionLookup,
  buildExpiredClaimIndex,
  buildOriginExcludedClaimLookup,
  computeEffectiveClaimSalience,
  countMemoryLines,
  isClaimEffective,
  isClaimExcluded,
  isConflictExcluded,
  isTimestampInPausedRange,
  memoryVersionStore,
  mergeExclusionLookups,
  PAVRA_MEMORY_CLAIMS_TOTAL_MAX,
  readExclusionEpoch,
  readMemoryPaused,
  readSideSearchInvalidationEpoch,
  retrievalConfigFingerprint,
  toPublicRetrievalConfig,
  type PausedRange,
} from "./memoryVersioning.ts";
import { onSideChatRetired, withBindingMemoryLock } from "./memoryWriteCoordinator.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import { PavraChatService } from "./PavraChatService.ts";
import { PavraSpaceService } from "./PavraSpaceService.ts";
import { spaceAppsStore } from "./spaceAppsStore.ts";
import { buildSandboxedSpaceDocument } from "@t3tools/shared/pavra/interactiveSpace";
import { PavraGoalBookkeepingService } from "./PavraGoalBookkeepingService.ts";
import { PavraJournalService } from "./PavraJournalService.ts";

export interface PavraMemoryMcpInput {
  readonly action: "search" | "get" | "explain";
  readonly query?: string | undefined;
  readonly limit?: number | undefined;
  readonly kinds?: readonly RetrievalSourceKind[] | undefined;
  readonly ref?: string | undefined;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly claimId?: string | undefined;
}

export class PavraMemoryMcp extends Context.Service<
  PavraMemoryMcp,
  {
    readonly query: (
      callerThreadId: ThreadId,
      input: PavraMemoryMcpInput,
    ) => Effect.Effect<{ readonly message: string }, OrchestratorMcpFailure>;
  }
>()("t3/pavra/PavraMemoryService/PavraMemoryMcp") {}

type Failure = OrchestrationDispatchCommandError;

export class PavraMemoryService extends Context.Service<
  PavraMemoryService,
  {
    readonly subscribe: (threadId: ThreadId) => Stream.Stream<PavraMemorySnapshot, Failure>;
    readonly command: (
      input: PavraMemoryCommandInput,
    ) => Effect.Effect<PavraMemoryCommandResult, Failure>;
    readonly mcpQuery: (
      callerThreadId: ThreadId,
      input: PavraMemoryMcpInput,
    ) => Effect.Effect<{ readonly message: string }, OrchestratorMcpFailure>;
    readonly cancelSideDreaming: (bindingId: string, threadId: ThreadId) => Effect.Effect<void>;
    readonly tick: Effect.Effect<void>;
    readonly run: Effect.Effect<never>;
  }
>()("t3/pavra/PavraMemoryService") {}

const failed = (message: string) => new OrchestrationDispatchCommandError({ message });
const decodeCommand = Schema.decodeUnknownEffect(PavraMemoryCommandInput);
const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const sameSnapshot = Schema.toEquivalence(PavraMemorySnapshot);
const MAX_FORGET_PLANS = 32;
const EMPTY_MEMORY_REVISION = NodeCrypto.createHash("sha256").update("").digest("hex");
const SCOPED_SIDE_RETRIEVAL_PUBLIC = {
  embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
  rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
  activeMode: "lexical" as const,
  degradedToLexical: false,
  healthStatus: "lexical" as const,
};
const TIMELINE_PAGE_SIZE = 160;
const MAX_SEARCH_MESSAGES_PER_CHAT = 1_000;
const MAX_RETRIEVAL_MESSAGES = 320;

function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function safeHtmlFilename(title: string): string {
  const cleaned = title
    .trim()
    .replace(/[\\/:*?"<>|]+/gu, "-")
    .replace(/\s+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "")
    .slice(0, 80);
  return `${cleaned || "pavra-space"}.html`;
}

function renderSpacePageHtml(title: string, markdown: string, updatedAt: string | null): string {
  const lines = markdown.split(/\r\n?|\n/u);
  const blocks: string[] = [];
  let inList = false;
  let inCode = false;
  let codeLines: string[] = [];

  const closeList = () => {
    if (inList) {
      blocks.push("</ul>");
      inList = false;
    }
  };

  for (const rawLine of lines) {
    if (rawLine.trim().startsWith("```")) {
      closeList();
      if (inCode) {
        blocks.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
        codeLines = [];
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(rawLine);
      continue;
    }
    const line = rawLine.trim();
    if (!line) {
      closeList();
      continue;
    }
    const heading = /^(#{1,4})\s+(.+)$/u.exec(line);
    if (heading) {
      closeList();
      const level = Math.min(4, heading[1]!.length);
      blocks.push(`<h${level}>${escapeHtml(heading[2]!)}</h${level}>`);
      continue;
    }
    const check = /^[-*]\s+\[([ xX])\]\s+(.+)$/u.exec(line);
    if (check) {
      if (!inList) {
        blocks.push('<ul class="checklist">');
        inList = true;
      }
      const checked = check[1]!.toLowerCase() === "x";
      blocks.push(
        `<li class="${checked ? "done" : "todo"}"><span class="box">${checked ? "✓" : ""}</span><span>${escapeHtml(check[2]!)}</span></li>`,
      );
      continue;
    }
    const bullet = /^[-*•]\s+(.+)$/u.exec(line);
    if (bullet) {
      if (!inList) {
        blocks.push("<ul>");
        inList = true;
      }
      blocks.push(`<li>${escapeHtml(bullet[1]!)}</li>`);
      continue;
    }
    const quote = /^>\s+(.+)$/u.exec(line);
    if (quote) {
      closeList();
      blocks.push(`<blockquote>${escapeHtml(quote[1]!)}</blockquote>`);
      continue;
    }
    closeList();
    blocks.push(`<p>${escapeHtml(line)}</p>`);
  }
  if (inCode && codeLines.length > 0) {
    blocks.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
  }
  closeList();

  const metaLine = updatedAt
    ? `<p class="meta">Exported from Pavra · ${escapeHtml(updatedAt)}</p>`
    : "";
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline';\">",
    `<title>${escapeHtml(title)}</title>`,
    "<style>",
    "body{margin:0;padding:32px 20px;background:#faf9f6;color:#1b1a17;font:16px/1.65 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;}",
    "main{max-width:760px;margin:0 auto;background:#fff;border:1px solid #e7e5e0;border-radius:16px;padding:32px 36px;box-shadow:0 2px 12px rgba(0,0,0,0.03);}",
    "h1,h2,h3,h4{line-height:1.3;margin:1.4em 0 0.5em;font-weight:650;}",
    "h1{margin-top:0;font-size:1.75rem;}",
    ".meta{color:#6f6b63;font-size:0.85rem;margin-top:-0.25rem;margin-bottom:1.5rem;}",
    "ul{padding-left:1.3rem;}",
    "ul.checklist{list-style:none;padding-left:0;}",
    "ul.checklist li{display:flex;align-items:flex-start;gap:10px;margin:6px 0;}",
    "ul.checklist li.done span:last-child{text-decoration:line-through;color:#6f6b63;}",
    ".box{width:18px;height:18px;border:1.5px solid #9b958b;border-radius:5px;display:inline-flex;align-items:center;justify-content:center;font-size:12px;flex:none;margin-top:3px;}",
    "blockquote{margin:1em 0;padding:8px 16px;border-left:3px solid #d4cfc4;color:#4f4b44;background:#faf9f6;border-radius:0 8px 8px 0;}",
    "pre{background:#f4f2ec;padding:14px;border-radius:10px;overflow-x:auto;font-size:0.9rem;}",
    "</style>",
    "</head>",
    "<body>",
    `<main><h1>${escapeHtml(title)}</h1>${metaLine}${blocks.join("\n")}</main>`,
    "</body>",
    "</html>",
  ]
    .join("\n")
    .slice(0, 256 * 1024);
}

const files = <A>(load: () => Promise<A>) =>
  Effect.tryPromise({
    try: load,
    catch: (cause) =>
      failed(
        isAssistantFileError(cause)
          ? cause.message
          : "Pavra could not access assistant memory state.",
      ),
  });

export const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig;
  const assistant = yield* PavraAssistant;
  const threads = yield* ThreadManagementService;
  const writer = yield* JournalWriter.JournalWriter;
  const backgroundRunnerOpt = yield* Effect.serviceOption(PavraBackgroundRunner);
  const journalService = yield* Effect.serviceOption(PavraJournalService);
  const goalBookkeepingService = yield* Effect.serviceOption(PavraGoalBookkeepingService);
  const spaceService = yield* Effect.serviceOption(PavraSpaceService);
  const chatService = yield* Effect.serviceOption(PavraChatService);
  const serviceScope = yield* Effect.scope;
  const store = memoryVersionStore(stateDir);
  const serial = yield* Semaphore.make(1);
  const lock = serial.withPermits(1);
  const changed = yield* PubSub.sliding<void>(1);
  const notify = PubSub.publish(changed, undefined).pipe(Effect.asVoid);

  const wake = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(changed);
      return Stream.concat(Stream.make(undefined), Stream.fromSubscription(subscription));
    }),
  );

  // Per-binding active Dreaming job fence + abort signal (cancelled immediately on Pause, Forget,
  // or side-chat archive/delete).
  const activeDreamJobs = new Map<
    string,
    {
      readonly jobId: string;
      readonly sourceThreadId: ThreadId;
      readonly stop: Deferred.Deferred<void>;
    }
  >();
  const makeServices = yield* Effect.context<never>();
  const runSyncWithMakeServices = Effect.runSyncWith(makeServices);
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      onSideChatRetired(stateDir, (bindingId, threadId) => {
        const running = activeDreamJobs.get(bindingId);
        if (running && running.sourceThreadId === threadId) {
          activeDreamJobs.delete(bindingId);
          runSyncWithMakeServices(Deferred.succeed(running.stop, undefined));
        }
        if (Option.isSome(backgroundRunnerOpt)) {
          runSyncWithMakeServices(
            backgroundRunnerOpt.value.cancelBinding(bindingId).pipe(Effect.ignore),
          );
        }
      }),
    ),
    (unsubscribe) => Effect.sync(unsubscribe),
  );
  const forgetPlans = new Map<string, StoredForgetPlan>();
  const recoveredBindings = new Set<string>();
  const lastNotifiedExpiredClaimKeys = new Map<string, string>();
  const backgroundReindexGen = new Map<string, number>();

  const cancelBackgroundReindex = (bindingId: string) => {
    backgroundReindexGen.set(bindingId, (backgroundReindexGen.get(bindingId) ?? 0) + 1);
  };

  /**
   * Schedules a non-blocking, debounced background semantic reindex after Dreaming or Forget
   * commits. Never blocks durability, skips immediately when paused or when embedding is disabled,
   * and respects all live fences inside `reindexScopedMemory`.
   */
  const scheduleBackgroundReindex = Effect.fn("PavraMemoryService.scheduleBackgroundReindex")(
    function* (binding: Binding) {
      const nextGen = (backgroundReindexGen.get(binding.id) ?? 0) + 1;
      backgroundReindexGen.set(binding.id, nextGen);
      const task = Effect.gen(function* () {
        yield* Effect.sleep("2 seconds");
        if (backgroundReindexGen.get(binding.id) !== nextGen) return;
        const paused = yield* files(() => readMemoryPaused(stateDir, binding.id)).pipe(
          Effect.orElseSucceed(() => true),
        );
        if (paused) return;
        const loadedCfg = yield* files(() => store.readRetrievalConfigSafe(binding.id)).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (
          !loadedCfg ||
          loadedCfg.corrupted ||
          !loadedCfg.config.embedding.enabled ||
          validateRetrievalBaseUrl(loadedCfg.config.embedding.baseUrl) === null
        ) {
          return;
        }
        if (backgroundReindexGen.get(binding.id) !== nextGen) return;
        const services = yield* Effect.context<never>();
        const runWithServices = Effect.runPromiseWith(services);
        const now = yield* DateTime.now;
        const isBindingLive = () =>
          runWithServices(
            assistant.resolve("personal").pipe(
              Effect.map((b) => b.id === binding.id),
              Effect.orElseSucceed(() => false),
            ),
          );
        const isSideThreadLive = (sideTid: ThreadId) =>
          runWithServices(
            assistant.resolvePersonalConversation(sideTid).pipe(
              Effect.map((c) => c.binding.id === binding.id && !c.archived),
              Effect.orElseSucceed(() => false),
            ),
          );
        yield* Effect.tryPromise({
          try: () =>
            reindexScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              incremental: true,
              getNowMs: () =>
                runWithServices(DateTime.now.pipe(Effect.map(DateTime.toEpochMillis))),
              nowIso: DateTime.formatIso(now),
              isBindingLive,
              isSideThreadLive,
            }),
          catch: () => undefined,
        }).pipe(Effect.ignore);
        yield* notify;
      }).pipe(Effect.ignore);
      yield* Effect.forkIn(task, serviceScope);
    },
  );

  const cancelActiveDreamJob = Effect.fn("PavraMemoryService.cancelActiveDreamJob")(function* (
    bindingId: string,
    onlySourceThreadId?: ThreadId,
  ) {
    const running = activeDreamJobs.get(bindingId);
    if (
      running &&
      (onlySourceThreadId === undefined || running.sourceThreadId === onlySourceThreadId)
    ) {
      activeDreamJobs.delete(bindingId);
      yield* Deferred.succeed(running.stop, undefined);
    }
  });

  const cancelSideDreaming = Effect.fn("PavraMemoryService.cancelSideDreaming")(function* (
    bindingId: string,
    threadId: ThreadId,
  ) {
    yield* cancelActiveDreamJob(bindingId, threadId);
  });

  const pruneForgetPlans = (nowMs: number) => {
    for (const [id, entry] of forgetPlans) {
      if (Date.parse(entry.plan.expiresAt) <= nowMs) forgetPlans.delete(id);
    }
    while (forgetPlans.size > MAX_FORGET_PLANS) {
      const oldest = forgetPlans.keys().next().value;
      if (!oldest) break;
      forgetPlans.delete(oldest);
    }
  };

  const isSideConversation = (binding: Binding, threadId: ThreadId): boolean =>
    isPavraSideChat(threadId) && threadId !== binding.threadId;

  const resolvePersonal = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (assistant.network?.role === "member") {
      return yield* failed("Assistant memory is only available on the coordinator.");
    }
    const conversation = yield* assistant.resolvePersonalConversation(threadId);
    // Keep side-chat availability isolated from main memory recovery / corrupted main history!
    if (
      !isSideConversation(conversation.binding, threadId) &&
      !recoveredBindings.has(conversation.binding.id)
    ) {
      yield* files(() => store.recoverPendingOnly(conversation.binding));
      recoveredBindings.add(conversation.binding.id);
    }
    return conversation;
  });

  const requireMainConversation = Effect.fnUntraced(function* (threadId: ThreadId) {
    const conversation = yield* resolvePersonal(threadId);
    if (isSideConversation(conversation.binding, threadId)) {
      return yield* failed("This memory action is only available in the main assistant chat.");
    }
    return conversation;
  });

  const buildSnapshot = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { binding } = yield* resolvePersonal(threadId);
    const isSide = isSideConversation(binding, threadId);
    if (isSide) {
      // Side chats NEVER receive main MEMORY.md, versions, claims, conflicts, main retrieval
      // endpoints/stats, or main exclusion counts. Publish ONLY this side chat's own isolated
      // epoch so side-chat Forget invalidates open side-chat Forget previews cleanly!
      const [paused, sideExclusionEpoch] = yield* files(() =>
        Promise.all([
          readMemoryPaused(stateDir, binding.id),
          store.readSideExclusionIndicator(binding.id, threadId),
        ]),
      );
      const snapshot: PavraMemorySnapshot = {
        bindingId: binding.id,
        threadId,
        scope: "side",
        paused,
        revision: EMPTY_MEMORY_REVISION,
        content: "",
        activeVersionId: null,
        versions: [],
        claims: [],
        conflicts: [],
        dreaming: {
          running: false,
          lastRunAt: null,
          lastRunSummary: null,
        },
        retrieval: SCOPED_SIDE_RETRIEVAL_PUBLIC,
        exclusionCount: sideExclusionEpoch,
      };
      return snapshot;
    }

    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    // Recover staged pending transactions WITHOUT destructively rewriting external MEMORY.md edits.
    yield* files(() => store.recoverPendingOnly(binding));
    const manifest = yield* files(() => store.readManifestOrDefault(binding.id));
    const [
      claimsStore,
      claimMetaEntries,
      exclusionsStore,
      retrievalLoaded,
      retrievalHealth,
      indexStats,
      mainExclusionEpoch,
      sideSearchEpoch,
      workspaceForCounts,
      pinStateForCounts,
    ] = yield* files(() =>
      Promise.all([
        store.readAllClaims(binding.id),
        store.readClaimMetaEntries(binding.id),
        store.readExclusions(binding.id),
        store.readRetrievalConfigSafe(binding.id),
        store.readRetrievalHealth(binding.id),
        memoryEmbeddingIndexStore(stateDir).readStats(binding.id),
        readExclusionEpoch(stateDir, binding.id),
        readSideSearchInvalidationEpoch(stateDir, binding.id),
        assistantWorkspaceStore(stateDir)
          .read(binding)
          .catch(() => null),
        chatPinStore(stateDir)
          .read(binding.id)
          .catch(() => null),
      ]),
    );
    const searchInvalidationEpoch = mainExclusionEpoch + sideSearchEpoch;
    const exclusions = buildExclusionLookup(exclusionsStore);
    const inactiveSideThreadsForCounts = new Set<string>(pinStateForCounts?.deletedThreadIds ?? []);
    for (const chat of workspaceForCounts?.chats ?? []) {
      if (chat.archived && chat.threadId !== binding.threadId) {
        inactiveSideThreadsForCounts.add(chat.threadId);
      }
    }
    const expiredIndexForCounts = buildExpiredClaimIndex(
      claimsStore.claims,
      nowMs,
      claimMetaEntries,
      { includeNorms: false },
    );
    const reflectiveCounts = yield* files(() =>
      countReflectiveArtifacts({
        stateDir,
        binding,
        exclusions,
        exclusionsStore,
        inactiveSideThreads: inactiveSideThreadsForCounts,
        expiredIndex: expiredIndexForCounts,
      }),
    );
    const memoryExclusions = mergeExclusionLookups(
      exclusions,
      buildOriginExcludedClaimLookup({
        claims: claimsStore.claims,
        exclusionsStore,
        callerThreadId: binding.threadId,
        nowMs,
      }),
    );
    const conflictExcluded = buildConflictExclusionFilter(exclusionsStore, binding.threadId);
    // Read MEMORY.md with bounded fallback for externally overgrown files (>200 lines or >16,000
    // chars) AND detect lossy previews (redacted secrets / excluded / expired lines) so both Web
    // and Mobile keep the raw index read-only instead of offering an unsavable or lossy Save!
    const { revision, filteredContent, contentTruncated, contentReadOnly } = yield* files(
      async () => {
        const detail = await readStandingIdentityFile({
          stateDir,
          binding,
          fileName: "MEMORY.md",
          exclusions: memoryExclusions,
          claims: claimsStore.claims,
          claimMetaEntries,
          nowMs,
        });
        return {
          revision: detail.revision,
          filteredContent: detail.content,
          contentTruncated: detail.truncated === true,
          contentReadOnly: detail.readOnly === true || detail.truncated === true,
        };
      },
    );
    const claimExcluded = buildClaimExclusionFilter(exclusionsStore, binding.threadId);
    const allProjectedClaims = claimsStore.claims
      .filter((c) => c.status !== "forgotten" && !claimExcluded(c))
      .map((c) =>
        c.status === "active" && !isClaimEffective(c, nowMs)
          ? { ...c, status: "expired" as const }
          : c,
      );
    const projectedClaims = allProjectedClaims.slice(0, PAVRA_MEMORY_CLAIMS_MAX);
    const totalActiveClaimsCount = allProjectedClaims.filter((c) => c.status === "active").length;
    let expiredMetaCount = 0;
    for (const meta of claimMetaEntries) {
      if (
        meta.expired === true ||
        (meta.validUntil !== undefined && Date.parse(meta.validUntil) <= nowMs)
      ) {
        expiredMetaCount += 1;
      }
    }
    const snapshot: PavraMemorySnapshot = {
      bindingId: binding.id,
      threadId,
      scope: "main",
      paused: manifest.memoryPaused,
      revision,
      content: filteredContent,
      ...(contentTruncated ? { contentTruncated: true } : {}),
      ...(contentReadOnly ? { contentReadOnly: true } : {}),
      activeVersionId: revision === manifest.currentRevision ? manifest.activeVersionId : null,
      versions: manifest.versions.map((v) => {
        const safeSummary =
          redactMemorySecrets(v.summary).text.trim().slice(0, 240) || "Updated MEMORY.md";
        return safeSummary === v.summary ? v : { ...v, summary: safeSummary };
      }),
      claims: projectedClaims,
      conflicts: manifest.pendingConflicts
        .filter((c) => !conflictExcluded(c))
        .map((c) => {
          const safeCurrent = redactMemorySecrets(c.currentText).text.slice(0, PAVRA_MEMORY_CHARS);
          const safeCandidate = redactMemorySecrets(c.candidateText).text.slice(
            0,
            PAVRA_MEMORY_CHARS,
          );
          const safeMem =
            c.candidateMemoryContent !== undefined
              ? redactMemorySecrets(c.candidateMemoryContent).text.slice(0, PAVRA_MEMORY_CHARS)
              : undefined;
          if (
            safeCurrent === c.currentText &&
            safeCandidate === c.candidateText &&
            safeMem === c.candidateMemoryContent
          ) {
            return c;
          }
          return {
            ...c,
            currentText: safeCurrent,
            candidateText: safeCandidate,
            ...(safeMem !== undefined ? { candidateMemoryContent: safeMem } : {}),
          };
        }),
      dreaming: {
        running: activeDreamJobs.has(binding.id),
        lastRunAt: manifest.dreaming.lastRunAt,
        lastRunSummary: manifest.dreaming.lastRunSummary
          ? {
              ...manifest.dreaming.lastRunSummary,
              summary:
                redactMemorySecrets(manifest.dreaming.lastRunSummary.summary)
                  .text.trim()
                  .slice(0, 240) || "Dreaming run",
            }
          : null,
      },
      retrieval: toPublicRetrievalConfig(
        retrievalLoaded.config,
        retrievalHealth,
        indexStats ?? undefined,
      ),
      exclusionCount: exclusionsStore.exclusions.filter(
        (entry) => entry.scopeKey === `binding:${binding.id}`,
      ).length,
      ...(expiredMetaCount > 0 ? { expiredMetaCount } : {}),
      ...(searchInvalidationEpoch > 0 ? { searchInvalidationEpoch } : {}),
      ...(totalActiveClaimsCount > 0 ? { totalClaimsCount: totalActiveClaimsCount } : {}),
      ...(reflectiveCounts.dreams > 0 ||
      reflectiveCounts.relationships > 0 ||
      reflectiveCounts.playbooks > 0
        ? { reflectiveCounts }
        : {}),
    };
    return snapshot;
  });

  /**
   * Loads eligible, provenance-checked conversation messages by paginating backward through
   * timeline pages. When `filterSensitive` is enabled (retrieval / reindex paths), enforces
   * `pausedRanges`, `suitableForDigest`, and `redactMemorySecrets` — excluding entire runs whose
   * user prompt was synthetic, paused, or sensitive so assistant echoes can never leak.
   */
  const loadEligibleChatHistory = Effect.fnUntraced(function* (
    threadId: ThreadId,
    options: {
      readonly maxMessages: number;
      readonly pausedRanges?: readonly PausedRange[] | undefined;
      readonly filterSensitive: boolean;
      readonly exclusions?: ReturnType<typeof buildExclusionLookup> | undefined;
    },
  ): Effect.fn.Return<readonly ScopedChatHistorySnippet[]> {
    const rawRows: Array<
      Effect.Success<ReturnType<typeof threads.getTimelinePage>>["items"][number]
    > = [];
    let beforePosition = Number.POSITIVE_INFINITY;
    const pageBudget = Math.max(1, Math.ceil(options.maxMessages / TIMELINE_PAGE_SIZE) + 1);
    let hasEarlierAfterWindow = false;
    for (
      let pageIdx = 0;
      pageIdx < pageBudget && rawRows.length < options.maxMessages;
      pageIdx += 1
    ) {
      const remaining = Math.min(TIMELINE_PAGE_SIZE, options.maxMessages - rawRows.length);
      const page = yield* threads
        .getTimelinePage(threadId, {
          view: "messages",
          limit: remaining,
          beforePosition,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (!page || page.items.length === 0) {
        hasEarlierAfterWindow = false;
        break;
      }
      rawRows.push(...page.items);
      hasEarlierAfterWindow = page.hasEarlier;
      if (!page.hasEarlier) break;
      const oldestPos = page.items[0]!.position;
      if (
        typeof oldestPos !== "number" ||
        !Number.isFinite(oldestPos) ||
        oldestPos >= beforePosition
      ) {
        break;
      }
      beforePosition = oldestPos;
    }
    if (rawRows.length === 0) return [];

    // Fetch up to 1 extra older provenance page when an assistant reply at the top of the window
    // lacks its originating user prompt inside the window, so boundary runs can ALWAYS be positively
    // proven or excluded (regardless of filterSensitive)!
    if (hasEarlierAfterWindow && Number.isFinite(beforePosition)) {
      const observedUserRuns = new Set<string>();
      let needsBoundaryRun = false;
      for (const row of rawRows) {
        if (row.item.type === "user_message" && row.item.runId) {
          observedUserRuns.add(row.item.runId);
        }
      }
      for (const row of rawRows) {
        if (
          row.item.type === "assistant_message" &&
          row.item.runId &&
          !observedUserRuns.has(row.item.runId)
        ) {
          needsBoundaryRun = true;
          break;
        }
      }
      if (needsBoundaryRun) {
        const boundaryPage = yield* threads
          .getTimelinePage(threadId, {
            view: "messages",
            limit: TIMELINE_PAGE_SIZE,
            beforePosition,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (boundaryPage && boundaryPage.items.length > 0) {
          // Include only user_message provenance rows from the boundary page to avoid expanding the
          // returned snippet count while positively proving or blocking boundary assistant replies!
          for (const extraRow of boundaryPage.items) {
            if (extraRow.item.type === "user_message") {
              rawRows.push(extraRow);
            }
          }
        }
      }
    }

    // Sort chronologically so user-turn provenance/sensitivity/pause/exclusion gates propagate cleanly.
    rawRows.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    const pausedRanges = options.pausedRanges;
    const exclusions = options.exclusions;
    const blockedRuns = new Set<string>();
    const eligibleUserRuns = new Set<string>();
    // Preserve full run provenance (handles + text variants of EVERY user turn in a run,
    // including boundary-page rows that may later be sliced off by `maxMessages`) so concurrent
    // Forget during timeline I/O ALWAYS blocks surviving assistant replies!
    const runProvenance = new Map<
      string,
      { readonly handles: Set<string>; readonly texts: Set<string> }
    >();
    const recordRunProvenance = (runId: string | null, messageId: string, text: string) => {
      if (!runId) return;
      let prov = runProvenance.get(runId);
      if (!prov) {
        prov = { handles: new Set<string>(), texts: new Set<string>() };
        runProvenance.set(runId, prov);
      }
      prov.handles.add(`message:${threadId}:${messageId}`);
      prov.handles.add(`chat:${threadId}:${messageId}`);
      const trimmed = text.trim();
      if (trimmed) prov.texts.add(trimmed);
    };
    const eligibleRows: Array<{
      readonly runId: string | null;
      readonly messageId: string;
      readonly role: "user" | "assistant";
      readonly rawText: string;
      readonly observedAt: string;
    }> = [];

    for (const row of rawRows) {
      const item = row.item;
      if (
        row.visibility !== "local" ||
        row.sourceThreadId !== threadId ||
        item.threadId !== threadId ||
        (item.type !== "user_message" && item.type !== "assistant_message")
      ) {
        continue;
      }
      const observedAt = DateTime.formatIso(item.updatedAt);
      const observedMs = Date.parse(observedAt);
      const runId = item.runId ?? null;
      recordRunProvenance(runId, item.messageId, item.text);
      const inPausedRange =
        pausedRanges &&
        pausedRanges.length > 0 &&
        isTimestampInPausedRange(observedMs, pausedRanges);
      const msgHandle = `message:${threadId}:${item.messageId}`;
      const isExcludedMessage =
        exclusions !== undefined &&
        (exclusions.sourceHandleHashes.has(fingerprintSourceHandle(msgHandle)) ||
          matchesExcludedContentHash(
            item.text,
            exclusions.contentHashes,
            exclusions.legacyContentHashes,
          ) ||
          filterExcludedMemoryLines(item.text, exclusions).removedCount > 0);

      if (item.type === "user_message") {
        const syntheticOrDisallowed =
          item.createdBy !== "user" ||
          Boolean(item.senderThreadId) ||
          Boolean(item.linkedSender) ||
          Boolean(item.scheduledTaskId) ||
          Boolean(item.workflowScript) ||
          Boolean(item.idleCompaction) ||
          item.status === "cancelled" ||
          item.creationSource === "server" ||
          item.creationSource === "mcp" ||
          item.creationSource === "provider";
        if (syntheticOrDisallowed || inPausedRange || isExcludedMessage) {
          if (runId) blockedRuns.add(runId);
          continue;
        }
        if (options.filterSensitive && !suitableForDigest(item.text)) {
          if (runId) blockedRuns.add(runId);
          continue;
        }
        const trimmed = item.text.trim();
        if (!trimmed) {
          if (runId) blockedRuns.add(runId);
          continue;
        }
        if (runId) eligibleUserRuns.add(runId);
        eligibleRows.push({
          runId,
          messageId: item.messageId,
          role: "user",
          rawText: trimmed,
          observedAt,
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
      if (inPausedRange || isExcludedMessage) {
        if (runId) blockedRuns.add(runId);
        continue;
      }
      if (runId && blockedRuns.has(runId)) {
        continue;
      }
      // Positive confirmation: EVERY assistant reply with a runId MUST belong to a positively
      // observed, eligible originating user turn (fail closed on truncated/unproven boundary runs
      // so forgotten prompts just outside the 1,000-row window NEVER leak their assistant echo!).
      if (runId ? !eligibleUserRuns.has(runId) : options.filterSensitive) {
        continue;
      }
      if (options.filterSensitive && !suitableForDigest(item.text)) {
        continue;
      }
      const trimmed = item.text.trim();
      if (!trimmed) continue;
      eligibleRows.push({
        runId,
        messageId: item.messageId,
        role: "assistant",
        rawText: trimmed,
        observedAt,
      });
    }

    const snippets: ScopedChatHistorySnippet[] = [];
    for (const row of eligibleRows) {
      if (row.runId && blockedRuns.has(row.runId)) continue;
      if (
        row.role === "assistant" &&
        (row.runId ? !eligibleUserRuns.has(row.runId) : options.filterSensitive)
      ) {
        continue;
      }
      const text = options.filterSensitive
        ? redactMemorySecrets(row.rawText).text.trim()
        : row.rawText;
      if (!text) continue;
      const prov = row.runId ? runProvenance.get(row.runId) : undefined;
      const pairedHandles = prov ? Array.from(prov.handles) : undefined;
      const pairedTextVariants = prov ? Array.from(prov.texts) : undefined;
      snippets.push({
        threadId,
        messageId: row.messageId,
        role: row.role,
        text,
        observedAt: row.observedAt,
        ...(row.runId ? { runId: row.runId } : {}),
        ...(pairedHandles && pairedHandles.length > 0 ? { pairedHandles } : {}),
        ...(pairedTextVariants && pairedTextVariants.length > 0 ? { pairedTextVariants } : {}),
      });
    }
    return snippets.slice(-options.maxMessages);
  });

  const subscribe = (threadId: ThreadId): Stream.Stream<PavraMemorySnapshot, Failure> =>
    wake.pipe(
      Stream.mapEffect(() => lock(buildSnapshot(threadId))),
      Stream.changesWith(sameSnapshot),
    );

  const recentChatExchanges = Effect.fnUntraced(function* (chatThreadId: ThreadId) {
    const page = yield* threads
      .getTimelinePage(chatThreadId, {
        view: "messages",
        limit: 200,
        beforePosition: Number.POSITIVE_INFINITY,
      })
      .pipe(Effect.mapError(() => failed("Could not read conversation history for Dreaming.")));
    return completedExchanges(chatThreadId, page.items);
  });

  const prepareDreamingJob = Effect.fn("PavraMemory.prepareDreaming")(function* (options: {
    readonly threadId: ThreadId;
    readonly manual: boolean;
  }) {
    const { binding } = yield* requireMainConversation(options.threadId);
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = DateTime.formatIso(now);
    const nowDate = nowIso.slice(0, 10);

    return yield* lock(
      Effect.gen(function* () {
        if (activeDreamJobs.has(binding.id)) {
          return { kind: "already_running" as const, binding };
        }
        yield* files(() => store.recoverPendingOnly(binding));
        const manifest = yield* files(() => store.readManifestOrDefault(binding.id));
        if (manifest.memoryPaused) {
          return { kind: "paused" as const, binding };
        }
        if (!options.manual) {
          const shell = yield* threads
            .getThreadShell(binding.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (!shell || shell.archivedAt !== null || shell.deletedAt !== null) {
            return { kind: "no_signal" as const, binding };
          }
          const lastActivityMs = Math.max(
            shell.latestRunCompletedAt ? DateTime.toEpochMillis(shell.latestRunCompletedAt) : 0,
            shell.latestUserMessageAt ? DateTime.toEpochMillis(shell.latestUserMessageAt) : 0,
          );
          if (
            !canRunAutomaticDreaming({
              manifest,
              nowMs,
              nowDate,
              chatIdleMs: lastActivityMs > 0 ? Math.max(0, nowMs - lastActivityMs) : 0,
              chatActive: shell.activeRunId !== null,
            })
          ) {
            return { kind: "no_signal" as const, binding };
          }
        }

        const exchanges = yield* recentChatExchanges(binding.threadId);
        const snapshot = yield* files(() =>
          buildDreamingSnapshot({
            stateDir,
            binding,
            mainThreadId: binding.threadId,
            exchanges,
            nowIso,
          }),
        );
        if (!snapshot) {
          return { kind: "no_signal" as const, binding };
        }
        const stop = yield* Deferred.make<void>();
        activeDreamJobs.set(binding.id, {
          jobId: snapshot.jobId,
          sourceThreadId: binding.threadId,
          stop,
        });
        yield* notify;
        return { kind: "run" as const, binding, snapshot, stop, startedAt: nowIso };
      }),
    );
  });

  const prepareSideChatDreamingJob = Effect.fn("PavraMemory.prepareSideChatDreaming")(function* (
    binding: Binding,
  ) {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = DateTime.formatIso(now);
    const nowDate = nowIso.slice(0, 10);

    return yield* lock(
      Effect.gen(function* () {
        if (activeDreamJobs.has(binding.id)) {
          return { kind: "already_running" as const, binding };
        }
        yield* files(() => store.recoverPendingOnly(binding));
        const manifest = yield* files(() => store.readManifestOrDefault(binding.id));
        if (manifest.memoryPaused) {
          return { kind: "paused" as const, binding };
        }
        const [workspace, pinState, sideCapture] = yield* files(() =>
          Promise.all([
            assistantWorkspaceStore(stateDir).read(binding),
            chatPinStore(stateDir).read(binding.id),
            store.readSideCapture(binding.id),
          ]),
        );
        const deletedSet = new Set(pinState.deletedThreadIds);
        const activeSides = workspace.chats.filter(
          (chat) => !chat.archived && !deletedSet.has(chat.threadId),
        );
        if (activeSides.length === 0) {
          return { kind: "no_signal" as const, binding };
        }
        const watermarkByThread = new Map(
          sideCapture.chats.map((entry) => [entry.threadId, entry] as const),
        );
        // Visit oldest-dreamed side chats first so no active side chat starves under daily budget.
        const sortedSides = [...activeSides].sort((a, b) => {
          const aAt = watermarkByThread.get(a.threadId)?.lastDreamedAt;
          const bAt = watermarkByThread.get(b.threadId)?.lastDreamedAt;
          const aMs = aAt ? Date.parse(aAt) : -1;
          const bMs = bAt ? Date.parse(bAt) : -1;
          return aMs - bMs || a.threadId.localeCompare(b.threadId);
        });

        for (const chat of sortedSides) {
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
          const shell = yield* threads
            .getThreadShell(chat.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (!shell || shell.archivedAt !== null || shell.deletedAt !== null) {
            continue;
          }
          const lastActivityMs = Math.max(
            shell.latestRunCompletedAt ? DateTime.toEpochMillis(shell.latestRunCompletedAt) : 0,
            shell.latestUserMessageAt ? DateTime.toEpochMillis(shell.latestUserMessageAt) : 0,
          );
          if (
            !canRunAutomaticDreaming({
              manifest,
              nowMs,
              nowDate,
              chatIdleMs: lastActivityMs > 0 ? Math.max(0, nowMs - lastActivityMs) : 0,
              chatActive: shell.activeRunId !== null,
            })
          ) {
            continue;
          }
          const exchanges = yield* recentChatExchanges(chat.threadId).pipe(
            Effect.orElseSucceed(() => []),
          );
          if (exchanges.length === 0) continue;
          const snapshot = yield* files(() =>
            buildSideChatDreamingSnapshot({
              stateDir,
              binding,
              sideThreadId: chat.threadId,
              exchanges,
              nowIso,
            }),
          ).pipe(Effect.orElseSucceed(() => null));
          if (!snapshot) continue;
          const stop = yield* Deferred.make<void>();
          activeDreamJobs.set(binding.id, {
            jobId: snapshot.jobId,
            sourceThreadId: chat.threadId,
            stop,
          });
          yield* notify;
          return { kind: "run" as const, binding, snapshot, stop, startedAt: nowIso };
        }
        return { kind: "no_signal" as const, binding };
      }),
    );
  });

  /**
   * Executes Stages 2–4 with an unconditional Effect.ensuring finalizer keyed on jobId so
   * success, failure, OR fiber interruption can NEVER leave activeDreamJobs stuck.
   */
  const executeDreamingJob = (job: {
    readonly binding: Binding;
    readonly snapshot: DreamingSnapshot;
    readonly stop: Deferred.Deferred<void>;
    readonly startedAt: string;
    readonly manual?: boolean;
  }) => {
    const { binding, snapshot, stop, startedAt, manual } = job;
    const prompt = buildDreamingExtractionPrompt(snapshot);

    const body = Effect.gen(function* () {
      const extracted = yield* writer.write(binding.projectId, prompt, binding.threadId).pipe(
        Effect.map((entries) => ({ aborted: false as const, entries })),
        Effect.raceFirst(
          Deferred.await(stop).pipe(Effect.as({ aborted: true as const, entries: null })),
        ),
      );

      // Run multi-objective Reflective Dreaming (reflection + alignment synthesis +
      // relationships + playbooks) outside the service lock via PavraBackgroundRunner, raced
      // against immediate Pause/Forget cancellation and fenced on exclusionEpoch + !memoryPaused!
      let reflectiveOutputs: ReflectiveDreamOutputs | null = null;
      let preValidatedPlan: ReturnType<typeof consolidateDreamCandidates> | null = null;
      let reflectiveAborted = false;
      if (
        !extracted.aborted &&
        extracted.entries !== null &&
        validateDreamExtractionEntries(snapshot, extracted.entries)
      ) {
        const midNowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
        const candidates = parseDreamCandidates(snapshot, extracted.entries);
        preValidatedPlan = consolidateDreamCandidates(snapshot, candidates, midNowIso);
        const runner = Option.isSome(backgroundRunnerOpt) ? backgroundRunnerOpt.value : null;
        if (runner && activeDreamJobs.get(binding.id)?.jobId === snapshot.jobId) {
          const preReflectPaused = yield* files(() => readMemoryPaused(stateDir, binding.id)).pipe(
            Effect.orElseSucceed(() => true),
          );
          const preReflectEpoch = yield* files(() => readExclusionEpoch(stateDir, binding.id)).pipe(
            Effect.orElseSucceed(() => -1),
          );
          let preReflectSideOk = true;
          if (snapshot.sourceKind === "side_chat_idle" && snapshot.sourceThreadId !== undefined) {
            const sideTid = snapshot.sourceThreadId;
            const [owned, shell, workspaceLive, pinLive, liveSideEpoch] = yield* Effect.all([
              assistant.resolvePersonalConversation(sideTid).pipe(Effect.orElseSucceed(() => null)),
              threads.getThreadShell(sideTid).pipe(Effect.orElseSucceed(() => null)),
              files(() => assistantWorkspaceStore(stateDir).read(binding)).pipe(
                Effect.orElseSucceed(() => null),
              ),
              files(() => chatPinStore(stateDir).read(binding.id)).pipe(
                Effect.orElseSucceed(() => null),
              ),
              files(() => store.readSideExclusionIndicator(binding.id, sideTid)).pipe(
                Effect.orElseSucceed(() => -1),
              ),
            ]);
            const wsChat = workspaceLive?.chats.find((c) => c.threadId === sideTid);
            const sideLive =
              owned !== null &&
              owned.binding.id === binding.id &&
              owned.binding.threadId === binding.threadId &&
              !owned.archived &&
              shell !== null &&
              shell.deletedAt === null &&
              shell.archivedAt === null &&
              wsChat !== undefined &&
              !wsChat.archived &&
              pinLive !== null &&
              !pinLive.deletedThreadIds.includes(sideTid);
            const sideEpochUnchanged =
              snapshot.sideExclusionEpoch !== undefined &&
              liveSideEpoch === snapshot.sideExclusionEpoch;
            preReflectSideOk = sideLive && sideEpochUnchanged;
          }
          const stopAlreadySignaled = yield* Deferred.isDone(stop);
          if (
            !preReflectSideOk ||
            stopAlreadySignaled ||
            activeDreamJobs.get(binding.id)?.jobId !== snapshot.jobId
          ) {
            reflectiveAborted = true;
          } else if (!preReflectPaused && preReflectEpoch === snapshot.exclusionEpoch) {
            const durableClaimsForSynth = preValidatedPlan.updatedClaims.filter(
              (c) =>
                c.status === "active" &&
                (c.kind === "preference" || c.kind === "boundary" || c.kind === "correction"),
            );
            const reflRes = yield* runReflectiveDreamingWithRunner({
              runner,
              bindingId: binding.id,
              projectId: binding.projectId,
              mainThreadId: binding.threadId,
              snapshot,
              durableClaims: durableClaimsForSynth,
              nowIso: midNowIso,
              ...(manual !== undefined ? { manual } : {}),
            }).pipe(
              Effect.map((outputs) => ({ aborted: false as const, outputs })),
              Effect.raceFirst(
                Deferred.await(stop).pipe(Effect.as({ aborted: true as const, outputs: null })),
              ),
            );
            reflectiveAborted = reflRes.aborted;
            reflectiveOutputs = reflRes.outputs;
          }
        }
      }

      const committedResult = yield* lock(
        Effect.gen(function* () {
          const active = activeDreamJobs.get(binding.id);
          const fencedOut = !active || active.jobId !== snapshot.jobId;
          if (active?.jobId === snapshot.jobId) {
            activeDreamJobs.delete(binding.id);
          }
          const finishedNow = yield* DateTime.now;
          const finishedIso = DateTime.formatIso(finishedNow);
          const finishedDate = finishedIso.slice(0, 10);

          if (fencedOut || extracted.aborted || reflectiveAborted) {
            yield* notify;
            return null;
          }
          if (extracted.entries === null) {
            // Model unavailable -> preserve cursor watermark without mutating external MEMORY.md.
            yield* files(() => store.recoverPendingOnly(binding));
            const manifest = yield* files(() => store.readManifestOrDefault(binding.id));
            if (!manifest.memoryPaused) {
              yield* files(() =>
                store.writeManifest({
                  ...manifest,
                  dreaming: {
                    ...manifest.dreaming,
                    lastRunAt: finishedIso,
                    lastRunSummary: {
                      jobId: snapshot.jobId,
                      startedAt,
                      finishedAt: finishedIso,
                      outcome: "model_unavailable",
                      processedSignals: 0,
                      claimsAdded: 0,
                      claimsSuperseded: 0,
                      conflictsQueued: 0,
                      summary:
                        "Assistant model unavailable; preserved progress without switching accounts.",
                    },
                  },
                }),
              );
            }
            yield* notify;
            return null;
          }

          if (!validateDreamExtractionEntries(snapshot, extracted.entries)) {
            // Malformed or incomplete model output -> preserve watermark without mutating MEMORY.md.
            yield* files(() => store.recoverPendingOnly(binding));
            const manifest = yield* files(() => store.readManifestOrDefault(binding.id));
            if (!manifest.memoryPaused) {
              yield* files(() =>
                store.writeManifest({
                  ...manifest,
                  dreaming: {
                    ...manifest.dreaming,
                    lastRunAt: finishedIso,
                    lastRunSummary: {
                      jobId: snapshot.jobId,
                      startedAt,
                      finishedAt: finishedIso,
                      outcome: "failed",
                      processedSignals: 0,
                      claimsAdded: 0,
                      claimsSuperseded: 0,
                      conflictsQueued: 0,
                      summary:
                        "Extraction returned incomplete output; preserved progress for retry.",
                    },
                  },
                }),
              );
            }
            yield* notify;
            return null;
          }

          const candidates = parseDreamCandidates(snapshot, extracted.entries);
          const plan =
            preValidatedPlan ?? consolidateDreamCandidates(snapshot, candidates, finishedIso);
          const services = yield* Effect.context<never>();
          const runWithServices = Effect.runPromiseWith(services);
          const verifySideChatLive =
            snapshot.sourceKind === "side_chat_idle" && snapshot.sourceThreadId !== undefined
              ? () =>
                  runWithServices(
                    Effect.gen(function* () {
                      const sideTid = snapshot.sourceThreadId!;
                      const owned = yield* assistant
                        .resolvePersonalConversation(sideTid)
                        .pipe(Effect.orElseSucceed(() => null));
                      if (
                        !owned ||
                        owned.binding.id !== binding.id ||
                        owned.binding.threadId !== binding.threadId ||
                        owned.archived
                      ) {
                        return false;
                      }
                      const shell = yield* threads
                        .getThreadShell(sideTid)
                        .pipe(Effect.orElseSucceed(() => null));
                      return (
                        shell !== null && shell.deletedAt === null && shell.archivedAt === null
                      );
                    }),
                  )
              : undefined;
          const committed = yield* files(() =>
            commitDreamingPlan({
              stateDir,
              binding,
              snapshot,
              plan,
              ...(reflectiveOutputs ? { reflectiveOutputs } : {}),
              startedAt,
              nowIso: finishedIso,
              nowDate: finishedDate,
              ...(verifySideChatLive ? { verifySideChatLive } : {}),
            }),
          );
          yield* notify;
          return committed;
        }),
      );
      if (committedResult && committedResult.summary.outcome === "committed") {
        yield* scheduleBackgroundReindex(binding);
      }
    });

    return body.pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const active = activeDreamJobs.get(binding.id);
          if (active?.jobId === snapshot.jobId) {
            activeDreamJobs.delete(binding.id);
            yield* Deferred.succeed(active.stop, undefined).pipe(Effect.ignore);
            yield* notify;
          }
        }),
      ),
    );
  };

  const runDreamingForBinding = Effect.fn("PavraMemory.runDreaming")(function* (options: {
    readonly threadId: ThreadId;
    readonly manual: boolean;
  }) {
    const setup = yield* prepareDreamingJob(options);
    if (setup.kind !== "run") return setup.kind;
    if (options.manual) {
      // Launch manual Dreaming in a service-owned background fiber so the RPC returns immediately
      // and the user can immediately click Pause to abort an active run from the same device.
      yield* Effect.forkIn(
        executeDreamingJob({ ...setup, manual: true }).pipe(Effect.ignore),
        serviceScope,
      );
      return "started" as const;
    }
    yield* executeDreamingJob({ ...setup, manual: false });
    return "started" as const;
  });

  const runIdleSideChatDreamingForBinding = Effect.fn("PavraMemory.runIdleSideChatDreaming")(
    function* (binding: Binding) {
      const setup = yield* prepareSideChatDreamingJob(binding);
      if (setup.kind !== "run") return setup.kind;
      yield* executeDreamingJob(setup);
      return "started" as const;
    },
  );

  const command = Effect.fn("PavraMemory.command")(function* (rawInput: PavraMemoryCommandInput) {
    const input = yield* decodeCommand(rawInput).pipe(
      Effect.mapError(() => failed("Invalid memory command.")),
    );
    if (input.action === "runDreaming") {
      yield* requireMainConversation(input.threadId);
      const status = yield* runDreamingForBinding({ threadId: input.threadId, manual: true });
      const snapshot = yield* lock(buildSnapshot(input.threadId));
      return { kind: "dreaming" as const, status, snapshot };
    }
    if (input.action === "reindexMemory") {
      const { binding } = yield* requireMainConversation(input.threadId);
      const manifest = yield* files(() => store.readManifestRaw(binding.id));
      if (manifest?.memoryPaused) {
        return yield* failed(
          "Memory is paused. Resume memory before rebuilding the semantic index.",
        );
      }
      const now = yield* DateTime.now;
      const [exclusionsStore, workspace, pinState] = yield* files(() =>
        Promise.all([
          store.readExclusions(binding.id),
          assistantWorkspaceStore(stateDir).read(binding),
          chatPinStore(stateDir).read(binding.id),
        ]),
      );
      const deletedSet = new Set(pinState.deletedThreadIds);
      const authorizedSideThreadIds: ThreadId[] = [];
      for (const chat of workspace.chats) {
        if (chat.archived || deletedSet.has(chat.threadId)) continue;
        const owned = yield* assistant
          .resolvePersonalConversation(chat.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (owned && owned.binding.id === binding.id && !owned.archived) {
          authorizedSideThreadIds.push(chat.threadId);
        }
      }
      const chatHistory: ScopedChatHistorySnippet[] = [
        ...(yield* loadEligibleChatHistory(binding.threadId, {
          maxMessages: MAX_RETRIEVAL_MESSAGES,
          pausedRanges: manifest?.pausedRanges,
          filterSensitive: true,
          exclusions: buildExclusionLookup(exclusionsStore, binding.threadId),
        })),
      ];
      for (const sideTid of authorizedSideThreadIds) {
        const sideHistory = yield* loadEligibleChatHistory(sideTid, {
          maxMessages: 40,
          pausedRanges: manifest?.pausedRanges,
          filterSensitive: true,
          exclusions: buildExclusionLookup(exclusionsStore, sideTid),
        });
        chatHistory.push(...sideHistory);
      }
      const services = yield* Effect.context<never>();
      const runWithServices = Effect.runPromiseWith(services);
      const isBindingLive = () =>
        runWithServices(
          assistant.resolve("personal").pipe(
            Effect.map((b) => b.id === binding.id),
            Effect.orElseSucceed(() => false),
          ),
        );
      const isSideThreadLive = (sideTid: ThreadId) =>
        runWithServices(
          assistant.resolvePersonalConversation(sideTid).pipe(
            Effect.map((c) => c.binding.id === binding.id && !c.archived),
            Effect.orElseSucceed(() => false),
          ),
        );
      const stats = yield* Effect.tryPromise({
        try: () =>
          reindexScopedMemory({
            stateDir,
            binding,
            threadId: binding.threadId,
            getNowMs: () => runWithServices(DateTime.now.pipe(Effect.map(DateTime.toEpochMillis))),
            nowIso: DateTime.formatIso(now),
            chatHistory,
            ...(authorizedSideThreadIds.length > 0 ? { authorizedSideThreadIds } : {}),
            isBindingLive,
            isSideThreadLive,
          }),
        catch: () => failed("Could not reindex assistant memory."),
      });
      yield* notify;
      const snapshot = yield* lock(buildSnapshot(input.threadId));
      return { kind: "reindex" as const, stats, snapshot };
    }
    if (input.action === "testRetrievalAdapter") {
      const { binding } = yield* requireMainConversation(input.threadId);
      const { config: stored } = yield* files(() => store.readRetrievalConfigSafe(binding.id));
      const result = yield* Effect.tryPromise({
        try: () =>
          testRetrievalEndpoints({
            target: input.target,
            stored,
            ...(input.overrideConfig ? { override: input.overrideConfig } : {}),
          }),
        catch: () => failed("Could not test retrieval endpoint."),
      });
      // If testing the currently saved config, merge tested endpoint results into retrieval health
      // fenced by configRevision + configEpoch + configFingerprint so a concurrent config repair
      // NEVER accepts a stale probe's degradation!
      if (!input.overrideConfig) {
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const configRevision = stored.configRevision ?? 0;
        const configEpoch = stored.configEpoch;
        const configFingerprint = retrievalConfigFingerprint(stored);
        const prevHealth = yield* files(() => store.readRetrievalHealth(binding.id)).pipe(
          Effect.orElseSucceed(() => null),
        );
        const prevMatches =
          prevHealth !== null &&
          prevHealth.configRevision === configRevision &&
          (configEpoch === undefined || prevHealth.configEpoch === configEpoch) &&
          (prevHealth.configFingerprint === undefined ||
            prevHealth.configFingerprint === configFingerprint);
        const prevEmb = prevMatches ? prevHealth.embeddingStatus : "idle";
        const prevRerank = prevMatches ? prevHealth.rerankStatus : "idle";
        const nextEmb: "idle" | "ok" | "degraded" = result.embedding
          ? result.embedding.ok
            ? "ok"
            : "degraded"
          : stored.embedding.enabled
            ? prevEmb
            : "idle";
        const nextRerank: "idle" | "ok" | "degraded" = result.rerank
          ? result.rerank.ok
            ? "ok"
            : "degraded"
          : stored.rerank.enabled
            ? prevRerank
            : "idle";
        const stillDegraded =
          (stored.embedding.enabled && nextEmb === "degraded") ||
          (stored.rerank.enabled && nextRerank === "degraded");
        const failedProbe =
          result.embedding && !result.embedding.ok
            ? result.embedding
            : result.rerank && !result.rerank.ok
              ? result.rerank
              : undefined;
        const nextErrorCode =
          failedProbe?.errorCode ?? (stillDegraded ? prevHealth?.lastErrorCode : undefined);
        const nextError =
          failedProbe?.message ?? (stillDegraded ? prevHealth?.lastError : undefined);
        yield* files(() =>
          store.writeRetrievalHealth({
            version: 1,
            bindingId: binding.id,
            configRevision,
            ...(configEpoch ? { configEpoch } : {}),
            configFingerprint,
            degradedToLexical: stillDegraded,
            embeddingStatus: nextEmb,
            rerankStatus: nextRerank,
            ...(stillDegraded && nextErrorCode ? { lastErrorCode: nextErrorCode } : {}),
            ...(stillDegraded && nextError ? { lastError: nextError } : {}),
            updatedAt: nowIso,
          }),
        ).pipe(Effect.ignore);
        yield* notify;
      }
      return { kind: "retrievalTest" as const, result };
    }
    if (input.action === "searchChats") {
      // Run multi-page timeline reads OUTSIDE the memory mutation lock so search never stalls
      // saves, pause, or forget, and re-verify live authorization + per-origin exclusions before returning!
      const { binding } = yield* resolvePersonal(input.threadId);
      const isSide = isSideConversation(binding, input.threadId);
      const normalizedQuery = input.query.trim().toLowerCase();
      const maxHits = Math.max(1, Math.min(50, input.limit ?? 20));
      const cursorMatch = input.cursor ? /^offset:(\d+)$/u.exec(input.cursor) : null;
      const offset = cursorMatch ? Number(cursorMatch[1]) : 0;
      const [workspace, pinState, initialExclusionsStore] = yield* files(() =>
        Promise.all([
          assistantWorkspaceStore(stateDir).read(binding),
          chatPinStore(stateDir).read(binding.id),
          store.readExclusions(binding.id),
        ]),
      );
      // Preserve exact legacy threadId casing across lookup, isolation, and tombstones so
      // legacy uppercase/lowercase UUID siblings NEVER read each other's messages!
      const deletedSet = new Set(pinState.deletedThreadIds);
      const candidateChats: Array<{
        readonly threadId: ThreadId;
        readonly title: string;
        readonly isMain: boolean;
        readonly archived: boolean;
      }> = [];
      if (isSide) {
        const ownChat = workspace.chats.find(
          (chat) => chat.threadId === input.threadId && !deletedSet.has(chat.threadId),
        );
        if (ownChat) {
          candidateChats.push({
            threadId: ownChat.threadId,
            title: ownChat.title,
            isMain: false,
            archived: ownChat.archived,
          });
        }
      } else {
        candidateChats.push({
          threadId: binding.threadId,
          title: workspace.displayName?.trim() || "Pavra",
          isMain: true,
          archived: false,
        });
        for (const chat of workspace.chats) {
          if (deletedSet.has(chat.threadId)) continue;
          if (!input.includeArchived && chat.archived) continue;
          const owned = yield* assistant
            .resolvePersonalConversation(chat.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (!owned || owned.binding.id !== binding.id) continue;
          if (!input.includeArchived && owned.archived) continue;
          candidateChats.push({
            threadId: chat.threadId,
            title: chat.title,
            isMain: false,
            archived: owned.archived,
          });
        }
      }

      const scanned: Array<{
        readonly chat: (typeof candidateChats)[number];
        readonly snippet: ScopedChatHistorySnippet;
      }> = [];
      for (const chat of candidateChats) {
        const snippets = yield* loadEligibleChatHistory(chat.threadId, {
          maxMessages: MAX_SEARCH_MESSAGES_PER_CHAT,
          filterSensitive: false,
          exclusions: buildExclusionLookup(initialExclusionsStore, chat.threadId),
        });
        for (const snippet of snippets) {
          scanned.push({ chat, snippet });
        }
      }

      // Final live check after unlocked I/O: verify live shell/project ownership FIRST, then read
      // live binding, workspace chats, deletion tombstones, AND per-origin Forget exclusions
      // together AFTER all async ownership callbacks resolve so a delete/archive/Forget on chat A
      // during chat B's check is ALWAYS observed before any hits are emitted!
      const { binding: liveBinding } = yield* resolvePersonal(input.threadId);
      const liveSideVerified = new Map<
        string,
        { readonly ok: boolean; readonly archived: boolean }
      >();
      for (const chat of candidateChats) {
        if (chat.isMain) continue;
        const tid = chat.threadId;
        const owned = yield* assistant
          .resolvePersonalConversation(chat.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (!owned || owned.binding.id !== liveBinding.id) {
          liveSideVerified.set(tid, { ok: false, archived: true });
        } else {
          liveSideVerified.set(tid, { ok: true, archived: owned.archived });
        }
      }
      const [liveBindingDisk, liveWorkspace, livePinState, liveExclusionsStore] = yield* files(() =>
        Promise.all([
          assistantHome(stateDir, "personal").readBinding(),
          assistantWorkspaceStore(stateDir).read(liveBinding),
          chatPinStore(stateDir).read(liveBinding.id),
          store.readExclusions(liveBinding.id),
        ]),
      );
      if (
        !liveBindingDisk ||
        liveBindingDisk.id !== liveBinding.id ||
        (liveBinding.launched && !liveBindingDisk.launched)
      ) {
        return {
          kind: "chatSearch" as const,
          query: input.query.trim(),
          hits: [],
          total: 0,
          hasMore: false,
          nextCursor: null,
        };
      }
      const liveDeletedSet = new Set(livePinState.deletedThreadIds);
      const liveChatMap = new Map(liveWorkspace.chats.map((c) => [c.threadId, c] as const));

      const lookupByOrigin = new Map<string, ReturnType<typeof buildExclusionLookup>>();
      const getOriginLookup = (tid: ThreadId) => {
        let lookup = lookupByOrigin.get(tid);
        if (!lookup) {
          lookup = buildExclusionLookup(liveExclusionsStore, tid);
          lookupByOrigin.set(tid, lookup);
        }
        return lookup;
      };

      const isSnippetOrPairedExcluded = (
        snippet: ScopedChatHistorySnippet,
        originLookup: ReturnType<typeof buildExclusionLookup>,
      ): boolean => {
        const msgHandle = `message:${snippet.threadId}:${snippet.messageId}`;
        if (
          originLookup.sourceHandleHashes.has(fingerprintSourceHandle(msgHandle)) ||
          matchesExcludedContentHash(
            snippet.text,
            originLookup.contentHashes,
            originLookup.legacyContentHashes,
          ) ||
          filterExcludedMemoryLines(snippet.text, originLookup).removedCount > 0
        ) {
          return true;
        }
        for (const handle of snippet.pairedHandles ?? []) {
          if (originLookup.sourceHandleHashes.has(fingerprintSourceHandle(handle))) {
            return true;
          }
        }
        for (const textVariant of snippet.pairedTextVariants ?? []) {
          if (
            matchesExcludedContentHash(
              textVariant,
              originLookup.contentHashes,
              originLookup.legacyContentHashes,
            ) ||
            filterExcludedMemoryLines(textVariant, originLookup).removedCount > 0
          ) {
            return true;
          }
        }
        return false;
      };

      // Propagate exclusions across both halves of any run before emitting hits.
      const blockedRunsByThread = new Map<string, Set<string>>();
      for (const { chat, snippet } of scanned) {
        const originLookup = getOriginLookup(chat.threadId);
        if (isSnippetOrPairedExcluded(snippet, originLookup) && snippet.runId) {
          let set = blockedRunsByThread.get(chat.threadId);
          if (!set) {
            set = new Set<string>();
            blockedRunsByThread.set(chat.threadId, set);
          }
          set.add(snippet.runId);
        }
      }

      const allHits: PavraChatSearchHit[] = [];
      for (const { chat, snippet } of scanned) {
        const tid = chat.threadId;
        if (liveDeletedSet.has(tid)) continue;
        let effectiveArchived = false;
        if (chat.isMain) {
          if (liveBinding.threadId !== tid) continue;
        } else {
          const verified = liveSideVerified.get(tid);
          const liveChat = liveChatMap.get(tid);
          if (!verified?.ok || !liveChat) continue;
          effectiveArchived = verified.archived || liveChat.archived;
          if (!input.includeArchived && effectiveArchived) continue;
        }
        if (snippet.runId && blockedRunsByThread.get(tid)?.has(snippet.runId)) {
          continue;
        }
        const originLookup = getOriginLookup(chat.threadId);
        if (isSnippetOrPairedExcluded(snippet, originLookup)) {
          continue;
        }
        const cleaned = filterExcludedMemoryLines(snippet.text, originLookup).content;
        const lower = cleaned.toLowerCase();
        const idx = lower.indexOf(normalizedQuery);
        if (idx < 0) continue;
        const start = Math.max(0, idx - 60);
        const end = Math.min(cleaned.length, idx + normalizedQuery.length + 120);
        const excerpt = `${start > 0 ? "…" : ""}${cleaned.slice(start, end).replace(/\s+/gu, " ").trim()}${end < cleaned.length ? "…" : ""}`;
        allHits.push({
          threadId: chat.threadId,
          threadTitle: (chat.isMain
            ? liveWorkspace.displayName?.trim() || "Pavra"
            : (liveChatMap.get(tid)?.title ?? chat.title)
          ).slice(0, 160),
          isMain: chat.isMain,
          archived: chat.isMain ? false : effectiveArchived,
          messageId: snippet.messageId,
          role: snippet.role,
          excerpt: excerpt.slice(0, 400),
          updatedAt: snippet.observedAt,
        });
      }
      allHits.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      const pageHits = allHits.slice(offset, offset + maxHits);
      const hasMore = offset + pageHits.length < allHits.length;
      return {
        kind: "chatSearch" as const,
        query: input.query.trim(),
        hits: pageHits,
        hasMore,
        nextCursor: hasMore ? `offset:${offset + pageHits.length}` : null,
      };
    }

    return yield* lock(
      Effect.gen(function* () {
        const isScopedAction =
          input.action === "planForget" ||
          input.action === "executeForget" ||
          input.action === "exportSpaceHtml";
        const { binding } = isScopedAction
          ? yield* resolvePersonal(input.threadId)
          : yield* requireMainConversation(input.threadId);
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const nowMs = DateTime.toEpochMillis(now);

        switch (input.action) {
          case "setPaused": {
            yield* files(() => store.recoverPendingOnly(binding));
            const manifest = yield* files(() => store.readManifestOrDefault(binding.id));
            if (input.paused) {
              cancelBackgroundReindex(binding.id);
              yield* cancelActiveDreamJob(binding.id);
              if (Option.isSome(backgroundRunnerOpt)) {
                yield* backgroundRunnerOpt.value.cancelBinding(binding.id).pipe(Effect.ignore);
              }
            }
            if (manifest.memoryPaused !== input.paused) {
              const transitioned = applyPauseTransition(manifest, input.paused, nowIso);
              yield* files(() => store.writeManifest(transitioned));
              yield* notify;
            }
            return { kind: "state" as const, snapshot: yield* buildSnapshot(input.threadId) };
          }
          case "saveMemory": {
            // Recover pending staged transactions WITHOUT destructively rewriting externally
            // edited MEMORY.md before optimistic revision validation!
            yield* files(() => store.recoverPendingOnly(binding));
            const [exclusionsStore, claimsStore, claimMetaEntries] = yield* files(() =>
              Promise.all([
                store.readExclusions(binding.id),
                store.readAllClaims(binding.id),
                store.readClaimMetaEntries(binding.id),
              ]),
            );
            const exclusions = buildExclusionLookup(exclusionsStore);
            const currentDetail = yield* files(() =>
              readStandingIdentityFile({
                stateDir,
                binding,
                fileName: "MEMORY.md",
                exclusions,
                claims: claimsStore.claims,
                claimMetaEntries,
                nowMs,
              }),
            );
            if (
              input.baseRevision !== currentDetail.revision ||
              currentDetail.truncated === true ||
              currentDetail.readOnly === true
            ) {
              return {
                kind: "save" as const,
                conflict: true,
                snapshot: yield* buildSnapshot(input.threadId),
              };
            }
            const outcome = yield* files(async () => {
              try {
                return await store.commitMemoryWrite({
                  binding,
                  baseRevision: input.baseRevision,
                  content: input.content,
                  actor: "user",
                  operator: "owner",
                  summary: input.summary?.trim() || "Manual MEMORY.md edit",
                  nowIso,
                  enforceExclusions: true,
                });
              } catch (cause) {
                const refreshed = await readStandingIdentityFile({
                  stateDir,
                  binding,
                  fileName: "MEMORY.md",
                  exclusions,
                  claims: claimsStore.claims,
                  claimMetaEntries,
                  nowMs,
                }).catch(() => null);
                if (
                  isAssistantFileError(cause) &&
                  !(await store.hasPendingTx(binding.id)) &&
                  refreshed &&
                  refreshed.revision !== input.baseRevision &&
                  (refreshed.truncated === true || refreshed.readOnly === true)
                ) {
                  return { conflict: true };
                }
                throw cause;
              }
            });
            if (!outcome.conflict) yield* notify;
            return {
              kind: "save" as const,
              conflict: outcome.conflict,
              snapshot: yield* buildSnapshot(input.threadId),
            };
          }
          case "readVersion": {
            const detail = yield* files(() => store.readVersion(binding.id, input.versionId));
            if (!detail) return yield* failed("That memory version is no longer available.");
            return { kind: "version" as const, version: detail };
          }
          case "rollback": {
            yield* files(() => store.recoverPendingOnly(binding));
            const [exclusionsStore, claimsStore, claimMetaEntries] = yield* files(() =>
              Promise.all([
                store.readExclusions(binding.id),
                store.readAllClaims(binding.id),
                store.readClaimMetaEntries(binding.id),
              ]),
            );
            const exclusions = buildExclusionLookup(exclusionsStore);
            const currentDetail = yield* files(() =>
              readStandingIdentityFile({
                stateDir,
                binding,
                fileName: "MEMORY.md",
                exclusions,
                claims: claimsStore.claims,
                claimMetaEntries,
                nowMs,
              }),
            );
            if (
              input.baseRevision !== currentDetail.revision ||
              currentDetail.truncated === true ||
              currentDetail.readOnly === true
            ) {
              return {
                kind: "rollback" as const,
                conflict: true,
                restoredVersionId: null,
                snapshot: yield* buildSnapshot(input.threadId),
              };
            }
            const outcome = yield* files(() =>
              store.rollbackMemoryVersion({
                binding,
                versionId: input.versionId,
                baseRevision: input.baseRevision,
                ...(input.expectedVersionRevision
                  ? { expectedVersionRevision: input.expectedVersionRevision }
                  : {}),
                operator: "owner",
                ...(input.summary ? { summary: input.summary } : {}),
                nowIso,
              }),
            );
            if (!outcome.conflict) yield* notify;
            return {
              kind: "rollback" as const,
              conflict: outcome.conflict,
              restoredVersionId: outcome.conflict ? null : outcome.versionId,
              snapshot: yield* buildSnapshot(input.threadId),
            };
          }
          case "resolveConflict": {
            yield* files(() => store.recoverPendingOnly(binding));
            const manifest = yield* files(() => store.readManifestOrDefault(binding.id));
            const target = manifest.pendingConflicts.find((c) => c.conflictId === input.conflictId);
            if (!target) return yield* failed("This conflict has already been resolved.");
            const remaining = manifest.pendingConflicts.filter(
              (c) => c.conflictId !== input.conflictId,
            );

            if (input.decision === "accept_candidate") {
              const exclusionsStore = yield* files(() => store.readExclusions(binding.id));
              const liveExclusions = buildExclusionLookup(exclusionsStore, binding.threadId);
              const conflictExcluded = buildConflictExclusionFilter(
                exclusionsStore,
                binding.threadId,
              );
              const claimExcluded = buildClaimExclusionFilter(exclusionsStore, binding.threadId);
              const originLookups = [
                liveExclusions,
                ...Array.from(
                  new Set(
                    target.evidenceHandles
                      .map((h) => h.threadId)
                      .filter((tid): tid is ThreadId => Boolean(tid && tid !== binding.threadId)),
                  ),
                ).map((tid) => buildExclusionLookup(exclusionsStore, tid)),
              ];
              if (conflictExcluded(target)) {
                return yield* failed(
                  "This proposed memory matches a forgotten item and cannot be accepted.",
                );
              }
              if (target.reason === "concurrent_edit") {
                if (target.candidateMemoryContent === undefined) {
                  return yield* failed(
                    "MEMORY.md changed while resolving this conflict. Keep current memory or dismiss this outdated proposal.",
                  );
                }
                if (
                  filterExcludedMemoryLines(target.candidateMemoryContent, liveExclusions)
                    .removedCount > 0
                ) {
                  return yield* failed(
                    "This proposed memory matches a forgotten item and cannot be accepted.",
                  );
                }
                const reviewedRevision = sha256Hex(target.currentText);
                const concurrentOutcome = yield* files(() =>
                  store.commitDreamingTransaction({
                    binding,
                    expectedBaseRevision: reviewedRevision,
                    requireBaseRevisionMatch: true,
                    resolvedConflictId: target.conflictId,
                    nowIso,
                    memoryUpdate: {
                      content: target.candidateMemoryContent!,
                      summary: "Accepted Dreaming proposal after conflict review",
                      nowIso,
                      actor: "user",
                      operator: "owner",
                    },
                    buildNextManifest: (m) => ({
                      ...m,
                      pendingConflicts: m.pendingConflicts.filter(
                        (c) => c.conflictId !== input.conflictId,
                      ),
                    }),
                  }),
                );
                if (concurrentOutcome.conflict) {
                  return yield* failed(
                    "MEMORY.md changed while resolving this conflict. Keep current memory or dismiss this outdated proposal.",
                  );
                }
              } else {
                // Validate disk MEMORY.md & exclusions first, strip any existing list marker
                // before building the canonical bullet, deduplicate, and commit atomically.
                const disk = yield* files(() => store.readDiskMemory(binding));
                const claimsStore = yield* files(() => store.readAllClaims(binding.id));
                const claimMetaEntries = yield* files(() => store.readClaimMetaEntries(binding.id));
                const existingClaim = target.existingClaimId
                  ? claimsStore.claims.find((c) => c.claimId === target.existingClaimId)
                  : undefined;
                const existingMeta = target.existingClaimId
                  ? claimMetaEntries.find((m) => m.claimId === target.existingClaimId)
                  : undefined;
                if (existingClaim && claimExcluded(existingClaim)) {
                  return yield* failed(
                    "This proposed memory matches a forgotten item and cannot be accepted.",
                  );
                }
                const cleanCandidateText = target.candidateText.replace(/\r?\n/gu, " ").trim();
                const bullet = formatCanonicalMemoryBullet(cleanCandidateText);
                if (
                  originLookups.some(
                    (lookup) => filterExcludedMemoryLines(bullet, lookup).removedCount > 0,
                  )
                ) {
                  return yield* failed(
                    "This proposed memory matches a forgotten item and cannot be accepted.",
                  );
                }
                const bulletKey = normalizeMemoryBulletKey(bullet);
                const contradictedKeys = new Set<string>();
                for (const candidateOld of [
                  existingClaim?.memoryLine,
                  existingClaim?.text,
                  existingMeta?.memoryLine,
                  target.currentText,
                ]) {
                  if (!candidateOld) continue;
                  const norm = normalizeMemoryBulletKey(candidateOld);
                  if (norm && norm !== bulletKey) contradictedKeys.add(norm);
                }
                const lines = disk.content ? disk.content.split(/\r\n?|\n/u) : [];
                const candidateAlreadyExists =
                  bulletKey.length > 0 &&
                  lines.some((line) => {
                    const k = normalizeMemoryBulletKey(line);
                    return k === bulletKey && !contradictedKeys.has(k);
                  });
                const nextLines: string[] = [];
                let inserted = candidateAlreadyExists;
                let keptCandidateOnce = false;
                for (const line of lines) {
                  const k = normalizeMemoryBulletKey(line);
                  if (k && contradictedKeys.has(k)) {
                    if (!inserted) {
                      nextLines.push(bullet);
                      inserted = true;
                      keptCandidateOnce = true;
                    }
                    continue;
                  }
                  if (k && bulletKey && k === bulletKey) {
                    if (!keptCandidateOnce) {
                      nextLines.push(line);
                      keptCandidateOnce = true;
                    }
                    continue;
                  }
                  nextLines.push(line);
                }
                if (!inserted) {
                  while (nextLines.length > 0 && nextLines[nextLines.length - 1] === "") {
                    nextLines.pop();
                  }
                  nextLines.push(bullet);
                }
                const joined = nextLines.join("\n");
                const nextMemoryContent = joined !== disk.content ? joined : null;
                if (nextMemoryContent !== null) {
                  const lineCount = nextMemoryContent.trimEnd().split(/\r\n?|\n/u).length;
                  if (
                    lineCount > PAVRA_MEMORY_LINES ||
                    nextMemoryContent.length > PAVRA_MEMORY_CHARS
                  ) {
                    return yield* failed(
                      `MEMORY.md is at the ${PAVRA_MEMORY_LINES}-line / ${PAVRA_MEMORY_CHARS}-character limit. Free space before accepting this update.`,
                    );
                  }
                }
                const idHash = sha256Hex("pavra-conflict-claim:" + target.conflictId);
                const acceptedClaimId = `${idHash.slice(0, 8)}-${idHash.slice(8, 12)}-4${idHash.slice(13, 16)}-8${idHash.slice(17, 20)}-${idHash.slice(20, 32)}`;
                const matchingActiveClaim =
                  bulletKey.length > 0
                    ? claimsStore.claims.find(
                        (c) =>
                          isClaimEffective(c, nowMs) &&
                          c.claimId !== target.existingClaimId &&
                          normalizeMemoryBulletKey(c.memoryLine ?? c.text) === bulletKey,
                      )
                    : undefined;
                const replacedExpiredClaimIds = new Set<string>();
                const currentTextKey = normalizeMemoryBulletKey(target.currentText);
                const matchKeys = new Set([bulletKey, currentTextKey].filter((k) => k.length > 0));
                const matchHashes = new Set([
                  ...fingerprintMemoryContentCandidates(bullet),
                  ...(target.currentText.trim()
                    ? fingerprintMemoryContentCandidates(target.currentText)
                    : []),
                ]);
                for (const c of claimsStore.claims) {
                  if (c.claimId === matchingActiveClaim?.claimId) continue;
                  const isExpiredClaim =
                    !isClaimEffective(c, nowMs) &&
                    (c.status === "expired" || c.validUntil !== undefined);
                  if (!isExpiredClaim) continue;
                  if (
                    c.claimId === target.existingClaimId ||
                    matchKeys.has(normalizeMemoryBulletKey(c.memoryLine ?? c.text)) ||
                    matchKeys.has(normalizeMemoryBulletKey(c.text))
                  ) {
                    replacedExpiredClaimIds.add(c.claimId);
                  }
                }
                for (const meta of claimMetaEntries) {
                  if (meta.claimId === matchingActiveClaim?.claimId) continue;
                  const metaExpiresAt = meta.validUntil ? Date.parse(meta.validUntil) : Number.NaN;
                  const isMetaExpired =
                    meta.expired === true ||
                    (Number.isFinite(metaExpiresAt) && metaExpiresAt <= nowMs);
                  if (!isMetaExpired) continue;
                  if (
                    meta.claimId === target.existingClaimId ||
                    (meta.textHash !== undefined && matchHashes.has(meta.textHash)) ||
                    (meta.bulletTextHash !== undefined && matchHashes.has(meta.bulletTextHash)) ||
                    (meta.memoryLine !== undefined &&
                      matchKeys.has(normalizeMemoryBulletKey(meta.memoryLine)))
                  ) {
                    replacedExpiredClaimIds.add(meta.claimId);
                  }
                }
                const updatedExistingClaims = claimsStore.claims
                  .filter((c) => matchingActiveClaim !== undefined || c.claimId !== acceptedClaimId)
                  .map((c) => {
                    if (
                      c.claimId === target.existingClaimId ||
                      replacedExpiredClaimIds.has(c.claimId)
                    ) {
                      const { validUntil: _dropExpiry, ...rest } = c;
                      return { ...rest, status: "superseded" as const, updatedAt: nowIso };
                    }
                    return c;
                  });
                const allNextClaims: PavraMemoryClaim[] = matchingActiveClaim
                  ? updatedExistingClaims
                  : [
                      {
                        claimId: acceptedClaimId,
                        kind: target.claimKind ?? "preference",
                        salience: "high",
                        confidence: 0.9,
                        speaker: "user",
                        text: cleanCandidateText.slice(0, 500),
                        memoryLine: bullet,
                        evidenceHandles:
                          target.evidenceHandles.length > 0
                            ? target.evidenceHandles
                            : [{ sourceKind: "memory", observedAt: target.observedAt }],
                        status: "active",
                        ...(target.existingClaimId
                          ? { supersedesClaimId: target.existingClaimId }
                          : {}),
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      },
                      ...updatedExistingClaims,
                    ];
                const boundedClaims = allNextClaims.slice(0, PAVRA_MEMORY_CLAIMS_TOTAL_MAX);
                const rolledOffClaims = allNextClaims.slice(
                  PAVRA_MEMORY_CLAIMS_TOTAL_MAX,
                  PAVRA_MEMORY_CLAIMS_TOTAL_MAX + 4,
                );
                const rolledOffMeta = allNextClaims
                  .slice(PAVRA_MEMORY_CLAIMS_TOTAL_MAX)
                  .filter((c) => c.validUntil !== undefined || c.status === "expired")
                  .map((c) => {
                    const hashes = fingerprintMemoryContentCandidates(c.text);
                    return {
                      claimId: c.claimId,
                      ...(c.memoryLine !== undefined ? { memoryLine: c.memoryLine } : {}),
                      ...(c.validUntil !== undefined ? { validUntil: c.validUntil } : {}),
                      textHash: hashes[0]!,
                      ...(hashes.length > 1 ? { bulletTextHash: hashes[1]! } : {}),
                      ...(c.status === "expired" ? { expired: true as const } : {}),
                    };
                  });
                const txOutcome = yield* files(() =>
                  store.commitDreamingTransaction({
                    binding,
                    expectedBaseRevision: disk.revision,
                    requireBaseRevisionMatch: true,
                    resolvedConflictId: target.conflictId,
                    nowIso,
                    ...(nextMemoryContent !== null
                      ? {
                          memoryUpdate: {
                            content: nextMemoryContent,
                            summary: "Accepted proposed memory update",
                            nowIso,
                            actor: "user",
                            operator: "owner",
                          },
                        }
                      : {}),
                    claimsStore: { ...claimsStore, claims: boundedClaims },
                    ...(rolledOffMeta.length > 0 ? { rolledOffClaimMeta: rolledOffMeta } : {}),
                    ...(replacedExpiredClaimIds.size > 0
                      ? { purgeClaimMetaIds: replacedExpiredClaimIds }
                      : {}),
                    ...(matchingActiveClaim === undefined
                      ? {
                          conflictClaimRollback: {
                            resolvedConflictId: target.conflictId,
                            addedClaimId: acceptedClaimId,
                            ...(target.existingClaimId
                              ? { supersededClaimId: target.existingClaimId }
                              : {}),
                            ...(rolledOffClaims.length > 0 ? { rolledOffClaims } : {}),
                          },
                        }
                      : {}),
                    buildNextManifest: (m) => ({
                      ...m,
                      pendingConflicts: m.pendingConflicts.filter(
                        (c) => c.conflictId !== input.conflictId,
                      ),
                    }),
                  }),
                );
                if (txOutcome.conflict) {
                  return yield* failed(
                    "MEMORY.md changed while resolving this conflict. Keep current memory or dismiss this outdated proposal.",
                  );
                }
              }
            } else {
              const rejected = [
                { fingerprint: target.sourceFingerprint, rejectedAt: nowIso },
                ...manifest.dreaming.rejectedCandidates.filter(
                  (r) => r.fingerprint !== target.sourceFingerprint,
                ),
              ].slice(0, 128);
              yield* files(() =>
                store.writeManifest({
                  ...manifest,
                  pendingConflicts: remaining,
                  dreaming: { ...manifest.dreaming, rejectedCandidates: rejected },
                }),
              );
            }
            yield* notify;
            return { kind: "state" as const, snapshot: yield* buildSnapshot(input.threadId) };
          }
          case "explainClaim": {
            const isSide = isPavraSideChat(input.threadId) && input.threadId !== binding.threadId;
            if (isSide) {
              return {
                kind: "claimDetail" as const,
                claim: null,
                relatedConflicts: [],
                predecessorChain: [],
                supersededByClaimIds: [],
              };
            }
            yield* files(() => store.recoverPendingOnly(binding));
            const [manifest, explained, exclusionsStore] = yield* files(() =>
              Promise.all([
                store.readManifestOrDefault(binding.id),
                explainScopedClaims({
                  stateDir,
                  binding,
                  threadId: binding.threadId,
                  claimId: input.claimId,
                  nowMs,
                }),
                store.readExclusions(binding.id),
              ]),
            );
            const exclusions = buildExclusionLookup(exclusionsStore);
            const match = explained.claims[0];
            const claim = match ? match.claim : null;
            const relatedConflicts = claim
              ? manifest.pendingConflicts.filter(
                  (c) => c.existingClaimId === input.claimId && !isConflictExcluded(c, exclusions),
                )
              : [];
            return {
              kind: "claimDetail" as const,
              claim,
              relatedConflicts,
              predecessorChain: match ? match.predecessorChain : [],
              supersededByClaimIds: match ? match.supersededByClaimIds : [],
            };
          }
          case "planForget": {
            pruneForgetPlans(nowMs);
            if (!input.query?.trim() && !input.claimId && !input.sourceHandle?.trim()) {
              return yield* failed("Provide a search term, memory item, or source to forget.");
            }
            const services = yield* Effect.context<never>();
            const runWithServices = Effect.runPromiseWith(services);
            const verifyChatMessage = (targetThreadId: ThreadId, targetMessageId: string) =>
              runWithServices(
                Effect.gen(function* () {
                  let beforePosition = Number.POSITIVE_INFINITY;
                  let scannedCount = 0;
                  const maxScan = 2_000;
                  const pageLimit = 200;
                  type MsgEntry = { readonly messageId: string; readonly runId: string | null };
                  const allRows: MsgEntry[] = [];
                  let matched: MsgEntry | null = null;
                  let scanIncomplete = false;
                  while (scannedCount < maxScan) {
                    const pageResult = yield* threads
                      .getTimelinePage(targetThreadId, {
                        beforePosition,
                        limit: pageLimit,
                        view: "messages",
                      })
                      .pipe(Effect.result);
                    if (pageResult._tag === "Failure") {
                      scanIncomplete = true;
                      break;
                    }
                    const page = pageResult.success;
                    if (page.items.length === 0) break;
                    for (const row of page.items) {
                      const item = row.item;
                      if (item.type !== "user_message" && item.type !== "assistant_message") {
                        continue;
                      }
                      const entry: MsgEntry = {
                        messageId: item.messageId,
                        runId: item.runId ?? null,
                      };
                      allRows.push(entry);
                      if (item.messageId === targetMessageId) {
                        matched = entry;
                      }
                    }
                    scannedCount += page.items.length;
                    if (matched && (!matched.runId || !page.hasEarlier)) break;
                    if (!page.hasEarlier) break;
                    if (scannedCount >= maxScan) {
                      scanIncomplete = true;
                      break;
                    }
                    const minPos = page.items.reduce(
                      (min, row) => (row.position < min ? row.position : min),
                      Number.POSITIVE_INFINITY,
                    );
                    if (!Number.isFinite(minPos) || minPos === beforePosition) {
                      scanIncomplete = true;
                      break;
                    }
                    beforePosition = minPos;
                  }
                  if (!matched) {
                    return scanIncomplete ? null : ({ exists: false } as const);
                  }
                  const pairedHandles = new Set<string>([
                    `message:${targetThreadId}:${matched.messageId}`,
                    `chat:${targetThreadId}:${matched.messageId}`,
                  ]);
                  if (matched.runId) {
                    for (const row of allRows) {
                      if (row.runId === matched.runId) {
                        pairedHandles.add(`message:${targetThreadId}:${row.messageId}`);
                        pairedHandles.add(`chat:${targetThreadId}:${row.messageId}`);
                      }
                    }
                  }
                  return {
                    exists: true,
                    pairedHandles: Array.from(pairedHandles),
                    ...(scanIncomplete ? { incomplete: true } : {}),
                  } as const;
                }),
              );
            const storedPlan = yield* files(() =>
              buildForgetPlan({
                stateDir,
                binding,
                threadId: input.threadId,
                ...(input.query ? { query: input.query } : {}),
                ...(input.claimId ? { claimId: input.claimId } : {}),
                ...(input.sourceHandle ? { sourceHandle: input.sourceHandle } : {}),
                verifyChatMessage,
                nowIso,
              }),
            );
            forgetPlans.set(storedPlan.plan.planId, storedPlan);
            return { kind: "forgetPlan" as const, plan: storedPlan.plan };
          }
          case "executeForget": {
            pruneForgetPlans(nowMs);
            const storedPlan = forgetPlans.get(input.planId);
            if (
              !storedPlan ||
              storedPlan.bindingId !== binding.id ||
              storedPlan.threadId !== input.threadId
            ) {
              return yield* failed("This forget preview expired. Run a new preview first.");
            }
            // Invalidate any in-flight Dreaming job AND cancel any in-flight background LLM runs
            // (Heartbeat, Proactive Outreach, Goal Bookkeeping, etc.) on Forget, matching setPaused.
            if (storedPlan.scope === "main") {
              yield* cancelActiveDreamJob(binding.id);
            } else {
              yield* cancelActiveDreamJob(binding.id, storedPlan.threadId);
            }
            if (Option.isSome(backgroundRunnerOpt)) {
              yield* backgroundRunnerOpt.value.cancelBinding(binding.id).pipe(Effect.ignore);
            }

            const services = yield* Effect.context<never>();
            const runWithServices = Effect.runPromiseWith(services);
            const removeJournalTargets = Option.isSome(journalService)
              ? (request: JournalForgetRequest) =>
                  runWithServices(journalService.value.removeForgottenItems(binding, request))
              : undefined;
            const removeWorkspaceTargets = assistant.removeForgottenWorkspaceItems
              ? (request: WorkspaceForgetRequest) =>
                  runWithServices(assistant.removeForgottenWorkspaceItems!(binding, request))
              : undefined;
            const restoreWorkspaceTargets = assistant.restoreForgottenWorkspaceItems
              ? (rollback: WorkspaceForgetRollback) =>
                  runWithServices(assistant.restoreForgottenWorkspaceItems!(binding, rollback))
              : undefined;

            const receipt = yield* files(() =>
              executeForgetSweep({
                stateDir,
                binding,
                storedPlan,
                targetIds: input.targetIds,
                nowIso,
                ...(removeJournalTargets ? { removeJournalTargets } : {}),
                ...(removeWorkspaceTargets ? { removeWorkspaceTargets } : {}),
                ...(restoreWorkspaceTargets ? { restoreWorkspaceTargets } : {}),
              }),
            );
            forgetPlans.delete(input.planId);
            yield* notify;
            yield* scheduleBackgroundReindex(binding);
            if (Option.isSome(journalService)) {
              yield* journalService.value.notifyChanged;
            }
            if (Option.isSome(goalBookkeepingService)) {
              yield* goalBookkeepingService.value.notifyChanged;
            }
            if (Option.isSome(spaceService)) {
              yield* spaceService.value.notifyChanged;
            }
            return {
              kind: "forgetReceipt" as const,
              receipt,
              snapshot: yield* buildSnapshot(input.threadId),
            };
          }
          case "updateRetrievalConfig": {
            const { config: current } = yield* files(() =>
              store.readRetrievalConfigSafe(binding.id),
            );
            const validateEndpoint = (
              label: string,
              next: typeof input.config.embedding,
              prev: typeof current.embedding,
            ) => {
              const baseUrl = next.baseUrl.trim();
              if (next.enabled && validateRetrievalBaseUrl(baseUrl) === null) {
                return Effect.fail(
                  failed(`${label} base URL must be a valid http:// or https:// URL.`),
                );
              }
              const bound = resolveOriginBoundApiKey({
                nextBaseUrl: baseUrl,
                nextApiKey: next.apiKey,
                clearApiKey: next.clearApiKey,
                savedBaseUrl: prev.baseUrl,
                savedApiKey: prev.apiKey,
                savedApiKeyOrigin: prev.apiKeyOrigin,
              });
              return Effect.succeed({
                enabled: next.enabled,
                baseUrl,
                model: next.model.trim(),
                ...(bound.apiKey ? { apiKey: bound.apiKey } : {}),
                ...(bound.apiKeyOrigin ? { apiKeyOrigin: bound.apiKeyOrigin } : {}),
              });
            };
            const embedding = yield* validateEndpoint(
              "Embedding",
              input.config.embedding,
              current.embedding,
            );
            const rerank = yield* validateEndpoint("Reranker", input.config.rerank, current.rerank);
            yield* files(() =>
              store.writeRetrievalConfig({
                version: 1,
                bindingId: binding.id,
                embedding,
                rerank,
                degradedToLexical: false,
              }),
            );
            const prevModelKey = buildEmbeddingModelKey(
              current.embedding.baseUrl,
              current.embedding.model,
            );
            const nextModelKey = buildEmbeddingModelKey(embedding.baseUrl, embedding.model);
            if (!embedding.enabled || prevModelKey !== nextModelKey) {
              yield* files(() => memoryEmbeddingIndexStore(stateDir).clear(binding.id)).pipe(
                Effect.ignore,
              );
            }
            yield* notify;
            return { kind: "state" as const, snapshot: yield* buildSnapshot(input.threadId) };
          }
          case "listIdentityFiles": {
            yield* files(() => store.recoverPendingOnly(binding));
            const [exclusionsStore, claimsStore, claimMetaEntries] = yield* files(() =>
              Promise.all([
                store.readExclusions(binding.id),
                store.readAllClaims(binding.id),
                store.readClaimMetaEntries(binding.id),
              ]),
            );
            const exclusions = buildExclusionLookup(exclusionsStore);
            const list = yield* files(() =>
              listStandingIdentityFiles({
                stateDir,
                binding,
                exclusions,
                claims: claimsStore.claims,
                claimMetaEntries,
                nowMs,
              }),
            );
            return { kind: "identityFiles" as const, files: list };
          }
          case "readIdentityFile": {
            yield* files(() => store.recoverPendingOnly(binding));
            const [exclusionsStore, claimsStore, claimMetaEntries] = yield* files(() =>
              Promise.all([
                store.readExclusions(binding.id),
                store.readAllClaims(binding.id),
                store.readClaimMetaEntries(binding.id),
              ]),
            );
            const exclusions = buildExclusionLookup(exclusionsStore);
            const detail = yield* files(() =>
              readStandingIdentityFile({
                stateDir,
                binding,
                fileName: input.fileName,
                exclusions,
                claims: claimsStore.claims,
                claimMetaEntries,
                nowMs,
              }),
            );
            return { kind: "identityFile" as const, file: detail };
          }
          case "saveIdentityFile": {
            yield* files(() => store.recoverPendingOnly(binding));
            const [exclusionsStore, claimsStore, claimMetaEntries] = yield* files(() =>
              Promise.all([
                store.readExclusions(binding.id),
                store.readAllClaims(binding.id),
                store.readClaimMetaEntries(binding.id),
              ]),
            );
            const exclusions = buildExclusionLookup(exclusionsStore);
            if (input.fileName === "MEMORY.md") {
              const currentDetail = yield* files(() =>
                readStandingIdentityFile({
                  stateDir,
                  binding,
                  fileName: "MEMORY.md",
                  exclusions,
                  claims: claimsStore.claims,
                  claimMetaEntries,
                  nowMs,
                }),
              );
              if (input.baseRevision !== currentDetail.revision) {
                const currentManifest = yield* files(() => store.readManifestRaw(binding.id));
                return {
                  kind: "identityFileSaved" as const,
                  file: {
                    ...currentDetail,
                    ...(currentManifest?.activeVersionId
                      ? { versionId: currentManifest.activeVersionId }
                      : {}),
                  },
                  conflict: true,
                };
              }
              if (currentDetail.truncated === true || currentDetail.readOnly === true) {
                return yield* failed(
                  currentDetail.truncated === true
                    ? "MEMORY.md exceeds the safe in-place edit limit and is read-only."
                    : "MEMORY.md contains hidden or filtered content and is read-only.",
                );
              }
              const outcome = yield* files(async () => {
                try {
                  return await store.commitMemoryWrite({
                    binding,
                    baseRevision: input.baseRevision,
                    content: input.content.slice(0, PAVRA_MEMORY_CHARS),
                    actor: "user",
                    operator: "owner",
                    summary: "Manual MEMORY.md edit via Identity",
                    nowIso,
                    enforceExclusions: true,
                  });
                } catch (cause) {
                  // If MEMORY.md grew beyond safe limits concurrently between the pre-read and
                  // the write lock, report a read-only conflict instead of a generic error.
                  const refreshed = await readStandingIdentityFile({
                    stateDir,
                    binding,
                    fileName: "MEMORY.md",
                    exclusions,
                    claims: claimsStore.claims,
                    claimMetaEntries,
                    nowMs,
                  }).catch(() => null);
                  if (
                    isAssistantFileError(cause) &&
                    !(await store.hasPendingTx(binding.id)) &&
                    refreshed &&
                    refreshed.revision !== input.baseRevision &&
                    (refreshed.truncated === true || refreshed.readOnly === true)
                  ) {
                    return { conflict: true };
                  }
                  throw cause;
                }
              });
              if (!outcome.conflict) yield* notify;
              const [detail, savedManifest] = yield* files(() =>
                Promise.all([
                  readStandingIdentityFile({
                    stateDir,
                    binding,
                    fileName: "MEMORY.md",
                    exclusions,
                    claims: claimsStore.claims,
                    claimMetaEntries,
                    nowMs,
                  }),
                  store.readManifestRaw(binding.id),
                ]),
              );
              return {
                kind: "identityFileSaved" as const,
                file: {
                  ...detail,
                  ...(savedManifest?.activeVersionId
                    ? { versionId: savedManifest.activeVersionId }
                    : {}),
                },
                conflict: outcome.conflict,
              };
            }
            const standingFileName = input.fileName;
            const saved = yield* files(() =>
              saveStandingIdentityFile({
                stateDir,
                binding,
                fileName: standingFileName,
                baseRevision: input.baseRevision,
                content: input.content,
                exclusions,
              }),
            );
            if (!saved.conflict) yield* notify;
            return {
              kind: "identityFileSaved" as const,
              file: saved.file,
              conflict: saved.conflict,
            };
          }
          case "listLibraryFiles": {
            const listed = yield* files(() =>
              listAssistantLibraryFiles({
                stateDir,
                binding,
                ...(input.subpath !== undefined ? { subpath: input.subpath } : {}),
                ...(input.query !== undefined ? { query: input.query } : {}),
                ...(input.limit !== undefined ? { limit: input.limit } : {}),
              }),
            );
            return { kind: "libraryFiles" as const, ...listed };
          }
          case "readLibraryFile": {
            const exclusionsStore = yield* files(() => store.readExclusions(binding.id));
            const exclusions = buildExclusionLookup(exclusionsStore);
            const readNowMs = DateTime.toEpochMillis(yield* DateTime.now);
            const read = yield* files(() =>
              readAssistantLibraryFile({
                stateDir,
                binding,
                path: input.path,
                exclusions,
                nowMs: readNowMs,
              }),
            );
            return { kind: "libraryFileContent" as const, ...read };
          }
          case "writeLibraryFile": {
            const exclusionsStore = yield* files(() => store.readExclusions(binding.id));
            const exclusions = buildExclusionLookup(exclusionsStore);
            const writeNowMs = DateTime.toEpochMillis(yield* DateTime.now);
            const written = yield* files(() =>
              writeAssistantLibraryFile({
                stateDir,
                binding,
                path: input.path,
                ...(input.baseRevision !== undefined ? { baseRevision: input.baseRevision } : {}),
                ...(input.createOnly !== undefined ? { createOnly: input.createOnly } : {}),
                content: input.content,
                exclusions,
                nowMs: writeNowMs,
              }),
            );
            if (!written.conflict) yield* notify;
            return { kind: "libraryFileSaved" as const, ...written };
          }
          case "mkdirLibrary": {
            const createdPath = yield* files(() =>
              mkdirAssistantLibrary({ stateDir, binding, path: input.path }),
            );
            yield* notify;
            return { kind: "libraryDirCreated" as const, path: createdPath };
          }
          case "renameLibraryFile": {
            const renamed = yield* files(() =>
              renameAssistantLibraryFile({
                stateDir,
                binding,
                fromPath: input.fromPath,
                toPath: input.toPath,
              }),
            );
            yield* notify;
            return { kind: "libraryFileRenamed" as const, ...renamed };
          }
          case "deleteLibraryFile": {
            const deletedPath = yield* files(() =>
              deleteAssistantLibraryFile({ stateDir, binding, path: input.path }),
            );
            yield* notify;
            return { kind: "libraryFileDeleted" as const, path: deletedPath };
          }
          case "exportSpaceHtml": {
            const workspace = yield* files(() => assistantWorkspaceStore(stateDir).read(binding));
            const space = workspace.spaces.find((item) => item.id === input.spaceId);
            if (!space) return yield* failed("That space could not be found.");
            const appRecord = yield* files(() =>
              spaceAppsStore(stateDir).getSpace(binding.id, space.id, space.generation ?? 0),
            ).pipe(Effect.orElseSucceed(() => null));
            const latestApp = appRecord?.versions[0];
            if (latestApp) {
              const safeTitle =
                redactMemorySecrets(space.title).text.trim().slice(0, 120) || "Space";
              const wrapped = buildSandboxedSpaceDocument({
                html: latestApp.html,
                bridgeToken: "offline-export",
                initialContext: {
                  space: {
                    id: space.id,
                    title: safeTitle,
                    kind: "interactive",
                    version: latestApp.version,
                  },
                  goals: [],
                  tasks: [],
                },
                initialState: {},
                platform: "web",
                readOnly: true,
              });
              return {
                kind: "spaceHtml" as const,
                spaceId: space.id,
                filename: safeHtmlFilename(space.title),
                html: wrapped,
              };
            }
            const page = yield* files(() => pageFile(stateDir, binding, space).read());
            const latest = page.versions[0];
            const content = latest?.content ?? "";
            const html = renderSpacePageHtml(
              space.title,
              content,
              latest?.updatedAt ?? space.updatedAt,
            );
            return {
              kind: "spaceHtml" as const,
              spaceId: space.id,
              filename: safeHtmlFilename(space.title),
              html,
            };
          }
        }
      }),
    );
  });

  const mcpQuery = Effect.fn("PavraMemory.mcpQuery")(function* (
    callerThreadId: ThreadId,
    input: PavraMemoryMcpInput,
  ) {
    const resolved = yield* resolvePersonal(callerThreadId).pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({ code: "capability_denied", message: error.message }),
      ),
    );
    const { binding } = resolved;

    if (input.action === "search") {
      const query = input.query?.trim();
      if (!query) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Provide a non-empty `query` for search.",
        });
      }
      const now = yield* DateTime.now;
      const manifest = yield* files(() => store.readManifestRaw(binding.id)).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("PavraMemoryService.search manifest read failed", { cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Could not inspect memory state.",
            }),
        ),
      );
      if (manifest?.memoryPaused) {
        return {
          message: encodeJsonUnknown({
            paused: true,
            retrievalMode: "lexical",
            results: [],
          }),
        };
      }
      const isSideCaller = isSideConversation(binding, callerThreadId);
      const callerAllowCrossChat = !(isSideCaller && resolved.archived);
      const exclusionsStore = yield* files(() => store.readExclusions(binding.id)).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("PavraMemoryService.search exclusions read failed", { cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Could not read memory exclusions.",
            }),
        ),
      );
      const authorizedSideThreadIds: ThreadId[] = [];
      if (callerAllowCrossChat) {
        const [workspace, pinState] = yield* files(() =>
          Promise.all([
            assistantWorkspaceStore(stateDir).read(binding),
            chatPinStore(stateDir).read(binding.id),
          ]),
        ).pipe(Effect.orElseSucceed(() => [null, null] as const));
        if (workspace && pinState) {
          const deletedSet = new Set(pinState.deletedThreadIds);
          for (const chat of workspace.chats) {
            if (
              chat.threadId === callerThreadId ||
              chat.archived ||
              deletedSet.has(chat.threadId)
            ) {
              continue;
            }
            const owned = yield* assistant
              .resolvePersonalConversation(chat.threadId)
              .pipe(Effect.orElseSucceed(() => null));
            if (owned && owned.binding.id === binding.id && !owned.archived) {
              authorizedSideThreadIds.push(chat.threadId);
            }
          }
        }
      }
      const wantsChatHistory =
        !input.kinds || input.kinds.length === 0 || input.kinds.includes("chat_history");
      const chatHistory: ScopedChatHistorySnippet[] = [];
      if (wantsChatHistory) {
        const callerHistory = yield* loadEligibleChatHistory(callerThreadId, {
          maxMessages: MAX_RETRIEVAL_MESSAGES,
          pausedRanges: manifest?.pausedRanges,
          filterSensitive: true,
          exclusions: buildExclusionLookup(exclusionsStore, callerThreadId),
        });
        chatHistory.push(...callerHistory);
        if (isSideCaller && callerAllowCrossChat) {
          const mainOwned = yield* assistant
            .resolvePersonalConversation(binding.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (
            mainOwned &&
            mainOwned.binding.id === binding.id &&
            mainOwned.binding.threadId === binding.threadId &&
            !mainOwned.archived
          ) {
            const mainHistory = yield* loadEligibleChatHistory(binding.threadId, {
              maxMessages: 40,
              pausedRanges: manifest?.pausedRanges,
              filterSensitive: true,
              exclusions: buildExclusionLookup(exclusionsStore, binding.threadId),
            });
            chatHistory.push(...mainHistory);
          }
        }
        for (const sideTid of authorizedSideThreadIds) {
          const sideHistory = yield* loadEligibleChatHistory(sideTid, {
            maxMessages: 40,
            pausedRanges: manifest?.pausedRanges,
            filterSensitive: true,
            exclusions: buildExclusionLookup(exclusionsStore, sideTid),
          });
          chatHistory.push(...sideHistory);
        }
      }
      const services = yield* Effect.context<never>();
      const runWithServices = Effect.runPromiseWith(services);
      const isBindingLive = () =>
        runWithServices(
          assistant.resolve("personal").pipe(
            Effect.map((b) => b.id === binding.id && b.threadId === binding.threadId),
            Effect.orElseSucceed(() => false),
          ),
        );
      const resolveSideThreadState = (sideTid: ThreadId) =>
        runWithServices(
          assistant.resolvePersonalConversation(sideTid).pipe(
            Effect.map((c) => {
              if (c.binding.id !== binding.id || c.binding.threadId !== binding.threadId) {
                return "retired" as const;
              }
              return c.archived ? ("archived" as const) : ("active" as const);
            }),
            Effect.orElseSucceed(() => "retired" as const),
          ),
        );
      const response = yield* Effect.tryPromise({
        try: () =>
          searchScopedMemory({
            stateDir,
            binding,
            threadId: callerThreadId,
            callerArchived: isSideCaller && resolved.archived,
            query,
            getNowMs: () => runWithServices(DateTime.now.pipe(Effect.map(DateTime.toEpochMillis))),
            nowIso: DateTime.formatIso(now),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
            ...(chatHistory.length > 0 ? { chatHistory } : {}),
            ...(authorizedSideThreadIds.length > 0 ? { authorizedSideThreadIds } : {}),
            isBindingLive,
            resolveSideThreadState,
          }),
        catch: () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Memory search failed.",
          }),
      });
      return {
        message: encodeJsonUnknown({
          ...(response.paused ? { paused: true } : {}),
          retrievalMode: response.retrievalMode,
          ...(response.degradedToLexical ? { degradedToLexical: true } : {}),
          results: response.results,
        }),
      };
    }

    if (input.action === "get") {
      const ref = input.ref?.trim();
      if (!ref) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Provide a `ref` from `search` to read.",
        });
      }
      const manifest = yield* files(() => store.readManifestRaw(binding.id)).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("PavraMemoryService.search manifest read failed", { cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Could not inspect memory state.",
            }),
        ),
      );
      if (manifest?.memoryPaused) {
        return {
          message: encodeJsonUnknown({
            paused: true,
            found: false,
            ref,
            content: "",
            truncated: false,
            totalLines: 0,
          }),
        };
      }
      const isSideCaller = isSideConversation(binding, callerThreadId);
      const callerAllowCrossChat = !(isSideCaller && resolved.archived);
      const exclusionsStore = yield* files(() => store.readExclusions(binding.id)).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("PavraMemoryService.search exclusions read failed", { cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Could not read memory exclusions.",
            }),
        ),
      );
      const authorizedSideThreadIds: ThreadId[] = [];
      if (
        callerAllowCrossChat &&
        (ref.startsWith("daily_note:") || ref.startsWith("chat:") || ref.startsWith("result:"))
      ) {
        const [workspace, pinState] = yield* files(() =>
          Promise.all([
            assistantWorkspaceStore(stateDir).read(binding),
            chatPinStore(stateDir).read(binding.id),
          ]),
        ).pipe(Effect.orElseSucceed(() => [null, null] as const));
        if (workspace && pinState) {
          const deletedSet = new Set(pinState.deletedThreadIds);
          for (const chat of workspace.chats) {
            if (
              chat.threadId === callerThreadId ||
              chat.archived ||
              deletedSet.has(chat.threadId)
            ) {
              continue;
            }
            const owned = yield* assistant
              .resolvePersonalConversation(chat.threadId)
              .pipe(Effect.orElseSucceed(() => null));
            if (owned && owned.binding.id === binding.id && !owned.archived) {
              authorizedSideThreadIds.push(chat.threadId);
            }
          }
        }
      }
      const chatHistory: ScopedChatHistorySnippet[] = [];
      if (ref.startsWith("chat:")) {
        const callerHistory = yield* loadEligibleChatHistory(callerThreadId, {
          maxMessages: MAX_RETRIEVAL_MESSAGES,
          pausedRanges: manifest?.pausedRanges,
          filterSensitive: true,
          exclusions: buildExclusionLookup(exclusionsStore, callerThreadId),
        });
        chatHistory.push(...callerHistory);
        if (isSideCaller && callerAllowCrossChat && ref.startsWith(`chat:${binding.threadId}:`)) {
          const mainOwned = yield* assistant
            .resolvePersonalConversation(binding.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (
            mainOwned &&
            mainOwned.binding.id === binding.id &&
            mainOwned.binding.threadId === binding.threadId &&
            !mainOwned.archived
          ) {
            const mainHistory = yield* loadEligibleChatHistory(binding.threadId, {
              maxMessages: 40,
              pausedRanges: manifest?.pausedRanges,
              filterSensitive: true,
              exclusions: buildExclusionLookup(exclusionsStore, binding.threadId),
            });
            chatHistory.push(...mainHistory);
          }
        }
        for (const sideTid of authorizedSideThreadIds) {
          if (!ref.startsWith(`chat:${sideTid}:`)) continue;
          const sideHistory = yield* loadEligibleChatHistory(sideTid, {
            maxMessages: 40,
            pausedRanges: manifest?.pausedRanges,
            filterSensitive: true,
            exclusions: buildExclusionLookup(exclusionsStore, sideTid),
          });
          chatHistory.push(...sideHistory);
        }
      }
      const services = yield* Effect.context<never>();
      const runWithServices = Effect.runPromiseWith(services);
      const isBindingLive = () =>
        runWithServices(
          assistant.resolve("personal").pipe(
            Effect.map((b) => b.id === binding.id && b.threadId === binding.threadId),
            Effect.orElseSucceed(() => false),
          ),
        );
      const resolveSideThreadState = (sideTid: ThreadId) =>
        runWithServices(
          assistant.resolvePersonalConversation(sideTid).pipe(
            Effect.map((c) => {
              if (c.binding.id !== binding.id || c.binding.threadId !== binding.threadId) {
                return "retired" as const;
              }
              return c.archived ? ("archived" as const) : ("active" as const);
            }),
            Effect.orElseSucceed(() => "retired" as const),
          ),
        );
      const response = yield* Effect.tryPromise({
        try: () =>
          getScopedMemoryRef({
            stateDir,
            binding,
            threadId: callerThreadId,
            callerArchived: isSideCaller && resolved.archived,
            ref,
            getNowMs: () => runWithServices(DateTime.now.pipe(Effect.map(DateTime.toEpochMillis))),
            ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
            ...(input.endLine !== undefined ? { endLine: input.endLine } : {}),
            ...(chatHistory.length > 0 ? { chatHistory } : {}),
            ...(authorizedSideThreadIds.length > 0 ? { authorizedSideThreadIds } : {}),
            isBindingLive,
            resolveSideThreadState,
          }),
        catch: () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Memory read failed.",
          }),
      });
      return { message: encodeJsonUnknown(response) };
    }

    const isSideCaller = isSideConversation(binding, callerThreadId);
    if (isSideCaller && resolved.archived) {
      return { message: encodeJsonUnknown({ claims: [] }) };
    }
    const services = yield* Effect.context<never>();
    const runWithServices = Effect.runPromiseWith(services);
    const isBindingLive = () =>
      runWithServices(
        assistant.resolve("personal").pipe(
          Effect.map((b) => b.id === binding.id && b.threadId === binding.threadId),
          Effect.orElseSucceed(() => false),
        ),
      );
    const isSideThreadLive = (sideTid: ThreadId) =>
      runWithServices(
        assistant.resolvePersonalConversation(sideTid).pipe(
          Effect.map(
            (c) =>
              c.binding.id === binding.id && c.binding.threadId === binding.threadId && !c.archived,
          ),
          Effect.orElseSucceed(() => false),
        ),
      );
    const explained = yield* Effect.tryPromise({
      try: () =>
        explainScopedClaims({
          stateDir,
          binding,
          threadId: callerThreadId,
          getNowMs: () => runWithServices(DateTime.now.pipe(Effect.map(DateTime.toEpochMillis))),
          ...(input.claimId ? { claimId: input.claimId } : {}),
          ...(input.query ? { query: input.query } : {}),
          isBindingLive,
          isSideThreadLive,
        }),
      catch: () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Memory explain failed.",
        }),
    });
    return {
      message: encodeJsonUnknown({
        ...(explained.paused ? { paused: true } : {}),
        claims: explained.claims.map(
          ({
            claim,
            effectiveStatus,
            hasConflict,
            lifecycle,
            predecessorChain,
            supersededByClaimIds,
          }) => ({
            claimId: claim.claimId,
            kind: claim.kind,
            salience: claim.salience,
            confidence: claim.confidence,
            speaker: claim.speaker,
            text: redactMemorySecrets(claim.text).text,
            ...(claim.quote ? { quote: redactMemorySecrets(claim.quote).text } : {}),
            status: effectiveStatus,
            ...(claim.sourcePath ? { sourcePath: claim.sourcePath } : {}),
            ...(claim.sourceLine ? { sourceLine: claim.sourceLine } : {}),
            ...(claim.validUntil ? { validUntil: claim.validUntil } : {}),
            ...(claim.supersedesClaimId && predecessorChain[0]?.claimId === claim.supersedesClaimId
              ? { supersedesClaimId: claim.supersedesClaimId }
              : {}),
            observedAt: claim.updatedAt,
            ...(lifecycle
              ? {
                  firstSeen: lifecycle.firstSeen,
                  reinforcedAt: lifecycle.reinforcedAt,
                  reinforcementCount: lifecycle.reinforcementCount,
                }
              : {}),
            evidenceHandles: claim.evidenceHandles,
            hasConflict,
            ...(predecessorChain.length > 0
              ? {
                  predecessorChain: predecessorChain.map((prev) => ({
                    claimId: prev.claimId,
                    text: prev.text,
                    status: prev.status,
                    updatedAt: prev.updatedAt,
                  })),
                }
              : {}),
            ...(supersededByClaimIds.length > 0 ? { supersededByClaimIds } : {}),
          }),
        ),
      }),
    };
  });

  const sideCaptureCursor = new Map<string, number>();

  const captureSideDailyLogsForBinding = Effect.fnUntraced(function* (binding: Binding) {
    // Fail CLOSED if manifest read fails — never treat a read error as unpaused!
    const manifestResult = yield* files(() => store.readManifestRaw(binding.id)).pipe(
      Effect.result,
    );
    if (manifestResult._tag === "Failure") return;
    const manifest = manifestResult.success;
    if (manifest?.memoryPaused) return;
    const [workspace, pinState, exclusionsStore, sideCaptureStore] = yield* files(() =>
      Promise.all([
        assistantWorkspaceStore(stateDir).read(binding),
        chatPinStore(stateDir).read(binding.id),
        store.readExclusions(binding.id),
        store.readSideCapture(binding.id),
      ]),
    ).pipe(Effect.orElseSucceed(() => [null, null, null, null] as const));
    if (!workspace || !pinState || !exclusionsStore || !sideCaptureStore) return;
    const deletedSet = new Set(pinState.deletedThreadIds);
    const activeSides = workspace.chats.filter(
      (chat) => !chat.archived && !deletedSet.has(chat.threadId),
    );
    // Prune archived and deleted side chats cleanly from durable `side-capture.json` even when
    // zero active side chats remain.
    const activeSideIdSet = new Set(activeSides.map((chat) => chat.threadId));
    yield* files(() => store.pruneSideCapture(binding.id, activeSideIdSet)).pipe(Effect.ignore);
    if (activeSides.length === 0) return;

    const watermarkByThread = new Map(
      sideCaptureStore.chats.map((entry) => [entry.threadId, entry] as const),
    );

    // Rotate cleanly across ticks when > 64 active side chats exist so no chat is ever starved.
    const batchLimit = Math.min(activeSides.length, 64);
    const startOffset = (sideCaptureCursor.get(binding.id) ?? 0) % activeSides.length;
    const orderedBatch = [
      ...activeSides.slice(startOffset),
      ...activeSides.slice(0, startOffset),
    ].slice(0, batchLimit);
    sideCaptureCursor.set(binding.id, (startOffset + orderedBatch.length) % activeSides.length);

    for (const chat of orderedBatch) {
      const owned = yield* assistant
        .resolvePersonalConversation(chat.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (!owned || owned.binding.id !== binding.id || owned.archived) continue;

      const convResult = yield* files(() =>
        conversationFile(stateDir, binding, chat.threadId).read(),
      ).pipe(Effect.result);
      if (convResult._tag === "Failure") continue;
      const conv = convResult.success;
      if (!conv.preferences.autoNotes) continue;
      const notesAfterMs = conv.notesAfter ? Date.parse(conv.notesAfter) : Number.NEGATIVE_INFINITY;

      const sideExclusions = buildExclusionLookup(exclusionsStore, chat.threadId);
      const history = yield* loadEligibleChatHistory(chat.threadId, {
        maxMessages: 24,
        pausedRanges: manifest?.pausedRanges,
        filterSensitive: true,
        exclusions: sideExclusions,
      });
      const userSnippets = history.filter((entry) => {
        if (entry.role !== "user") return false;
        const obsMs = Date.parse(entry.observedAt);
        if (Number.isFinite(notesAfterMs) && Number.isFinite(obsMs) && obsMs <= notesAfterMs) {
          return false;
        }
        return true;
      });
      if (userSnippets.length === 0) continue;
      const watermark = watermarkByThread.get(chat.threadId);
      const lastCapturedId = watermark?.lastCapturedMessageId;
      const lastCapturedAtMs = watermark?.lastCapturedAt
        ? Date.parse(watermark.lastCapturedAt)
        : Number.NEGATIVE_INFINITY;
      let fresh: readonly ScopedChatHistorySnippet[];
      if (lastCapturedId) {
        const foundIdx = userSnippets.findIndex((entry) => entry.messageId === lastCapturedId);
        if (foundIdx >= 0) {
          fresh = userSnippets.slice(foundIdx + 1);
        } else if (Number.isFinite(lastCapturedAtMs)) {
          fresh = userSnippets.filter((entry) => {
            const obsMs = Date.parse(entry.observedAt);
            return Number.isFinite(obsMs) && obsMs > lastCapturedAtMs;
          });
        } else {
          fresh = userSnippets;
        }
      } else {
        fresh = userSnippets.slice(Math.max(0, userSnippets.length - 3));
      }
      if (fresh.length === 0) continue;
      const services = yield* Effect.context<never>();
      const runWithServices = Effect.runPromiseWith(services);
      for (const snippet of fresh) {
        const msgHandle = `message:${chat.threadId}:${snippet.messageId}`;
        // Re-verify live shell/project ownership right before acquiring the write fence.
        const stillOwned = yield* assistant
          .resolvePersonalConversation(chat.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (!stillOwned || stillOwned.binding.id !== binding.id || stillOwned.archived) break;

        // Re-verify live ownership, pause, live registration, tombstones, autoNotes, notesAfter,
        // and live exclusions UNDER the binding write lock before appending any side daily file
        // and advancing durable `side-capture.json`!
        yield* files(() =>
          withBindingMemoryLock(stateDir, binding.id, async () => {
            if (await readMemoryPaused(stateDir, binding.id)) return false;
            const liveOwned = await runWithServices(
              assistant
                .resolvePersonalConversation(chat.threadId)
                .pipe(Effect.orElseSucceed(() => null)),
            );
            if (!liveOwned || liveOwned.binding.id !== binding.id || liveOwned.archived) {
              return false;
            }
            const [liveWs, livePin, liveConv, liveExclStore] = await Promise.all([
              assistantWorkspaceStore(stateDir).read(binding),
              chatPinStore(stateDir).read(binding.id),
              conversationFile(stateDir, binding, chat.threadId).read(),
              store.readExclusions(binding.id),
            ]);
            if (livePin.deletedThreadIds.includes(chat.threadId)) return false;
            const liveChat = liveWs.chats.find((c) => c.threadId === chat.threadId);
            if (!liveChat || liveChat.archived) return false;
            if (!liveConv.preferences.autoNotes) return false;
            const liveAfterMs = liveConv.notesAfter
              ? Date.parse(liveConv.notesAfter)
              : Number.NEGATIVE_INFINITY;
            const obsMs = Date.parse(snippet.observedAt);
            if (Number.isFinite(liveAfterMs) && Number.isFinite(obsMs) && obsMs <= liveAfterMs) {
              return false;
            }
            const liveLookup = buildExclusionLookup(liveExclStore, chat.threadId);
            if (
              liveLookup.sourceHandleHashes.has(fingerprintSourceHandle(msgHandle)) ||
              matchesExcludedContentHash(
                snippet.text,
                liveLookup.contentHashes,
                liveLookup.legacyContentHashes,
              ) ||
              filterExcludedMemoryLines(snippet.text, liveLookup).removedCount > 0
            ) {
              return false;
            }
            await appendDailyMemoryEntry({
              stateDir,
              binding,
              threadId: chat.threadId,
              observedAt: snippet.observedAt,
              speaker: "user",
              kind: "fact",
              text: snippet.text.slice(0, 320),
              handleKey: msgHandle,
            });
            await store.updateSideCaptureUnlocked(binding.id, (current) => {
              const existing = current.chats.find((entry) => entry.threadId === chat.threadId);
              const updatedEntry = {
                ...(existing ?? { threadId: chat.threadId }),
                lastCapturedMessageId: snippet.messageId,
                lastCapturedAt: snippet.observedAt as IsoDateTime,
              };
              return {
                ...current,
                chats: [
                  ...current.chats.filter((entry) => entry.threadId !== chat.threadId),
                  updatedEntry,
                ],
              };
            });
            return true;
          }),
        ).pipe(Effect.orElseSucceed(() => false));
      }
    }
  });

  const tick = Effect.gen(function* () {
    if (assistant.network?.role === "member") return;
    const binding = yield* assistant.resolve("personal").pipe(Effect.option);
    if (Option.isNone(binding)) return;
    const mainDreamStatus = yield* runDreamingForBinding({
      threadId: binding.value.threadId,
      manual: false,
    }).pipe(Effect.orElseSucceed(() => "no_signal" as const));
    if (mainDreamStatus === "no_signal") {
      yield* runIdleSideChatDreamingForBinding(binding.value).pipe(Effect.ignore);
    }
    yield* captureSideDailyLogsForBinding(binding.value).pipe(Effect.ignore);
    if (Option.isSome(chatService)) {
      yield* chatService.value.tick.pipe(Effect.ignore);
    }
    // Wake idle memory subscribers whenever any time-bounded claim (including overflow & rolled-off
    // claims retained in `claims-overflow.json` or `claim-meta.json`) naturally crosses `validUntil`,
    // and rebuild `ALIGNMENT_SYNTHESIS.md` deterministically if an LLM synthesis references a newly
    // expired claim so expired paraphrases are scrubbed on disk too!
    const tickNow = yield* DateTime.now;
    const tickNowMs = DateTime.toEpochMillis(tickNow);
    const tickNowIso = DateTime.formatIso(tickNow);
    const expiryNotifyNeeded = yield* files(() =>
      withBindingMemoryLock(stateDir, binding.value.id, async () => {
        if (await readMemoryPaused(stateDir, binding.value.id)) return false;
        const [claimsStore, claimMetaEntries, claimLifecycle, exclusionsStore] = await Promise.all([
          store.readAllClaims(binding.value.id),
          store.readClaimMetaEntries(binding.value.id),
          store.readClaimLifecycle(binding.value.id).catch(() => new Map()),
          store.readExclusions(binding.value.id),
        ]);
        const expiredIdSet = new Set<string>();
        for (const claim of claimsStore.claims) {
          if (claim.status === "active" && !isClaimEffective(claim, tickNowMs)) {
            expiredIdSet.add(claim.claimId);
          }
        }
        for (const meta of claimMetaEntries) {
          if (
            meta.expired === true ||
            (meta.validUntil !== undefined && Date.parse(meta.validUntil) <= tickNowMs)
          ) {
            expiredIdSet.add(meta.claimId);
          }
        }
        const expiredKey = Array.from(expiredIdSet).toSorted().join(",");
        const prevKey = lastNotifiedExpiredClaimKeys.get(binding.value.id) ?? "";
        if (expiredKey === prevKey) return false;
        lastNotifiedExpiredClaimKeys.set(binding.value.id, expiredKey);
        if (expiredIdSet.size > 0) {
          const homeDir = assistantHome(stateDir, "personal").directory(binding.value);
          const synthPath = NodePath.join(
            homeDir,
            "dreams",
            "alignment",
            "derived",
            "ALIGNMENT_SYNTHESIS.md",
          );
          const rawSynth = await readPrivateFile(synthPath, { maxBytes: 16 * 1024 }).catch(
            () => null,
          );
          if (rawSynth) {
            const prov = parseAlignmentSynthesisProvenance(rawSynth);
            const expiredLower = new Set(Array.from(expiredIdSet, (id) => id.toLowerCase()));
            const claimExcluded = buildClaimExclusionFilter(
              exclusionsStore,
              binding.value.threadId,
            );
            const mainExclLookup = buildExclusionLookup(exclusionsStore, binding.value.threadId);
            const originExcludedLookup = buildOriginExcludedClaimLookup({
              claims: claimsStore.claims,
              exclusionsStore,
              callerThreadId: binding.value.threadId,
              nowMs: tickNowMs,
            });
            const activeValidIdsLower = new Set(
              claimsStore.claims
                .filter(
                  (c) =>
                    isClaimEffective(c, tickNowMs) &&
                    !claimExcluded(c) &&
                    !isClaimExcluded(c, mainExclLookup) &&
                    !isClaimExcluded(c, originExcludedLookup),
                )
                .map((c) => c.claimId.toLowerCase()),
            );
            const synthTainted =
              prov?.mode === "llm" &&
              (prov.claimIds.length === 0 ||
                prov.claimIds.some(
                  (id) =>
                    expiredLower.has(id.toLowerCase()) ||
                    !activeValidIdsLower.has(id.toLowerCase()),
                ));
            if (synthTainted) {
              const rankedSurviving = claimsStore.claims
                .filter(
                  (c) =>
                    isClaimEffective(c, tickNowMs) &&
                    !claimExcluded(c) &&
                    !isClaimExcluded(c, mainExclLookup) &&
                    !isClaimExcluded(c, originExcludedLookup) &&
                    (c.kind === "preference" || c.kind === "boundary" || c.kind === "correction"),
                )
                .map((c) => ({
                  claim: c,
                  score: computeEffectiveClaimSalience(c, claimLifecycle.get(c.claimId), tickNowMs),
                }))
                .sort(
                  (a, b) =>
                    b.score - a.score ||
                    Date.parse(b.claim.updatedAt) - Date.parse(a.claim.updatedAt),
                );
              const seenKeys = new Set<string>();
              const surviving: string[] = [];
              for (const { claim } of rankedSurviving) {
                const bullet = formatCanonicalMemoryBullet(claim.text);
                const key = normalizeMemoryBulletKey(bullet);
                if (!key || seenKeys.has(key)) continue;
                seenKeys.add(key);
                surviving.push(bullet);
                if (surviving.length >= 24) break;
              }
              await rebuildAlignmentSynthesis({
                stateDir,
                binding: binding.value,
                nowIso: tickNowIso,
                synthesisLines: surviving,
              });
            }
          }
        }
        return true;
      }),
    ).pipe(Effect.orElseSucceed(() => false));
    if (expiryNotifyNeeded) {
      yield* notify;
    }
  });

  const run: Effect.Effect<never> = tick.pipe(
    Effect.andThen(Effect.sleep("60 seconds")),
    Effect.forever,
  );

  void countMemoryLines;

  return PavraMemoryService.of({ subscribe, command, mcpQuery, cancelSideDreaming, tick, run });
});

export const layer = Layer.effect(
  PavraMemoryMcp,
  Effect.map(PavraMemoryService, (service) => PavraMemoryMcp.of({ query: service.mcpQuery })),
).pipe(
  Layer.provideMerge(Layer.effect(PavraMemoryService, make)),
  Layer.provide(JournalWriter.layer),
);
