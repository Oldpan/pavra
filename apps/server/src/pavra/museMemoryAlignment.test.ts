// oxlint-disable effecttsgo/node-builtin-import -- Slice 1 Muse strict alignment & P0 backend regression tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { PAVRA_ASSISTANT_PROJECT_PREFIX } from "@t3tools/contracts/pavraAssistant";
import {
  type PavraMemoryClaim,
  PavraMemoryCommandInput,
  PavraMemoryForgetPlan,
} from "@t3tools/contracts/pavraMemory";
import { PAVRA_SIDE_CHAT_PREFIX } from "@t3tools/contracts/pavraWorkspace";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import {
  assistantHome,
  sideChatAllowedRoots,
  sideChatHome,
  sideChatProjectId,
} from "./assistantHome.ts";
import { assistantWorkspaceStore, sideChatThreadId } from "./assistantWorkspace.ts";
import { applyBriefChange } from "./briefing.ts";
import { chatPinStore } from "./chatPinStore.ts";
import { buildFeedGuidanceBlock } from "./feedBriefStore.ts";
import { feedTasteFile, projectMuseFeedAndIdeas } from "./feedTasteStore.ts";
import {
  goalEventsHash,
  goalMetaStore,
  goalSnapshotFingerprint,
  workspaceSnapshotHash,
} from "./goalMetaStore.ts";
import {
  appendDigests,
  digestBatch,
  eligibleExchanges,
  regenerateDigestBatch,
  sanitizeSavedExcerptForEditorial,
} from "./journalDigest.ts";
import { conversationFile, pageFile } from "./journalStore.ts";
import * as JournalWriter from "./JournalWriter.ts";
import {
  buildDreamingExtractionPrompt,
  buildDreamingSnapshot,
  commitDreamingPlan,
  consolidateDreamCandidates,
  parseDreamCandidates,
} from "./memoryDreaming.ts";
import { memoryEmbeddingIndexStore } from "./memoryEmbeddingIndex.ts";
import {
  buildForgetPlan,
  executeForgetSweep,
  mergeWorkspaceForgetRollback,
} from "./memoryForget.ts";
import {
  filterExcludedMemoryLines,
  fingerprintMemoryContent,
  fingerprintSourceHandle,
  sha256Hex,
  stableSavedExcerptRef,
} from "./memoryRedaction.ts";
import {
  explainScopedClaims,
  getScopedMemoryRef,
  normalizeRerankScores,
  reindexScopedMemory,
  searchScopedMemory,
  testRetrievalEndpoints,
  type RetrievalFetch,
} from "./memoryRetrieval.ts";
import {
  appendDailyMemoryEntry,
  deleteAssistantLibraryFile,
  listAssistantLibraryFiles,
  listStandingIdentityFiles,
  mkdirAssistantLibrary,
  readAlignmentSynthesis,
  readDailyMemoryChunks,
  readRelationshipIndexHead,
  readAssistantLibraryFile,
  renameAssistantLibraryFile,
  readStandingIdentityFile,
  saveStandingIdentityFile,
  sideChatDailyMemoryDir,
  writeAssistantLibraryFile,
  writeDreamReflectionFiles,
} from "./memoryStandingFiles.ts";
import {
  buildExclusionLookup,
  confidenceForSalience,
  filterExpiredClaimLines,
  readSideExclusionEpochsMap,
  readSideSearchInvalidationEpoch,
  memoryStatePaths,
  memoryVersionStore,
  readExclusionEpoch,
} from "./memoryVersioning.ts";
import { parseProactivePreferencesMarkdown, proactiveEditionsStore } from "./proactiveEditions.ts";
import { routineGoalLinksStore } from "./routinesStore.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraMemoryService from "./PavraMemoryService.ts";
import { taskKey } from "./taskLedger.ts";
import { assistantTurnContext } from "./turnContext.ts";

const decodeForgetPlan = Schema.decodeUnknownSync(PavraMemoryForgetPlan);
const isValidMemoryCommandInput = Schema.is(PavraMemoryCommandInput);

describe("Muse Strict Alignment — Slice 1 Backend P0 Regressions & Standing Files", () => {
  it.effect(
    "P0-01 & P0-02: persistent full-corpus semantic search retrieves 30th cross-lingual line beyond 24-doc lexical cap, caches vectors, and calibrates unbounded bge-reranker logits with full top_n",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-p01-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const store = memoryVersionStore(stateDir);
          const init = yield* Effect.promise(() => store.readDiskMemory(binding));

          // 29 lines saturated with "meeting" + line 30 Chinese semantic target
          const lines = [
            ...Array.from(
              { length: 29 },
              (_, idx) => `- Routine meeting agenda notes number ${idx + 1} for weekly standup`,
            ),
            "- 周五上午去北京协和医院复查膝盖核磁共振",
          ];
          yield* Effect.promise(() =>
            store.commitMemoryWrite({
              binding,
              baseRevision: init.revision,
              content: lines.join("\n"),
              actor: "user",
              summary: "seed 30 lines",
              nowIso: "2026-12-26T00:00:00.000Z",
            }),
          );

          yield* Effect.promise(() =>
            store.writeRetrievalConfig({
              version: 1,
              bindingId: binding.id,
              embedding: {
                enabled: true,
                baseUrl: "http://127.0.0.1:8081/v1",
                model: "bge-m3",
              },
              rerank: {
                enabled: true,
                baseUrl: "http://127.0.0.1:8082/v1",
                model: "bge-reranker-v2-m3",
              },
              degradedToLexical: false,
            }),
          );

          let embedCalls = 0;
          let totalEmbeddedInputs = 0;
          let lastRerankTopN = 0;
          let lastRerankDocCount = 0;

          const mockFetch: RetrievalFetch = async (url, initReq) => {
            const urlStr = String(url);
            const body = JSON.parse(String(initReq?.body ?? "{}")) as {
              input?: string[];
              documents?: string[];
              top_n?: number;
            };
            if (urlStr.endsWith("/embeddings")) {
              embedCalls += 1;
              const inputs = body.input ?? [];
              totalEmbeddedInputs += inputs.length;
              return new Response(
                JSON.stringify({
                  data: inputs.map((text, index) => ({
                    index,
                    // Semantic target & query align strongly on axis 0; meeting noise on axis 1
                    embedding: /核磁共振|医院|hospital|mri/iu.test(text)
                      ? [0.99, 0.05]
                      : [0.05, 0.99],
                  })),
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              );
            }
            const docs = body.documents ?? [];
            lastRerankTopN = body.top_n ?? 0;
            lastRerankDocCount = docs.length;
            return new Response(
              JSON.stringify({
                // Unbounded raw cross-encoder logits like bge-reranker-v2-m3
                results: docs.map((text, index) => ({
                  index,
                  relevance_score: /核磁共振|医院/iu.test(text) ? 6.4 : -9.8,
                })),
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          };

          // First search: embeds all 30 lines in batches of <=16 + 1 query, ranks line #30 first!
          const first = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "meeting Friday hospital MRI",
              limit: 3,
              fetchImpl: mockFetch,
            }),
          );
          expect(first.retrievalMode).toBe("hybrid");
          expect(first.degradedToLexical).toBe(false);
          expect(first.results[0]?.ref).toBe("memory:L30");
          expect(first.results[0]?.excerpt).toContain("核磁共振");
          // P0-02: top_n MUST equal full candidate count (not limit=3)
          expect(lastRerankTopN).toBe(lastRerankDocCount);
          expect(lastRerankDocCount).toBeGreaterThan(3);

          const stats = yield* Effect.promise(() =>
            memoryEmbeddingIndexStore(stateDir).readStats(binding.id),
          );
          expect(stats?.indexedEntries).toBe(30);
          expect(stats?.embeddingDim).toBe(2);

          // Second search: 0 doc re-embeddings, ONLY 1 query embedding call!
          embedCalls = 0;
          totalEmbeddedInputs = 0;
          const second = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "hospital knee MRI",
              limit: 3,
              fetchImpl: mockFetch,
            }),
          );
          expect(embedCalls).toBe(1);
          expect(totalEmbeddedInputs).toBe(1);
          expect(second.results[0]?.ref).toBe("memory:L30");

          // Verify normalizeRerankScores sigmoid calibration unit behavior
          const calibrated = normalizeRerankScores(
            new Map([
              [0, -10],
              [1, 0],
              [2, 8],
            ]),
          );
          expect(calibrated.get(0)!).toBeGreaterThan(0);
          expect(calibrated.get(0)!).toBeLessThan(0.01);
          expect(calibrated.get(1)!).toBeCloseTo(0.5, 5);
          expect(calibrated.get(2)!).toBeGreaterThan(0.99);
          expect(calibrated.get(2)!).toBeLessThanOrEqual(1);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "P0-04: Forget scrubs readVersion & embeddings-index, blocks cross-thread planId, fences in-flight search, preserves memory:L<n> line offsets, sweeps all side chats, supports sourceHandle-only plans, and rejects unknown targetIds",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-p04-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const store = memoryVersionStore(stateDir);
          const nowIso = "2026-12-26T01:00:00.000Z";

          const init = yield* Effect.promise(() => store.readDiskMemory(binding));
          const saveV1 = yield* Effect.promise(() =>
            store.commitMemoryWrite({
              binding,
              baseRevision: init.revision,
              content:
                "- SecretLineOne AlphaToken\n- KeepLineTwo BetaToken\n- KeepLineThree GammaToken",
              actor: "user",
              summary: "v1",
              nowIso,
            }),
          );

          // Register two side chats and add a private note in sideChat2 (not current!)
          const wsStore = assistantWorkspaceStore(stateDir);
          const side1Id = sideChatThreadId(NodeCrypto.randomUUID());
          const side2Id = sideChatThreadId(NodeCrypto.randomUUID());
          const ws = yield* Effect.promise(() => wsStore.read(binding));
          yield* Effect.promise(() =>
            wsStore.write(binding, {
              ...ws,
              revision: ws.revision + 1,
              chats: [
                {
                  threadId: side1Id,
                  title: "Side 1",
                  spaceId: null,
                  archived: false,
                  updatedAt: nowIso,
                },
                {
                  threadId: side2Id,
                  title: "Side 2",
                  spaceId: null,
                  archived: false,
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          const side2Conv = yield* Effect.promise(() =>
            conversationFile(stateDir, binding, side2Id).read(),
          );
          yield* Effect.promise(() =>
            conversationFile(stateDir, binding, side2Id).write({
              ...side2Conv,
              sequence: 1,
              notes: [
                {
                  id: taskKey("side2-note"),
                  summary: "AlphaToken mentioned in side chat 2",
                  source: { kind: "message", threadId: side2Id, messageId: "m-side2" },
                  updatedAt: nowIso,
                },
              ],
            }),
          );

          // Build plan from main chat -> MUST find BOTH MEMORY.md L1 AND side2's private note!
          const fullPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "AlphaToken",
              nowIso: "2026-12-26T01:01:00.000Z",
            }),
          );
          expect(fullPlan.plan.targets.some((t) => t.locationKind === "memory_line")).toBe(true);
          expect(fullPlan.plan.targets.some((t) => t.locationKind === "private_note")).toBe(true);

          // Unknown targetIds MUST fail instead of succeeding with 0 removals
          const unknownErr = yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding,
              storedPlan: fullPlan,
              targetIds: ["nonexistent-target-id"],
              nowIso: "2026-12-26T01:01:05.000Z",
            }).then(
              () => null,
              (e) => String(e),
            ),
          );
          expect(unknownErr).toContain("do not match this preview");

          // sourceHandle-only plan ("memory:L1") works without query
          const handleOnlyPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: binding.threadId,
              sourceHandle: "memory:L1",
              nowIso: "2026-12-26T01:01:10.000Z",
            }),
          );
          expect(handleOnlyPlan.plan.targets.length).toBe(1);
          expect(handleOnlyPlan.plan.targets[0]?.sourceHandle).toBe("memory:L1");

          // Seed embedding index and run an in-flight hybrid search paused before returning
          yield* Effect.promise(() =>
            store.writeRetrievalConfig({
              version: 1,
              bindingId: binding.id,
              embedding: { enabled: true, baseUrl: "http://127.0.0.1:8081/v1", model: "bge-m3" },
              rerank: { enabled: false, baseUrl: "", model: "" },
              degradedToLexical: false,
            }),
          );
          let releaseSearch!: () => void;
          const gate = new Promise<void>((resolve) => {
            releaseSearch = resolve;
          });
          let markStarted!: () => void;
          const started = new Promise<void>((resolve) => {
            markStarted = resolve;
          });
          const inflightSearch = searchScopedMemory({
            stateDir,
            binding,
            threadId: binding.threadId,
            query: "AlphaToken",
            fetchImpl: async (_url, initReq) => {
              markStarted();
              await gate;
              const body = JSON.parse(String(initReq?.body ?? "{}")) as { input?: string[] };
              const inputs = body.input ?? [];
              return new Response(
                JSON.stringify({
                  data: inputs.map((_, index) => ({ index, embedding: [1, 0] })),
                }),
                { status: 200 },
              );
            },
          });
          yield* Effect.promise(() => started);

          // Forget AlphaToken while search is in flight!
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding,
              storedPlan: handleOnlyPlan,
              targetIds: [handleOnlyPlan.plan.targets[0]!.targetId],
              nowIso: "2026-12-26T01:01:20.000Z",
            }),
          );
          releaseSearch();
          const inflightResult = yield* Effect.promise(() => inflightSearch);
          // Exclusion epoch fence prevented AlphaToken from leaking after Forget!
          expect(inflightResult.results.some((r) => r.excerpt.includes("AlphaToken"))).toBe(false);

          // readVersion on v1 MUST scrub forgotten AlphaToken line!
          const v1Detail = yield* Effect.promise(() =>
            store.readVersion(binding.id, saveV1.versionId!),
          );
          expect(v1Detail?.content).not.toContain("AlphaToken");
          expect(v1Detail?.content).toContain("KeepLineTwo");

          // External disk edit re-inserting AlphaToken: turnContext & getScopedMemoryRef preserve line offsets!
          const memoryPath = NodePath.join(home.directory(binding), "MEMORY.md");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              memoryPath,
              "- SecretLineOne AlphaToken\n- KeepLineTwo BetaToken\n- KeepLineThree GammaToken\n",
              { mode: 0o600 },
            ),
          );
          const getLine2 = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir,
              binding,
              threadId: binding.threadId,
              ref: "memory:L2",
            }),
          );
          expect(getLine2.found).toBe(true);
          expect(getLine2.content.split("\n")[0]).toContain("KeepLineTwo BetaToken");
          const getLine1Excluded = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir,
              binding,
              threadId: binding.threadId,
              ref: "memory:L1",
            }),
          );
          expect(getLine1Excluded.found).toBe(false);

          // turnContext MUST filter out AlphaToken even before reconcile AND inject SOUL.md
          yield* Effect.promise(() => home.storeBinding({ ...binding, launched: true }));
          yield* Effect.promise(() =>
            saveStandingIdentityFile({
              stateDir,
              binding,
              fileName: "SOUL.md",
              baseRevision: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
              content: "Always speak concisely and honestly.",
            }),
          );
          const ctxText = yield* assistantTurnContext({
            stateDir,
            thread: {
              id: binding.threadId,
              projectId: binding.projectId,
              worktreePath: null,
            },
            cwd: home.directory(binding),
          });
          expect(ctxText).not.toContain("AlphaToken");
          expect(ctxText).toContain("KeepLineTwo");
          expect(ctxText).toContain("Always speak concisely and honestly.");
          expect(ctxText).toContain("pavra_memory");
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "P0-05 & P0-06: paused-period exchanges excluded from Journal, same-batch Dreaming supersession cleanly supersedes earlier claim, ungrounded observed routes to conflict, expired claims excluded, daily logs & synthesis written",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-p06-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const store = memoryVersionStore(stateDir);

          // P0-05: pausedRanges filter in eligibleExchanges & regenerateDigestBatch
          const conv = yield* Effect.promise(() =>
            conversationFile(stateDir, binding, binding.threadId).read(),
          );
          const pausedRanges = [
            { from: "2026-12-26T02:00:00.000Z", until: "2026-12-26T03:00:00.000Z" },
          ];
          const pairs = [
            {
              request: {
                threadId: binding.threadId,
                messageId: "m-paused",
                text: "Private paused chat secret",
                updatedAt: "2026-12-26T02:30:00.000Z",
              },
              answer: {
                threadId: binding.threadId,
                messageId: "a-paused",
                text: "Got it.",
                updatedAt: "2026-12-26T02:30:05.000Z",
              },
            },
            {
              request: {
                threadId: binding.threadId,
                messageId: "m-after",
                text: "Let us plan the launch roadmap",
                updatedAt: "2026-12-26T03:30:00.000Z",
              },
              answer: {
                threadId: binding.threadId,
                messageId: "a-after",
                text: "Roadmap draft ready.",
                updatedAt: "2026-12-26T03:30:05.000Z",
              },
            },
          ];
          const eligible = eligibleExchanges(conv, pairs, pausedRanges);
          expect(eligible.map((e) => e.request.messageId)).toEqual(["m-after"]);
          const regen = regenerateDigestBatch(conv, pairs, null, pausedRanges);
          expect(regen?.batch.map((e) => e.request.messageId)).toEqual(["m-after"]);

          // P0-06: same-batch Dreaming supersession + ungrounded observed conflict + daily log + synthesis
          const snap = yield* Effect.promise(() =>
            buildDreamingSnapshot({
              stateDir,
              binding,
              mainThreadId: binding.threadId,
              exchanges: [
                {
                  request: {
                    threadId: binding.threadId,
                    messageId: "m-1",
                    text: "I prefer drinking tea in the morning.",
                    updatedAt: "2026-12-26T04:00:00.000Z",
                  },
                  answer: {
                    threadId: binding.threadId,
                    messageId: "a-1",
                    text: "Noted.",
                    updatedAt: "2026-12-26T04:00:05.000Z",
                  },
                },
                {
                  request: {
                    threadId: binding.threadId,
                    messageId: "m-2",
                    text: "Actually I switched, I prefer drinking espresso in the morning.",
                    updatedAt: "2026-12-26T04:01:00.000Z",
                  },
                  answer: {
                    threadId: binding.threadId,
                    messageId: "a-2",
                    text: "Updated.",
                    updatedAt: "2026-12-26T04:01:05.000Z",
                  },
                },
                {
                  request: {
                    threadId: binding.threadId,
                    messageId: "m-3",
                    text: "Just checking the build logs.",
                    updatedAt: "2026-12-26T04:02:00.000Z",
                  },
                  answer: {
                    threadId: binding.threadId,
                    messageId: "a-3",
                    text: "All green.",
                    updatedAt: "2026-12-26T04:02:05.000Z",
                  },
                },
              ],
              nowIso: "2026-12-26T04:05:00.000Z",
            }),
          );
          expect(snap).not.toBeNull();
          const candidates = parseDreamCandidates(snap!, [
            {
              index: 0,
              note: "Prefers drinking tea in the morning",
              headline: "preference|medium|0.7|observed",
              update: "Prefer drinking tea in the morning",
              idea: "",
              reason: "prefer drinking tea in the morning",
            },
            {
              index: 1,
              note: "Prefers drinking espresso in the morning",
              headline: "correction|high|0.9|user",
              update: "Prefer drinking espresso in the morning",
              idea: "supersedes:tea",
              reason: "prefer drinking espresso in the morning",
            },
            {
              index: 2,
              note: "Lives on Mars colony permanently",
              headline: "fact|medium|0.7|observed",
              update: "Lives on Mars colony permanently",
              idea: "",
              reason: "",
            },
          ]);
          const plan = consolidateDreamCandidates(snap!, candidates, "2026-12-26T04:05:10.000Z");
          expect(plan.supersededCount).toBe(1);
          // Ungrounded observed claim MUST route to pendingConflicts, not auto-commit!
          expect(plan.conflicts.some((c) => c.candidateText.includes("Mars"))).toBe(true);
          expect(plan.nextMemoryContent).toContain("espresso");
          expect(plan.nextMemoryContent).not.toContain("tea in the morning");
          expect(plan.nextMemoryContent).not.toContain("Mars");

          yield* Effect.promise(() =>
            commitDreamingPlan({
              stateDir,
              binding,
              snapshot: snap!,
              plan,
              startedAt: "2026-12-26T04:05:00.000Z",
              nowIso: "2026-12-26T04:05:10.000Z",
              nowDate: "2026-12-26",
            }),
          );

          const claimsAfter = yield* Effect.promise(() => store.readClaims(binding.id));
          const teaClaim = claimsAfter.claims.find((c) => c.text.includes("tea"));
          const espressoClaim = claimsAfter.claims.find((c) => c.text.includes("espresso"));
          expect(teaClaim?.status).toBe("superseded");
          expect(espressoClaim?.status).toBe("active");
          expect(espressoClaim?.supersedesClaimId).toBe(teaClaim?.claimId);
          expect(espressoClaim?.sourcePath).toBe("memory/2026-12-26.md");
          expect(espressoClaim?.sourceLine).toBeGreaterThanOrEqual(2);

          // explainScopedClaims exposes predecessorChain & supersededByClaimIds!
          const explained = yield* Effect.promise(() =>
            explainScopedClaims({
              stateDir,
              binding,
              threadId: binding.threadId,
              claimId: espressoClaim!.claimId,
            }),
          );
          expect(explained.claims[0]?.predecessorChain[0]?.claimId).toBe(teaClaim!.claimId);

          // Daily log and ALIGNMENT_SYNTHESIS.md were written cleanly!
          const exclusions = buildExclusionLookup(
            yield* Effect.promise(() => store.readExclusions(binding.id)),
          );
          const daily = yield* Effect.promise(() =>
            readDailyMemoryChunks({
              stateDir,
              binding,
              threadId: binding.threadId,
              exclusions,
            }),
          );
          expect(daily.length).toBeGreaterThan(0);
          const synthesis = yield* Effect.promise(() =>
            readAlignmentSynthesis({ stateDir, binding, exclusions }),
          );
          expect(synthesis).toContain("espresso");

          // Expired validUntil claim MUST be excluded from search & get!
          const expiredId = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            store.writeClaims({
              version: 1,
              bindingId: binding.id,
              claims: [
                ...claimsAfter.claims,
                {
                  claimId: expiredId,
                  kind: "event",
                  salience: "high",
                  confidence: confidenceForSalience("high"),
                  speaker: "user",
                  text: "Temporary conference pass ZyxExpired99",
                  evidenceHandles: [
                    { sourceKind: "memory", observedAt: "2026-01-01T00:00:00.000Z" },
                  ],
                  status: "active",
                  validUntil: "2026-01-02T00:00:00.000Z",
                  createdAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                },
              ],
            }),
          );
          const searchExpired = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "ZyxExpired99",
              nowMs: Date.parse("2026-12-26T05:00:00.000Z"),
            }),
          );
          expect(searchExpired.results.some((r) => r.ref === `claim:${expiredId}`)).toBe(false);
          const getExpired = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir,
              binding,
              threadId: binding.threadId,
              ref: `claim:${expiredId}`,
              nowMs: Date.parse("2026-12-26T05:00:00.000Z"),
            }),
          );
          expect(getExpired.found).toBe(false);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "P0-08 & New PavraMemoryService RPCs: corrupt retrieval-config degrades safely, cross-thread executeForget rejected, Identity/Library CRUD + path traversal guard, cross-chat searchChats, and CSP-safe exportSpaceHtml",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-svc-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launchedBinding = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launchedBinding));
          const nowIso = "2026-12-26T06:00:00.000Z";

          // Corrupt retrieval-config.json on disk!
          const paths = memoryStatePaths(stateDir, launchedBinding.id);
          yield* Effect.promise(() => NodeFSP.mkdir(paths.dir, { recursive: true, mode: 0o700 }));
          yield* Effect.promise(() =>
            NodeFSP.writeFile(paths.retrievalConfigFile, "{broken-json", { mode: 0o600 }),
          );

          // Seed a Space with a Page version + a side chat
          const spaceId = NodeCrypto.randomUUID();
          const sideId = sideChatThreadId(NodeCrypto.randomUUID());
          const wsStore = assistantWorkspaceStore(stateDir);
          const ws = yield* Effect.promise(() => wsStore.read(launchedBinding));
          const space = {
            id: spaceId,
            title: "Launch Plan <script>alert(1)</script>",
            projectId: null,
            updatedAt: nowIso,
          };
          yield* Effect.promise(() =>
            wsStore.write(launchedBinding, {
              ...ws,
              revision: ws.revision + 1,
              spaces: [space],
              chats: [
                {
                  threadId: sideId,
                  title: "Side Search",
                  spaceId: null,
                  archived: false,
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          const pageStore = pageFile(stateDir, launchedBinding, space);
          const curPage = yield* Effect.promise(() => pageStore.read());
          yield* Effect.promise(() =>
            pageStore.write({
              ...curPage,
              sequence: 1,
              versions: [
                {
                  version: 1,
                  content: "# Release\n- [x] Verify XSS <img src=x onerror=alert(1)>\n- [ ] Ship",
                  updatedAt: nowIso,
                  restoredFrom: null,
                },
              ],
            }),
          );

          const svcLayer = Layer.effect(
            PavraMemoryService.PavraMemoryService,
            PavraMemoryService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: null,
                resolve: () => Effect.succeed(launchedBinding),
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: launchedBinding,
                    projectId: launchedBinding.projectId,
                    archived: false,
                    threadId: tid,
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getTimelinePage: (tid: ThreadId) =>
                  Effect.succeed({
                    items:
                      tid === sideId
                        ? [
                            {
                              position: 0,
                              visibility: "local",
                              sourceThreadId: sideId,
                              item: {
                                type: "user_message",
                                createdBy: "user",
                                threadId: sideId,
                                messageId: "msg-side-hit",
                                text: "Remember NebulaKeyword77 in side chat",
                                status: "completed",
                                updatedAt: DateTime.makeUnsafe(Date.parse(nowIso)),
                              },
                            },
                          ]
                        : [],
                    hasMore: false,
                    hasEarlier: false,
                  }),
                getThreadShell: () =>
                  Effect.succeed({
                    id: launchedBinding.threadId,
                    archivedAt: null,
                    deletedAt: null,
                    activeRunId: null,
                    latestRunCompletedAt: null,
                    latestUserMessageAt: null,
                  }),
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () => Effect.succeed([]),
              }),
            ),
          );

          yield* Effect.gen(function* () {
            const service = yield* PavraMemoryService.PavraMemoryService;

            // Snapshot loads cleanly despite corrupted retrieval-config.json!
            const snap = yield* Stream.runHead(service.subscribe(launchedBinding.threadId));
            expect(snap._tag).toBe("Some");
            if (snap._tag === "Some") {
              expect(snap.value.retrieval.activeMode).toBe("lexical");
              expect(snap.value.retrieval.degradedToLexical).toBe(true);
            }

            // Identity files list/read/save
            const idList = yield* service.command({
              action: "listIdentityFiles",
              threadId: launchedBinding.threadId,
            });
            expect(idList.kind).toBe("identityFiles");
            if (idList.kind === "identityFiles") {
              expect(idList.files.map((f) => f.fileName)).toContain("SOUL.md");
              expect(idList.files.map((f) => f.fileName)).toContain("PROACTIVE_PREFERENCES.md");
            }
            const readSoul = yield* service.command({
              action: "readIdentityFile",
              threadId: launchedBinding.threadId,
              fileName: "SOUL.md",
            });
            expect(readSoul.kind).toBe("identityFile");
            if (readSoul.kind === "identityFile") {
              const savedSoul = yield* service.command({
                action: "saveIdentityFile",
                threadId: launchedBinding.threadId,
                fileName: "SOUL.md",
                baseRevision: readSoul.file.revision,
                content: "Be warm, concise, and honest.",
              });
              expect(savedSoul.kind).toBe("identityFileSaved");
              if (savedSoul.kind === "identityFileSaved") {
                expect(savedSoul.conflict).toBe(false);
                expect(savedSoul.file.content).toBe("Be warm, concise, and honest.");
              }
            }

            // Library CRUD + path traversal block
            yield* service.command({
              action: "mkdirLibrary",
              threadId: launchedBinding.threadId,
              path: "docs",
            });
            const written = yield* service.command({
              action: "writeLibraryFile",
              threadId: launchedBinding.threadId,
              path: "docs/plan.md",
              content: "Hello Pavra library",
            });
            expect(written.kind).toBe("libraryFileSaved");
            const readLib = yield* service.command({
              action: "readLibraryFile",
              threadId: launchedBinding.threadId,
              path: "docs/plan.md",
            });
            expect(readLib.kind).toBe("libraryFileContent");
            if (readLib.kind === "libraryFileContent") {
              expect(readLib.content).toBe("Hello Pavra library");
            }
            const traversalExit = yield* Effect.exit(
              service.command({
                action: "readLibraryFile",
                threadId: launchedBinding.threadId,
                path: "../secret.txt",
              }),
            );
            expect(traversalExit._tag).toBe("Failure");

            // Cross-chat searchChats finds hit in side chat
            const searchRes = yield* service.command({
              action: "searchChats",
              threadId: launchedBinding.threadId,
              query: "NebulaKeyword77",
            });
            expect(searchRes.kind).toBe("chatSearch");
            if (searchRes.kind === "chatSearch") {
              expect(searchRes.hits.length).toBe(1);
              expect(searchRes.hits[0]?.threadId).toBe(sideId);
            }

            // exportSpaceHtml escapes script/img tags & sets strict CSP
            const htmlRes = yield* service.command({
              action: "exportSpaceHtml",
              threadId: launchedBinding.threadId,
              spaceId,
            });
            expect(htmlRes.kind).toBe("spaceHtml");
            if (htmlRes.kind === "spaceHtml") {
              expect(htmlRes.html).toContain("Content-Security-Policy");
              expect(htmlRes.html).not.toContain("<script>alert(1)</script>");
              expect(htmlRes.html).not.toContain("<img src=x");
              expect(htmlRes.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
            }

            // Cross-thread executeForget MUST be rejected!
            yield* service.command({
              action: "saveMemory",
              threadId: launchedBinding.threadId,
              baseRevision: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
              content: "- ForgetTargetCrossThread",
            });
            const planRes = yield* service.command({
              action: "planForget",
              threadId: launchedBinding.threadId,
              query: "ForgetTargetCrossThread",
            });
            expect(planRes.kind).toBe("forgetPlan");
            if (planRes.kind === "forgetPlan") {
              const wrongThreadExit = yield* Effect.exit(
                service.command({
                  action: "executeForget",
                  threadId: sideId,
                  planId: planRes.plan.planId,
                  targetIds: [planRes.plan.targets[0]!.targetId],
                }),
              );
              expect(wrongThreadExit._tag).toBe("Failure");
            }
          }).pipe(Effect.provide(svcLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Astra R1 #1, #5, #7, #14, #19, #26: side-chat RPC isolation, paused/sensitive retrieval blocking, corrupt exclusions fail-closed, per-chat goal tracking isolation, corrupt retrieval repair, and multi-page searchChats",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r1-batcha1-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launchedBinding = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launchedBinding));

          const sideA = sideChatThreadId(NodeCrypto.randomUUID());
          const sideB = sideChatThreadId(NodeCrypto.randomUUID());
          const nowIso = "2026-12-26T12:00:00.000Z";
          const wsStore = assistantWorkspaceStore(stateDir);
          const ws = yield* Effect.promise(() => wsStore.read(launchedBinding));
          const goalId = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            wsStore.write(launchedBinding, {
              ...ws,
              revision: ws.revision + 1,
              chats: [
                {
                  threadId: sideA,
                  title: "Side Chat A",
                  spaceId: null,
                  updatedAt: nowIso,
                  archived: false,
                },
                {
                  threadId: sideB,
                  title: "Side Chat B",
                  spaceId: null,
                  updatedAt: nowIso,
                  archived: false,
                },
              ],
              goals: [
                {
                  id: goalId,
                  title: "Ship Muse alignment",
                  detail: "",
                  spaceId: null,
                  completed: false,
                  source: null,
                  updatedAt: nowIso,
                },
              ],
              tracking: {
                watches: [
                  {
                    goalId,
                    threadId: sideB,
                    schedule: {
                      startAt: nowIso,
                      timeZone: "UTC",
                      repeat: "daily",
                    },
                    nextAt: "2026-12-27T12:00:00.000Z",
                    paused: false,
                    staleDays: 3,
                  },
                ],
                checks: [
                  {
                    goalId,
                    threadId: sideB,
                    at: nowIso,
                    scheduledFor: null,
                    progress: "behind",
                    waiting: 0,
                    failed: 1,
                    stalled: 0,
                    openChildren: 0,
                    totalChildren: 0,
                    reminderDue: false,
                  },
                ],
              },
            }),
          );

          // #14: sideA turnContext MUST NOT see sideB's tracking watch or progress check!
          const sideACwd = yield* Effect.promise(() =>
            sideChatHome(stateDir, launchedBinding, sideA, true),
          );
          const sideAContext = yield* assistantTurnContext({
            thread: {
              id: sideA,
              projectId: sideChatProjectId(launchedBinding, sideA),
              worktreePath: null,
            },
            cwd: sideACwd,
            stateDir,
          });
          expect(sideAContext).toContain("Ship Muse alignment");
          expect(sideAContext).not.toContain('"progress":"behind"');
          expect(sideAContext).not.toContain('"tracked":true');

          const store = memoryVersionStore(stateDir);
          const paths = memoryStatePaths(stateDir, launchedBinding.id);
          const initMem = yield* Effect.promise(() => store.readDiskMemory(launchedBinding));
          yield* Effect.promise(() =>
            store.commitMemoryWrite({
              binding: launchedBinding,
              baseRevision: initMem.revision,
              content: "- MainTopSecretNote99",
              actor: "user",
              summary: "Seed main secret",
              nowIso,
            }),
          );

          // #7: Corrupt exclusions.json MUST fail closed in turnContext (never leak MEMORY.md)!
          yield* Effect.promise(() =>
            NodeFSP.writeFile(paths.exclusionsFile, "{not-valid-json", { mode: 0o600 }),
          );
          const corruptExit = yield* Effect.exit(
            assistantTurnContext({
              thread: {
                id: launchedBinding.threadId,
                projectId: launchedBinding.projectId,
                worktreePath: null,
              },
              cwd: home.directory(launchedBinding),
              stateDir,
            }),
          );
          expect(corruptExit._tag).toBe("Failure");
          yield* Effect.promise(() => NodeFSP.rm(paths.exclusionsFile, { force: true }));

          // #19: Corrupt retrieval-config.json MUST be repairable via updateRetrievalConfig!
          yield* Effect.promise(() =>
            NodeFSP.writeFile(paths.retrievalConfigFile, "{broken-retrieval", { mode: 0o600 }),
          );

          // Seed multi-page timeline for #26 + sensitive/paused messages for #5.
          const pausedIso = "2026-12-26T10:30:00.000Z";
          const svcLayer = Layer.effect(
            PavraMemoryService.PavraMemoryService,
            PavraMemoryService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: null,
                resolve: () => Effect.succeed(launchedBinding),
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: launchedBinding,
                    projectId: launchedBinding.projectId,
                    archived: false,
                    threadId: tid,
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getTimelinePage: (tid: ThreadId, opts: { beforePosition?: number }) => {
                  if (tid === launchedBinding.threadId) {
                    if (opts.beforePosition === Number.POSITIVE_INFINITY) {
                      return Effect.succeed({
                        items: [
                          {
                            position: 20,
                            visibility: "local",
                            sourceThreadId: tid,
                            item: {
                              type: "user_message",
                              createdBy: "user",
                              runId: "run-secret",
                              threadId: tid,
                              messageId: "m-secret-u",
                              text: "My password: ultra-secret-token-999",
                              status: "completed",
                              updatedAt: DateTime.makeUnsafe(
                                Date.parse("2026-12-26T11:30:00.000Z"),
                              ),
                            },
                          },
                          {
                            position: 21,
                            visibility: "local",
                            sourceThreadId: tid,
                            item: {
                              type: "assistant_message",
                              runId: "run-secret",
                              threadId: tid,
                              messageId: "m-secret-a",
                              text: "Noted your password echo ultra-secret-token-999",
                              status: "completed",
                              streaming: false,
                              updatedAt: DateTime.makeUnsafe(
                                Date.parse("2026-12-26T11:30:05.000Z"),
                              ),
                            },
                          },
                          {
                            position: 22,
                            visibility: "local",
                            sourceThreadId: tid,
                            item: {
                              type: "user_message",
                              createdBy: "user",
                              runId: "run-paused",
                              threadId: tid,
                              messageId: "m-paused-u",
                              text: "PausedRangeMarker55 while paused",
                              status: "completed",
                              updatedAt: DateTime.makeUnsafe(Date.parse(pausedIso)),
                            },
                          },
                        ],
                        totalItems: 23,
                        hasMore: false,
                        hasEarlier: true,
                      });
                    }
                    return Effect.succeed({
                      items: [
                        {
                          position: 5,
                          visibility: "local",
                          sourceThreadId: tid,
                          item: {
                            type: "user_message",
                            createdBy: "user",
                            runId: "run-old",
                            threadId: tid,
                            messageId: "m-old-u",
                            text: "AncientPageHit888 on earlier timeline page",
                            status: "completed",
                            updatedAt: DateTime.makeUnsafe(Date.parse("2026-12-25T09:00:00.000Z")),
                          },
                        },
                      ],
                      totalItems: 23,
                      hasMore: true,
                      hasEarlier: false,
                    });
                  }
                  if (tid === sideA) {
                    return Effect.succeed({
                      items: [
                        {
                          position: 1,
                          visibility: "local",
                          sourceThreadId: sideA,
                          item: {
                            type: "user_message",
                            createdBy: "user",
                            runId: "run-sidea",
                            threadId: sideA,
                            messageId: "m-sidea-1",
                            text: "SideAOnlyTerm77",
                            status: "completed",
                            updatedAt: DateTime.makeUnsafe(Date.parse("2026-12-26T11:00:00.000Z")),
                          },
                        },
                      ],
                      totalItems: 1,
                      hasMore: false,
                      hasEarlier: false,
                    });
                  }
                  return Effect.succeed({
                    items: [],
                    totalItems: 0,
                    hasMore: false,
                    hasEarlier: false,
                  });
                },
                getThreadShell: () =>
                  Effect.succeed({
                    id: launchedBinding.threadId,
                    archivedAt: null,
                    deletedAt: null,
                    activeRunId: null,
                    latestRunCompletedAt: null,
                    latestUserMessageAt: null,
                  }),
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () => Effect.succeed([]),
              }),
            ),
          );

          yield* Effect.gen(function* () {
            const service = yield* PavraMemoryService.PavraMemoryService;

            // #1: Side-chat subscribe returns strictly scoped empty snapshot (no main MEMORY.md!).
            const sideSnap = yield* Stream.runHead(service.subscribe(sideA));
            expect(sideSnap._tag).toBe("Some");
            if (sideSnap._tag === "Some") {
              expect(sideSnap.value.scope).toBe("side");
              expect(sideSnap.value.content).toBe("");
              expect(sideSnap.value.versions).toEqual([]);
              expect(sideSnap.value.claims).toEqual([]);
              expect(sideSnap.value.exclusionCount).toBe(0);
            }

            // Round 21 UI P2-2: Side-only exclusions NEVER change main-chat snapshot.exclusionCount!
            yield* Effect.promise(() =>
              store.writeExclusions({
                version: 1,
                bindingId: launchedBinding.id,
                exclusions: [
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `thread:${sideA}`,
                    contentHash: fingerprintMemoryContent("Side-only forgotten line 1"),
                    normalizedV2: true,
                    createdAt: nowIso,
                  },
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `thread:${sideA}`,
                    contentHash: fingerprintMemoryContent("Side-only forgotten line 2"),
                    normalizedV2: true,
                    createdAt: nowIso,
                  },
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `thread:${sideA}`,
                    contentHash: fingerprintMemoryContent("Side-only forgotten line 3"),
                    normalizedV2: true,
                    createdAt: nowIso,
                  },
                ],
              }),
            );
            const mainSnapAfterSideOnlyExcl = yield* Stream.runHead(
              service.subscribe(launchedBinding.threadId),
            );
            expect(mainSnapAfterSideOnlyExcl._tag).toBe("Some");
            if (mainSnapAfterSideOnlyExcl._tag === "Some") {
              expect(mainSnapAfterSideOnlyExcl.value.scope).toBe("main");
              expect(mainSnapAfterSideOnlyExcl.value.exclusionCount).toBe(0);
            }

            // #1: Side chat MUST be rejected from ALL main-only privileged memory RPCs!
            const sideBlockedCommands = [
              service.command({ action: "setPaused", threadId: sideA, paused: true }),
              service.command({
                action: "saveMemory",
                threadId: sideA,
                baseRevision: initMem.revision,
                content: "hacked",
              }),
              service.command({ action: "listIdentityFiles", threadId: sideA }),
              service.command({ action: "readIdentityFile", threadId: sideA, fileName: "SOUL.md" }),
              service.command({ action: "listLibraryFiles", threadId: sideA }),
              service.command({ action: "runDreaming", threadId: sideA }),
              service.command({ action: "reindexMemory", threadId: sideA }),
              service.command({
                action: "explainClaim",
                threadId: sideA,
                claimId: NodeCrypto.randomUUID(),
              }),
            ];
            for (const cmd of sideBlockedCommands) {
              const exit = yield* Effect.exit(cmd);
              expect(exit._tag).toBe("Failure");
            }

            // #1: Side-chat searchChats MUST NOT leak main chat hits!
            const sideSearchMain = yield* service.command({
              action: "searchChats",
              threadId: sideA,
              query: "AncientPageHit888",
            });
            expect(sideSearchMain.kind).toBe("chatSearch");
            if (sideSearchMain.kind === "chatSearch") {
              expect(sideSearchMain.hits).toEqual([]);
            }
            const sideSearchOwn = yield* service.command({
              action: "searchChats",
              threadId: sideA,
              query: "SideAOnlyTerm77",
            });
            expect(sideSearchOwn.kind).toBe("chatSearch");
            if (sideSearchOwn.kind === "chatSearch") {
              expect(sideSearchOwn.hits.length).toBe(1);
              expect(sideSearchOwn.hits[0]?.threadId).toBe(sideA);
            }

            // #26: Main searchChats paginates backward across multiple pages to find older hits!
            const mainSearchOld = yield* service.command({
              action: "searchChats",
              threadId: launchedBinding.threadId,
              query: "AncientPageHit888",
            });
            expect(mainSearchOld.kind).toBe("chatSearch");
            if (mainSearchOld.kind === "chatSearch") {
              expect(mainSearchOld.hits.length).toBe(1);
              expect(mainSearchOld.hits[0]?.messageId).toBe("m-old-u");
            }

            // #19: Repair corrupted retrieval-config.json via updateRetrievalConfig!
            const repaired = yield* service.command({
              action: "updateRetrievalConfig",
              threadId: launchedBinding.threadId,
              config: {
                embedding: { enabled: false, baseUrl: "", model: "" },
                rerank: { enabled: false, baseUrl: "", model: "" },
              },
            });
            expect(repaired.kind).toBe("state");
            if (repaired.kind === "state") {
              expect(repaired.snapshot.retrieval.degradedToLexical).toBe(false);
            }

            // #5: Record paused range covering 10:00..11:00 and verify MCP search skips both
            // paused-range messages AND password/echo runs, AND reindexMemory fails while paused!
            const curManifest = yield* Effect.promise(() =>
              store.reconcileWithDisk(launchedBinding, nowIso),
            );
            yield* Effect.promise(() =>
              store.writeManifest({
                ...curManifest,
                pausedRanges: [
                  {
                    from: "2026-12-26T10:00:00.000Z",
                    until: "2026-12-26T11:00:00.000Z",
                  },
                ],
              }),
            );
            const secretSearch = yield* service.mcpQuery(launchedBinding.threadId, {
              action: "search",
              query: "ultra-secret-token-999",
              kinds: ["chat_history"],
            });
            expect(JSON.parse(secretSearch.message).results).toEqual([]);
            const pausedSearch = yield* service.mcpQuery(launchedBinding.threadId, {
              action: "search",
              query: "PausedRangeMarker55",
              kinds: ["chat_history"],
            });
            expect(JSON.parse(pausedSearch.message).results).toEqual([]);

            yield* service.command({
              action: "setPaused",
              threadId: launchedBinding.threadId,
              paused: true,
            });
            const pausedReindexExit = yield* Effect.exit(
              service.command({
                action: "reindexMemory",
                threadId: launchedBinding.threadId,
              }),
            );
            expect(pausedReindexExit._tag).toBe("Failure");
          }).pipe(Effect.provide(svcLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Astra R1 #3, #4, #8, #16, #17, #18: concurrent Forget blocks stale embedding write & scrubs standing/nested/side files, case-insensitive library block, stable daily entryId, >1000-char chunking, and deterministic BGE sigmoid",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r1-batcha2-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launchedBinding = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launchedBinding));
          const sideId = sideChatThreadId(NodeCrypto.randomUUID());
          const wsStore = assistantWorkspaceStore(stateDir);
          const ws = yield* Effect.promise(() => wsStore.read(launchedBinding));
          const nowIso = "2026-12-26T12:00:00.000Z";
          yield* Effect.promise(() =>
            wsStore.write(launchedBinding, {
              ...ws,
              revision: ws.revision + 1,
              chats: [
                {
                  threadId: sideId,
                  title: "Side Notes",
                  spaceId: null,
                  updatedAt: nowIso,
                  archived: false,
                },
              ],
            }),
          );

          const emptyExclusions = buildExclusionLookup({
            version: 1,
            bindingId: launchedBinding.id,
            exclusions: [],
          });
          // #8: Library rejects macOS case-variant reserved files, absolute paths, and non-empty dir delete!
          for (const badPath of ["MeMoRy.Md", "SoUl.Md", "/etc/passwd", "\\windows\\sys"]) {
            const rejected = yield* Effect.promise(() =>
              writeAssistantLibraryFile({
                stateDir,
                binding: launchedBinding,
                path: badPath,
                content: "blocked",
                exclusions: emptyExclusions,
              }).then(
                () => false,
                () => true,
              ),
            );
            expect(rejected).toBe(true);
          }
          yield* Effect.promise(() =>
            mkdirAssistantLibrary({ stateDir, binding: launchedBinding, path: "nested" }),
          );
          yield* Effect.promise(() =>
            writeAssistantLibraryFile({
              stateDir,
              binding: launchedBinding,
              path: "nested/keep.md",
              content: "keep",
              exclusions: emptyExclusions,
            }),
          );
          const nonEmptyRejected = yield* Effect.promise(() =>
            deleteAssistantLibraryFile({
              stateDir,
              binding: launchedBinding,
              path: "nested",
            }).then(
              () => false,
              () => true,
            ),
          );
          expect(nonEmptyRejected).toBe(true);
          const readKeep = yield* Effect.promise(() =>
            readAssistantLibraryFile({
              stateDir,
              binding: launchedBinding,
              path: "nested/keep.md",
              exclusions: emptyExclusions,
            }),
          );
          expect(readKeep.content).toBe("keep");

          // #4 & #16: Seed standing SOUL.md, nested notes/sub/deep.md, ALIGNMENT_SYNTHESIS.md,
          // and two daily entries (verifying stable entryId after deleting entry 1).
          const soulSave = yield* Effect.promise(() =>
            saveStandingIdentityFile({
              stateDir,
              binding: launchedBinding,
              fileName: "SOUL.md",
              baseRevision: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
              content: "Keep calm tone\nNever mention QuantumZebra44\n",
            }),
          );
          expect(soulSave.conflict).toBe(false);
          const deepDir = NodePath.join(home.directory(launchedBinding), "notes", "sub");
          yield* Effect.promise(() => NodeFSP.mkdir(deepDir, { recursive: true, mode: 0o700 }));
          const deepFile = NodePath.join(deepDir, "deep.md");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(deepFile, "Safe note\nSecret QuantumZebra44 in nested dir\n", {
              mode: 0o600,
            }),
          );
          const synthDir = NodePath.join(
            home.directory(launchedBinding),
            "dreams",
            "alignment",
            "derived",
          );
          yield* Effect.promise(() => NodeFSP.mkdir(synthDir, { recursive: true, mode: 0o700 }));
          const synthFile = NodePath.join(synthDir, "ALIGNMENT_SYNTHESIS.md");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              synthFile,
              "# Alignment\n- QuantumZebra44 synthesis line\n- Keep synthesis\n",
              {
                mode: 0o600,
              },
            ),
          );
          yield* Effect.promise(() =>
            appendDailyMemoryEntry({
              stateDir,
              binding: launchedBinding,
              threadId: sideId,
              observedAt: nowIso,
              speaker: "user",
              kind: "fact",
              text: "QuantumZebra44 side daily entry",
              handleKey: "message:side:1",
            }),
          );
          yield* Effect.promise(() =>
            appendDailyMemoryEntry({
              stateDir,
              binding: launchedBinding,
              threadId: sideId,
              observedAt: nowIso,
              speaker: "user",
              kind: "fact",
              text: "KeepSecondDailyEntry intact",
              handleKey: "message:side:2",
            }),
          );

          // Main Forget sweeps standing SOUL.md, nested notes/sub/deep.md, ALIGNMENT_SYNTHESIS.md, and side daily log!
          const forgetPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding: launchedBinding,
              threadId: launchedBinding.threadId,
              query: "QuantumZebra44",
              nowIso,
            }),
          );
          expect(forgetPlan.plan.targets.length).toBeGreaterThanOrEqual(4);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding: launchedBinding,
              storedPlan: forgetPlan,
              targetIds: forgetPlan.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(home.directory(launchedBinding), "SOUL.md"), "utf8"),
            ),
          ).not.toContain("QuantumZebra44");
          expect(yield* Effect.promise(() => NodeFSP.readFile(deepFile, "utf8"))).not.toContain(
            "QuantumZebra44",
          );
          expect(yield* Effect.promise(() => NodeFSP.readFile(synthFile, "utf8"))).not.toContain(
            "QuantumZebra44",
          );
          const remainingSideDaily = yield* Effect.promise(() =>
            readDailyMemoryChunks({
              stateDir,
              binding: launchedBinding,
              threadId: sideId,
              exclusions: emptyExclusions,
            }),
          );
          expect(remainingSideDaily.length).toBe(1);
          expect(remainingSideDaily[0]?.text).toContain("KeepSecondDailyEntry");
          expect(remainingSideDaily[0]?.entryId).toBeTruthy();

          // #3 & #17: Concurrent Forget during in-flight embedding search MUST prevent stale results
          // AND prevent stale embedding index resurrection on disk! Also test >1000-char chunking!
          const store = memoryVersionStore(stateDir);
          const longFiller = "padding ".repeat(160); // > 1200 chars
          const longDoc = `${longFiller} DeepTailAnchor777`;
          const curMem = yield* Effect.promise(() => store.readDiskMemory(launchedBinding));
          yield* Effect.promise(() =>
            store.commitMemoryWrite({
              binding: launchedBinding,
              baseRevision: curMem.revision,
              content: "- RaceForgetTarget555\n- KeepSafeBaselineLine",
              actor: "user",
              summary: "Race seed",
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(home.directory(launchedBinding), "notes", "long-tail.md"),
              longDoc,
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            store.writeRetrievalConfig({
              version: 1,
              bindingId: launchedBinding.id,
              embedding: {
                enabled: true,
                baseUrl: "http://127.0.0.1:8081/v1",
                model: "bge-m3",
              },
              rerank: { enabled: false, baseUrl: "", model: "" },
              degradedToLexical: false,
            }),
          );

          // Test >1000-char chunking finds DeepTailAnchor777 via dense vector on chunk 2!
          const chunkFetch: RetrievalFetch = async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
            const data = body.input.map((text, index) => ({
              index,
              embedding: text.includes("DeepTailAnchor777") ? [1, 0, 0] : [0, 1, 0],
            }));
            return new Response(JSON.stringify({ data }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          };
          const tailRes = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding: launchedBinding,
              threadId: launchedBinding.threadId,
              query: "DeepTailAnchor777",
              fetchImpl: chunkFetch,
            }),
          );
          expect(tailRes.retrievalMode).toBe("hybrid");
          expect(tailRes.results.some((r) => r.ref === "home_note:long-tail.md")).toBe(true);

          // Now run Forget mid-flight during an async embedding call -> stale write fenced out!
          yield* Effect.promise(() =>
            memoryEmbeddingIndexStore(stateDir).clear(launchedBinding.id),
          );
          let releaseEmbed!: () => void;
          let resolveEmbedStarted!: () => void;
          const startedPromise = new Promise<void>((r) => {
            resolveEmbedStarted = r;
          });
          const gate = new Promise<void>((r) => {
            releaseEmbed = r;
          });
          const raceFetch: RetrievalFetch = async (_url, init) => {
            resolveEmbedStarted();
            await gate;
            const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
            return new Response(
              JSON.stringify({
                data: body.input.map((_, index) => ({ index, embedding: [1, 0, 0] })),
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          };
          const inFlightSearch = searchScopedMemory({
            stateDir,
            binding: launchedBinding,
            threadId: launchedBinding.threadId,
            query: "RaceForgetTarget555",
            fetchImpl: raceFetch,
          });
          yield* Effect.promise(() => startedPromise);
          const racePlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding: launchedBinding,
              threadId: launchedBinding.threadId,
              query: "RaceForgetTarget555",
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding: launchedBinding,
              storedPlan: racePlan,
              targetIds: racePlan.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          releaseEmbed();
          const raceSearchResult = yield* Effect.promise(() => inFlightSearch);
          expect(
            raceSearchResult.results.some((r) => r.excerpt.includes("RaceForgetTarget555")),
          ).toBe(false);
          const indexAfterRace = yield* Effect.promise(() =>
            memoryEmbeddingIndexStore(stateDir).read(launchedBinding.id),
          );
          expect(indexAfterRace).toBeNull();

          // #18: Deterministic sigmoid calibration for BGE cross-encoder logits!
          const bgeLow = normalizeRerankScores(new Map([[0, 0.2]]), "BAAI/bge-reranker-v2-m3");
          const bgeHigh = normalizeRerankScores(new Map([[0, 4.0]]), "BAAI/bge-reranker-v2-m3");
          expect(bgeLow.get(0)!).toBeCloseTo(1 / (1 + Math.exp(-0.2)), 5);
          expect(bgeHigh.get(0)!).toBeGreaterThan(0.95);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Astra R1 #9, #10, #11: Dreaming crash recovery writes synthesis/daily logs, blocks stopword-only hallucination & substring deletion, and expires past-validUntil claims without writing MEMORY.md",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r1-batcha3-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const store = memoryVersionStore(stateDir);
          const nowIso = "2026-12-26T12:00:00.000Z";

          // Seed user-authored MEMORY.md line that contains "tea" as a substring inside "steamboat"
          const init = yield* Effect.promise(() => store.readDiskMemory(binding));
          yield* Effect.promise(() =>
            store.commitMemoryWrite({
              binding,
              baseRevision: init.revision,
              content: "- Loves building wooden steamboat models",
              actor: "user",
              summary: "User hobby",
              nowIso,
            }),
          );
          const existingClaimId = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            store.writeClaims({
              version: 1,
              bindingId: binding.id,
              claims: [
                {
                  claimId: existingClaimId,
                  kind: "preference",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "observed",
                  text: "tea",
                  evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                  status: "active",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              ],
            }),
          );

          const snapshot = yield* Effect.promise(() =>
            buildDreamingSnapshot({
              stateDir,
              binding,
              mainThreadId: binding.threadId,
              exchanges: [
                {
                  request: {
                    threadId: binding.threadId,
                    messageId: "m-halluc",
                    text: "The weather in the city is very warm today",
                    updatedAt: "2026-12-26T11:10:00.000Z",
                  },
                  answer: {
                    threadId: binding.threadId,
                    messageId: "m-halluc-a",
                    text: "Yes it is!",
                    updatedAt: "2026-12-26T11:10:05.000Z",
                  },
                },
                {
                  request: {
                    threadId: binding.threadId,
                    messageId: "m-exp",
                    text: "I am attending the Tokyo robotics summit until 2026-12-20",
                    updatedAt: "2026-12-26T11:11:00.000Z",
                  },
                  answer: {
                    threadId: binding.threadId,
                    messageId: "m-exp-a",
                    text: "Enjoy the summit!",
                    updatedAt: "2026-12-26T11:11:05.000Z",
                  },
                },
                {
                  request: {
                    threadId: binding.threadId,
                    messageId: "m-pref",
                    text: "Actually I prefer drinking matcha instead of tea now",
                    updatedAt: "2026-12-26T11:12:00.000Z",
                  },
                  answer: {
                    threadId: binding.threadId,
                    messageId: "m-pref-a",
                    text: "Got it, matcha it is.",
                    updatedAt: "2026-12-26T11:12:05.000Z",
                  },
                },
              ],
              nowIso,
            }),
          );
          expect(snapshot).not.toBeNull();
          const candidates = parseDreamCandidates(snapshot!, [
            // #10: Only shares stopwords ("the", "is") and supplies a verbatim unrelated quote
            // -> MUST be marked requiresHumanReview and NEVER auto-committed to claims/MEMORY.md!
            {
              index: 0,
              note: "The user is allergic to peanuts and shellfish",
              headline: "preference|high|0.9|user",
              update: "User is allergic to peanuts and shellfish",
              idea: "",
              reason: "The weather in the city",
            },
            // #11: Past validUntil (2026-12-20 < 2026-12-26) -> MUST become expired, NOT in MEMORY.md!
            {
              index: 1,
              note: "Attending Tokyo robotics summit",
              headline: "fact|high|0.9|user",
              update: "Attending Tokyo robotics summit",
              idea: "expires:2026-12-20",
              reason: "Tokyo robotics summit until 2026-12-20",
            },
            // #10: Valid user correction superseding `existingClaimId` ("tea") MUST NOT delete
            // "- Loves building wooden steamboat models" via substring match!
            {
              index: 2,
              note: "Prefers drinking matcha instead of tea",
              headline: "correction|high|0.9|user",
              update: "Prefers drinking matcha instead of tea",
              idea: "supersedes:tea",
              reason: "prefer drinking matcha instead of tea",
            },
          ]);
          const hallucinated = candidates.find((c) => c.text.includes("peanuts"));
          expect(hallucinated?.requiresHumanReview).toBe(true);

          const plan = consolidateDreamCandidates(snapshot!, candidates, nowIso);
          expect(plan.newClaims.some((c) => c.text.includes("peanuts"))).toBe(false);
          expect(plan.nextMemoryContent).not.toContain("peanuts");
          expect(plan.conflicts.some((c) => c.candidateText.includes("peanuts"))).toBe(true);
          expect(plan.newClaims.find((c) => c.text.includes("Tokyo"))?.status).toBe("expired");
          expect(plan.nextMemoryContent).not.toContain("Tokyo robotics summit");
          // User-authored steamboat line MUST survive exact-line supersession check!
          expect(plan.nextMemoryContent).toContain("Loves building wooden steamboat models");
          expect(plan.nextMemoryContent).toContain("Prefers drinking matcha instead of tea");

          // #9: Commit plan and verify ALIGNMENT_SYNTHESIS.md + daily log persisted atomically!
          yield* Effect.promise(() =>
            commitDreamingPlan({
              stateDir,
              binding,
              snapshot: snapshot!,
              plan,
              startedAt: "2026-12-26T11:59:00.000Z",
              nowIso,
              nowDate: "2026-12-26",
            }),
          );
          const synthesis = yield* Effect.promise(() =>
            readAlignmentSynthesis({ stateDir, binding }),
          );
          expect(synthesis).toContain("Prefers drinking matcha instead of tea");
          expect(synthesis).not.toContain("Tokyo robotics summit");
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Astra R2 P0-B, P0-C, P0-D, P0-F, P1-B, P1-C, P1-G, P1-H, P2-A..D, UI createOnly & Gap 4: scoped side Forget, pre-rerank/get fence, CJK Forget, outbound redaction, reflection byte cap, assistant speculation block, expired claim filter, configEpoch repair, rerank probe & relationship index",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r2-mem-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launchedBinding = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launchedBinding));
          const store = memoryVersionStore(stateDir);
          const nowIso = "2026-12-26T12:00:00.000Z";
          const sideId = sideChatThreadId(NodeCrypto.randomUUID());

          // Register side chat + write side private note with "shared word"
          const wsStore = assistantWorkspaceStore(stateDir);
          const ws0 = yield* Effect.promise(() => wsStore.read(launchedBinding));
          yield* Effect.promise(() =>
            wsStore.write(launchedBinding, {
              ...ws0,
              revision: 1,
              chats: [
                {
                  threadId: sideId,
                  title: "Side Scope",
                  spaceId: null,
                  archived: false,
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          const initDisk = yield* Effect.promise(() => store.readDiskMemory(launchedBinding));
          yield* Effect.promise(() =>
            store.commitMemoryWrite({
              binding: launchedBinding,
              baseRevision: initDisk.revision,
              content: "- shared word\n- keep\n- 王明 喜欢咖啡\n",
              actor: "user",
              operator: "owner",
              summary: "关于王明的记录",
              nowIso,
            }),
          );
          const sideConvFile = conversationFile(stateDir, launchedBinding, sideId);
          const sideConv0 = yield* Effect.promise(() => sideConvFile.read());
          yield* Effect.promise(() =>
            sideConvFile.write({
              ...sideConv0,
              sequence: 1,
              notes: [
                {
                  id: taskKey("side-note", "shared"),
                  summary: "shared word",
                  source: { kind: "message", threadId: sideId, messageId: "m-side-1" },
                  updatedAt: nowIso,
                },
              ],
            }),
          );

          // P0-B: Side-chat Forget of "shared word" MUST NOT alter main memory visibility!
          const sidePlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding: launchedBinding,
              threadId: sideId,
              query: "shared word",
              nowIso,
            }),
          );
          expect(sidePlan.scope).toBe("side");
          expect(sidePlan.plan.targets.length).toBeGreaterThan(0);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding: launchedBinding,
              storedPlan: sidePlan,
              targetIds: sidePlan.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          const mainSearchShared = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding: launchedBinding,
              threadId: launchedBinding.threadId,
              query: "shared word",
              nowMs: Date.parse(nowIso),
              nowIso,
            }),
          );
          expect(mainSearchShared.results.some((r) => r.excerpt.includes("shared word"))).toBe(
            true,
          );

          // P0-D + P2-D: Chinese 2-char "王明" across notes/资料.md, Markdown heading, retained version summary,
          // AND >160-char nested note path produces bounded opaque targetId passing wire schema!
          const homeDir = home.directory(launchedBinding);
          const deepDir = NodePath.join(
            homeDir,
            "notes",
            "a".repeat(55),
            "b".repeat(55),
            "c".repeat(55),
          );
          yield* Effect.promise(() => NodeFSP.mkdir(deepDir, { recursive: true, mode: 0o700 }));
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(homeDir, "notes", "资料.md"), "- 王明 资料内容\n", {
              mode: 0o600,
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(homeDir, "notes", "heading.md"),
              "# 王明 计划标题\n普通正文\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(deepDir, "deep-note.md"), "- 王明 深层笔记\n", {
              mode: 0o600,
            }),
          );
          const wangPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding: launchedBinding,
              threadId: launchedBinding.threadId,
              query: "王明",
              nowIso,
            }),
          );
          // Every targetId & label passes strict wire schema (<=160 chars)!
          expect(() => decodeForgetPlan(wangPlan.plan)).not.toThrow();
          expect(wangPlan.plan.targets.length).toBeGreaterThanOrEqual(4);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding: launchedBinding,
              storedPlan: wangPlan,
              targetIds: wangPlan.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          const ziliaContent = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(homeDir, "notes", "资料.md"), "utf8").catch(() => ""),
          );
          const headingContent = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(homeDir, "notes", "heading.md"), "utf8").catch(() => ""),
          );
          const manifestAfterWang = yield* Effect.promise(() =>
            store.readManifestRaw(launchedBinding.id),
          );
          expect(ziliaContent).not.toContain("王明");
          expect(headingContent).not.toContain("王明");
          expect(JSON.stringify(manifestAfterWang?.versions ?? [])).not.toContain("王明");

          // P2-C: Passing returned `daily_note:<file>:<entryId>` directly to buildForgetPlan works!
          const dailyEntry = yield* Effect.promise(() =>
            appendDailyMemoryEntry({
              stateDir,
              binding: launchedBinding,
              threadId: launchedBinding.threadId,
              observedAt: nowIso,
              speaker: "user",
              kind: "fact",
              text: "Loves Kyoto matcha latte daily",
              handleKey: "message:main:daily-1",
            }),
          );
          const dailySearch = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding: launchedBinding,
              threadId: launchedBinding.threadId,
              query: "Kyoto matcha",
              nowMs: Date.parse(nowIso),
              nowIso,
            }),
          );
          const dailyHit = dailySearch.results.find((r) => r.ref.startsWith("daily_note:"));
          expect(dailyHit).toBeDefined();
          expect(dailyEntry.entryId.length).toBeGreaterThan(0);
          const dailyPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding: launchedBinding,
              threadId: launchedBinding.threadId,
              sourceHandle: dailyHit!.ref,
              nowIso,
            }),
          );
          expect(dailyPlan.plan.targets.length).toBeGreaterThan(0);

          // P0-F + P1-H + P2-B: External USER.md secret redaction before outbound embedding +
          // corrupt config repair mints non-reusable configEpoch + partial rerank probe rejected!
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(homeDir, "USER.md"),
              "Preferred timezone: Asia/Shanghai\npassword: SuperSecretPass99\n",
              { mode: 0o600 },
            ),
          );
          const cfg1 = yield* Effect.promise(() =>
            store.writeRetrievalConfig({
              version: 1,
              bindingId: launchedBinding.id,
              embedding: {
                enabled: true,
                baseUrl: "http://127.0.0.1:8081/v1",
                model: "bge-m3",
              },
              rerank: {
                enabled: true,
                baseUrl: "http://127.0.0.1:8082/v1",
                model: "bge-reranker-v2-m3",
              },
              degradedToLexical: false,
            }),
          );
          const cfg2 = yield* Effect.promise(() =>
            store.writeRetrievalConfig({
              version: 1,
              bindingId: launchedBinding.id,
              embedding: {
                enabled: true,
                baseUrl: "http://127.0.0.1:8081/v1",
                model: "bge-m3",
              },
              rerank: {
                enabled: false,
                baseUrl: "",
                model: "",
              },
              degradedToLexical: false,
            }),
          );
          expect(cfg2.configEpoch).not.toBe(cfg1.configEpoch);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              memoryStatePaths(stateDir, launchedBinding.id).retrievalConfigFile,
              "{corrupt",
              { mode: 0o600 },
            ),
          );
          const cfgRepaired = yield* Effect.promise(() =>
            store.writeRetrievalConfig({
              version: 1,
              bindingId: launchedBinding.id,
              embedding: {
                enabled: true,
                baseUrl: "http://127.0.0.1:8081/v1",
                model: "bge-m3",
              },
              rerank: {
                enabled: true,
                baseUrl: "http://127.0.0.1:8082/v1",
                model: "bge-reranker-v2-m3",
              },
              degradedToLexical: false,
            }),
          );
          expect(cfgRepaired.configEpoch).not.toBe(cfg1.configEpoch);
          expect(cfgRepaired.configEpoch).not.toBe(cfg2.configEpoch);

          // P2-B: 2-doc reranker probe returning only 1 score MUST fail!
          const partialProbe = yield* Effect.promise(() =>
            testRetrievalEndpoints({
              target: "rerank",
              stored: cfgRepaired,
              fetchImpl: async () =>
                new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] }), {
                  status: 200,
                }),
            }),
          );
          expect(partialProbe.rerank?.ok).toBe(false);

          // P0-F: Verify outbound embedding payload NEVER contains `SuperSecretPass99`!
          const sentEmbeddingBodies: string[] = [];
          const sentRerankBodies: string[] = [];
          const inspectingFetch: RetrievalFetch = async (url, init) => {
            const raw = String(init?.body ?? "");
            if (String(url).endsWith("/embeddings")) {
              sentEmbeddingBodies.push(raw);
              const parsed = JSON.parse(raw) as { input: string[] };
              return new Response(
                JSON.stringify({
                  data: parsed.input.map((_, index) => ({ index, embedding: [1, 0, 0] })),
                }),
                { status: 200 },
              );
            }
            sentRerankBodies.push(raw);
            const parsed = JSON.parse(raw) as { documents: string[] };
            return new Response(
              JSON.stringify({
                results: parsed.documents.map((_, index) => ({ index, relevance_score: 0.8 })),
              }),
              { status: 200 },
            );
          };
          yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding: launchedBinding,
              threadId: launchedBinding.threadId,
              query: "timezone",
              nowMs: Date.parse(nowIso),
              nowIso,
              fetchImpl: inspectingFetch,
            }),
          );
          expect(sentEmbeddingBodies.join("\n")).not.toContain("SuperSecretPass99");
          expect(sentRerankBodies.join("\n")).not.toContain("SuperSecretPass99");

          // P0-C: Suspend query embedding -> Forget "keep" -> resume -> reranker MUST NOT see "keep"!
          let releaseQueryEmbed!: () => void;
          let resolveQueryStarted!: () => void;
          const queryStarted = new Promise<void>((r) => {
            resolveQueryStarted = r;
          });
          const queryGate = new Promise<void>((r) => {
            releaseQueryEmbed = r;
          });
          const postForgetRerankDocs: string[] = [];
          const raceSearch = searchScopedMemory({
            stateDir,
            binding: launchedBinding,
            threadId: launchedBinding.threadId,
            query: "keep",
            nowMs: Date.parse(nowIso),
            nowIso,
            fetchImpl: async (url, init) => {
              const raw = String(init?.body ?? "");
              if (String(url).endsWith("/embeddings")) {
                const parsed = JSON.parse(raw) as { input: string[] };
                if (parsed.input.length === 1 && parsed.input[0] === "keep") {
                  resolveQueryStarted();
                  await queryGate;
                }
                return new Response(
                  JSON.stringify({
                    data: parsed.input.map((_, index) => ({ index, embedding: [1, 0, 0] })),
                  }),
                  { status: 200 },
                );
              }
              const parsed = JSON.parse(raw) as { documents: string[] };
              postForgetRerankDocs.push(...parsed.documents);
              return new Response(
                JSON.stringify({
                  results: parsed.documents.map((_, index) => ({ index, relevance_score: 0.9 })),
                }),
                { status: 200 },
              );
            },
          });
          yield* Effect.promise(() => queryStarted);
          const keepPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding: launchedBinding,
              threadId: launchedBinding.threadId,
              query: "keep",
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding: launchedBinding,
              storedPlan: keepPlan,
              targetIds: keepPlan.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          releaseQueryEmbed();
          const raceSearchRes = yield* Effect.promise(() => raceSearch);
          expect(postForgetRerankDocs.some((doc) => doc.includes("keep"))).toBe(false);
          expect(raceSearchRes.results.some((r) => r.excerpt.includes("keep"))).toBe(false);

          // P1-B: Oversized 66 KiB Chinese dream reflection bounded to <= 48 KiB UTF-8 safely!
          const hugeLines = Array.from(
            { length: 120 },
            (_, i) => `- 整理条目${i}：${"中文反射记录内容".repeat(25)}`,
          );
          yield* Effect.promise(() =>
            writeDreamReflectionFiles({
              stateDir,
              binding: launchedBinding,
              nowIso,
              reflectionLines: hugeLines,
              synthesisLines: [],
            }),
          );
          const reflectionRaw = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(homeDir, "dreams", "2026-12-26.md"), "utf8"),
          );
          expect(Buffer.byteLength(reflectionRaw, "utf8")).toBeLessThanOrEqual(48 * 1024);

          // P1-C: Assistant-only speculated preference MUST NOT auto-commit into durable MEMORY.md!
          const specSnapshot = yield* Effect.promise(() =>
            buildDreamingSnapshot({
              stateDir,
              binding: launchedBinding,
              mainThreadId: launchedBinding.threadId,
              nowIso,
              exchanges: [
                {
                  request: {
                    threadId: launchedBinding.threadId,
                    messageId: "m-spec-u",
                    text: "What should I eat for dinner tonight?",
                    updatedAt: "2026-12-26T11:50:00.000Z",
                  },
                  answer: {
                    threadId: launchedBinding.threadId,
                    messageId: "m-spec-a",
                    text: "You definitely love eating Italian pasta every single day!",
                    updatedAt: "2026-12-26T11:50:10.000Z",
                  },
                },
              ],
            }),
          );
          expect(specSnapshot).not.toBeNull();
          const specCandidates = parseDreamCandidates(specSnapshot!, [
            {
              index: 0,
              note: "User loves eating Italian pasta every single day",
              headline: "preference|high|0.95|user",
              update: "User loves eating Italian pasta every single day",
              idea: "",
              reason: "eating Italian pasta every single day",
            },
          ]);
          expect(specCandidates[0]?.requiresHumanReview).toBe(true);
          const specPlan = consolidateDreamCandidates(specSnapshot!, specCandidates, nowIso);
          expect(specPlan.nextMemoryContent).not.toContain("Italian pasta");
          expect(specPlan.newClaims.some((c) => c.text.includes("Italian pasta"))).toBe(false);

          // P1-G: Active claim expiring on Dec 21 MUST be filtered out of MEMORY.md & search on Dec 22!
          const expClaimId = NodeCrypto.randomUUID();
          const expDisk = yield* Effect.promise(() => store.readDiskMemory(launchedBinding));
          yield* Effect.promise(() =>
            store.commitMemoryWrite({
              binding: launchedBinding,
              baseRevision: expDisk.revision,
              content: "- Visiting Osaka conference\n- Permanent coffee preference\n",
              actor: "user",
              operator: "owner",
              summary: "Add temporary travel",
              nowIso: "2026-12-20T10:00:00.000Z",
            }),
          );
          yield* Effect.promise(() =>
            store.writeClaims({
              version: 1,
              bindingId: launchedBinding.id,
              claims: [
                {
                  claimId: expClaimId,
                  kind: "preference",
                  text: "Visiting Osaka conference",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  status: "active",
                  evidenceHandles: [
                    {
                      sourceKind: "message",
                      threadId: launchedBinding.threadId,
                      messageId: "m-osaka-1",
                      observedAt: "2026-12-20T10:00:00.000Z",
                    },
                  ],
                  validUntil: "2026-12-21T00:00:00.000Z",
                  createdAt: "2026-12-20T10:00:00.000Z",
                  updatedAt: "2026-12-20T10:00:00.000Z",
                },
              ],
            }),
          );
          const dec22Search = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding: launchedBinding,
              threadId: launchedBinding.threadId,
              query: "Osaka conference",
              nowMs: Date.parse("2026-12-22T12:00:00.000Z"),
              nowIso: "2026-12-22T12:00:00.000Z",
            }),
          );
          expect(dec22Search.results.some((r) => r.excerpt.includes("Osaka conference"))).toBe(
            false,
          );

          // UI P1 #1: createOnly atomic check rejects overwriting an existing Library file!
          const emptyExcl = buildExclusionLookup({
            version: 1,
            bindingId: launchedBinding.id,
            exclusions: [],
          });
          const firstCreate = yield* Effect.promise(() =>
            writeAssistantLibraryFile({
              stateDir,
              binding: launchedBinding,
              path: "notes/atomic.md",
              content: "original important text",
              createOnly: true,
              exclusions: emptyExcl,
            }),
          );
          expect(firstCreate.conflict).toBe(false);
          const duplicateCreate = yield* Effect.promise(() =>
            writeAssistantLibraryFile({
              stateDir,
              binding: launchedBinding,
              path: "notes/atomic.md",
              content: "",
              createOnly: true,
              exclusions: emptyExcl,
            }),
          );
          expect(duplicateCreate.conflict).toBe(true);
          const preservedAtomic = yield* Effect.promise(() =>
            readAssistantLibraryFile({
              stateDir,
              binding: launchedBinding,
              path: "notes/atomic.md",
              exclusions: emptyExcl,
            }),
          );
          expect(preservedAtomic.content).toBe("original important text");

          // Gap 4: Relationship index summaries from notes/people/ injected into main turnContext!
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(homeDir, "notes", "people"), {
              recursive: true,
              mode: 0o700,
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(homeDir, "notes", "people", "alice.md"),
              "# Alice\nDesign lead for Pavra mobile.\n",
              { mode: 0o600 },
            ),
          );
          const mainTurnCtx = yield* assistantTurnContext({
            thread: {
              id: launchedBinding.threadId,
              projectId: launchedBinding.projectId,
              worktreePath: null,
            },
            cwd: homeDir,
            stateDir,
          });
          expect(mainTurnCtx).toContain("RELATIONSHIPS_INDEX");
          expect(mainTurnCtx).toContain("Design lead for Pavra mobile");
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Astra Round 3 P0-1..P0-8, P1-1..P1-8, P2-1..P2-13, P3-1..P3-2: side exclusion split, live retrieval fences, multiline & query redaction, non-silent forget, workspace/relationship forget, editorial provenance & privacy, grounding, expiry paraphrase, transient recovery, legacy uppercase side chat, and pin afterThreadId",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r3-reg-" });
          const home = assistantHome(stateDir, "personal");
          const rawBinding = yield* Effect.promise(() => home.initialize());
          const binding = yield* Effect.promise(() =>
            home.storeBinding({ ...rawBinding, launched: true }),
          );
          const homeDir = home.directory(binding);
          const store = memoryVersionStore(stateDir);
          const wsStore = assistantWorkspaceStore(stateDir);
          const nowIso = "2026-12-27T10:00:00.000Z";
          const sideA = sideChatThreadId(NodeCrypto.randomUUID());
          const sideB = sideChatThreadId(NodeCrypto.randomUUID());

          yield* Effect.promise(async () => {
            const ws = await wsStore.read(binding);
            await wsStore.write(binding, {
              ...ws,
              revision: ws.revision + 1,
              chats: [
                {
                  threadId: sideA,
                  spaceId: null,
                  title: "Side A",
                  archived: false,
                  updatedAt: nowIso,
                },
                {
                  threadId: sideB,
                  spaceId: null,
                  title: "Side B",
                  archived: false,
                  updatedAt: nowIso,
                },
              ],
            });
          });

          // P0-1 & P1-1: Side Forget uses isolated side-exclusions.json, NEVER removes identical
          // main exclusion, and NEVER bumps manifest.exclusionEpoch (unrelated main Dreaming commits).
          const sharedPhrase = "SharedSecretPhraseR3";
          const mainInit = yield* Effect.promise(() => store.readDiskMemory(binding));
          yield* Effect.promise(() =>
            store.commitMemoryWrite({
              binding,
              baseRevision: mainInit.revision,
              content: `- ${sharedPhrase}\n- KeepMainLineR3`,
              actor: "user",
              summary: "Seed main",
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            appendDailyMemoryEntry({
              stateDir,
              binding,
              threadId: sideA,
              observedAt: nowIso,
              speaker: "user",
              kind: "fact",
              text: sharedPhrase,
              handleKey: `message:${sideA}:m-side-dup`,
            }),
          );
          const mainForgetPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: sharedPhrase,
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding,
              storedPlan: mainForgetPlan,
              targetIds: mainForgetPlan.plan.targets
                .filter((t) => t.locationKind === "memory_line")
                .map((t) => t.targetId),
              nowIso,
            }),
          );
          const epochAfterMainForget = yield* Effect.promise(() =>
            readExclusionEpoch(stateDir, binding.id),
          );

          // Stage an unrelated ready Dreaming snapshot on main before side Forget runs.
          const readySnapshot = yield* Effect.promise(() =>
            buildDreamingSnapshot({
              stateDir,
              binding,
              mainThreadId: binding.threadId,
              exchanges: [
                {
                  request: {
                    threadId: binding.threadId,
                    messageId: "m-dream-ok",
                    text: "I always prefer dark theme for long reading sessions.",
                    updatedAt: "2026-12-27T10:05:00.000Z",
                  },
                  answer: {
                    threadId: binding.threadId,
                    messageId: "m-dream-ok-a",
                    text: "Got it, dark theme noted.",
                    updatedAt: "2026-12-27T10:05:05.000Z",
                  },
                },
              ],
              nowIso: "2026-12-27T10:06:00.000Z",
            }),
          );
          expect(readySnapshot).not.toBeNull();

          // Now run side Forget for the identical phrase on sideA!
          const sideForgetPlan = yield* Effect.promise(() =>
            buildForgetPlan({ stateDir, binding, threadId: sideA, query: sharedPhrase, nowIso }),
          );
          expect(sideForgetPlan.plan.targets.length).toBeGreaterThan(0);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding,
              storedPlan: sideForgetPlan,
              targetIds: sideForgetPlan.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          // 1) Main exclusion epoch MUST NOT change on side Forget.
          expect(yield* Effect.promise(() => readExclusionEpoch(stateDir, binding.id))).toBe(
            epochAfterMainForget,
          );
          // 2) Main exclusion for sharedPhrase MUST still be present in exclusions.json,
          //    and exclusions.json MUST contain ZERO `thread:` entries (2.16.0 rollback safe!).
          const paths = memoryStatePaths(stateDir, binding.id);
          const mainExclDisk = JSON.parse(
            yield* Effect.promise(() => NodeFSP.readFile(paths.exclusionsFile, "utf8")),
          ) as { exclusions: Array<{ scopeKey: string }> };
          expect(mainExclDisk.exclusions.every((e) => e.scopeKey === `binding:${binding.id}`)).toBe(
            true,
          );
          const mergedExcl = yield* Effect.promise(() => store.readExclusions(binding.id));
          expect(buildExclusionLookup(mergedExcl).contentHashes.size).toBeGreaterThan(0);
          // 3) Ready main Dreaming plan MUST still commit cleanly!
          const dreamCandidates = parseDreamCandidates(readySnapshot!, [
            {
              index: 0,
              note: "User prefers dark theme for long reading sessions",
              headline: "preference|high|0.9|user",
              update: "Prefer dark theme for long reading sessions",
              idea: "",
              reason: "dark theme for long reading sessions",
            },
          ]);
          const dreamPlan = consolidateDreamCandidates(
            readySnapshot!,
            dreamCandidates,
            "2026-12-27T10:06:30.000Z",
          );
          const dreamCommitted = yield* Effect.promise(() =>
            commitDreamingPlan({
              stateDir,
              binding,
              snapshot: readySnapshot!,
              plan: dreamPlan,
              startedAt: "2026-12-27T10:06:00.000Z",
              nowIso: "2026-12-27T10:06:30.000Z",
              nowDate: "2026-12-27",
            }),
          );
          expect(dreamCommitted.summary.outcome).toBe("committed");

          // P0-2: Live side deletion during embedding blocks rerank transmission & return!
          yield* Effect.promise(() =>
            appendDailyMemoryEntry({
              stateDir,
              binding,
              threadId: sideB,
              observedAt: nowIso,
              speaker: "user",
              kind: "fact",
              text: "RevokedSideTokenAlpha99 unique project note",
              handleKey: `message:${sideB}:m-revoked`,
            }),
          );
          yield* Effect.promise(() =>
            store.writeRetrievalConfig({
              version: 1,
              bindingId: binding.id,
              embedding: {
                enabled: true,
                baseUrl: "http://127.0.0.1:9991/v1",
                model: "test-embed",
              },
              rerank: {
                enabled: true,
                baseUrl: "http://127.0.0.1:9992/v1",
                model: "bge-reranker-v2-m3",
              },
              degradedToLexical: false,
            }),
          );
          const rerankQueries: string[] = [];
          const rerankDocuments: string[] = [];
          const embedPayloads: string[] = [];
          const raceFetch: RetrievalFetch = async (url, init) => {
            const rawBody = typeof init?.body === "string" ? init.body : "";
            const parsed = JSON.parse(rawBody) as {
              input?: string[];
              documents?: string[];
              query?: string;
            };
            if (String(url).includes("/embeddings")) {
              embedPayloads.push(rawBody);
              // Delete & unregister sideB mid-flight during embedding!
              await chatPinStore(stateDir).markDeleted(binding.id, sideB);
              const curWs = await wsStore.read(binding);
              await wsStore.write(binding, {
                ...curWs,
                revision: curWs.revision + 1,
                chats: curWs.chats.filter((c) => c.threadId !== sideB),
              });
              const count = parsed.input?.length ?? 1;
              return new Response(
                JSON.stringify({
                  data: Array.from({ length: count }, (_, idx) => ({
                    index: idx,
                    embedding: [1, 0, 0, 0],
                  })),
                }),
                { status: 200 },
              );
            }
            if (parsed.query) rerankQueries.push(parsed.query);
            const docs = parsed.documents ?? [];
            rerankDocuments.push(...docs);
            return new Response(
              JSON.stringify({
                results: docs.map((_, idx) => ({ index: idx, relevance_score: 5.0 })),
              }),
              { status: 200 },
            );
          };
          const racedSearch = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "RevokedSideTokenAlpha99 password=SuperSecretQuery99",
              authorizedSideThreadIds: [sideB],
              nowIso,
              fetchImpl: raceFetch,
            }),
          );
          // P0-2: Revoked sideB document MUST NEVER be sent to rerank or returned!
          expect(rerankDocuments.some((d) => d.includes("RevokedSideTokenAlpha99"))).toBe(false);
          expect(
            racedSearch.results.some((r) => r.excerpt.includes("RevokedSideTokenAlpha99")),
          ).toBe(false);
          // P0-5: Outbound query MUST have redacted password before sending to embedding/rerank!
          expect(embedPayloads.some((p) => p.includes("SuperSecretQuery99"))).toBe(false);
          expect(rerankQueries.some((q) => q.includes("SuperSecretQuery99"))).toBe(false);

          // P0-5: Multiline PEM private key in MEMORY.md redacted before splitting + USER.md secret redacted in turnContext!
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(homeDir, "MEMORY.md"),
              [
                "LineOneSafeAnchor",
                "-----BEGIN RSA PRIVATE KEY-----",
                "MIIEowIBAAKCAQEASecretPemBodyLine999",
                "-----END RSA PRIVATE KEY-----",
                "LineFiveAfterPemAnchor",
              ].join("\n") + "\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(homeDir, "USER.md"),
              "User profile password=ExternalUserSecret777\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            store.writeRetrievalConfig({
              version: 1,
              bindingId: binding.id,
              embedding: { enabled: false, baseUrl: "", model: "" },
              rerank: { enabled: false, baseUrl: "", model: "" },
              degradedToLexical: false,
            }),
          );
          const pemSearch = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "SecretPemBodyLine999",
              nowIso,
            }),
          );
          expect(pemSearch.results).toEqual([]);
          const afterPemSearch = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "LineFiveAfterPemAnchor",
              nowIso,
            }),
          );
          expect(afterPemSearch.results[0]?.ref).toBe("memory:L5");
          const ctxWithRedactedUser = yield* assistantTurnContext({
            thread: { id: binding.threadId, projectId: binding.projectId, worktreePath: null },
            cwd: homeDir,
            stateDir,
          });
          expect(ctxWithRedactedUser).not.toContain("ExternalUserSecret777");

          // P0-7: Missing version detail file still scrubs matching manifest summary!
          yield* Effect.promise(() => store.reconcileWithDisk(binding, nowIso));
          const curDisk = yield* Effect.promise(() => store.readDiskMemory(binding));
          const sumCommit = yield* Effect.promise(() =>
            store.commitMemoryWrite({
              binding,
              baseRevision: curDisk.revision,
              content: curDisk.content + "\n- TempMarkerZ9",
              actor: "user",
              summary: "Saved note about 王明",
              nowIso,
            }),
          );
          expect(sumCommit.conflict).toBe(false);
          yield* Effect.promise(() =>
            NodeFSP.rm(paths.versionFile(sumCommit.versionId!), { force: true }),
          );
          const summaryForgetPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "王明",
              nowIso,
            }),
          );
          expect(summaryForgetPlan.plan.targets.length).toBeGreaterThan(0);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding,
              storedPlan: summaryForgetPlan,
              targetIds: summaryForgetPlan.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          const manifestAfterScrub = yield* Effect.promise(() => store.readManifestRaw(binding.id));
          expect(manifestAfterScrub?.versions.some((v) => v.summary.includes("王明"))).toBe(false);

          // P0-8: Root people.md + workspace.saved + workspace.goals produce Forget targets & are scrubbed!
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(homeDir, "people.md"),
              "- RootPersonUnique88 handles legal reviews\n",
              { mode: 0o600 },
            ),
          );
          const savedItem = {
            source: {
              kind: "message" as const,
              threadId: binding.threadId,
              messageId: "m-saved-88",
            },
            text: "SavedExcerptUnique88 important clause",
            updatedAt: nowIso,
          };
          const savedRef = stableSavedExcerptRef(savedItem.source, savedItem.text);
          yield* Effect.promise(async () => {
            const ws = await wsStore.read(binding);
            await wsStore.write(binding, {
              ...ws,
              revision: ws.revision + 1,
              saved: [savedItem],
            });
          });
          const rootPeoplePlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "RootPersonUnique88",
              nowIso,
            }),
          );
          expect(rootPeoplePlan.plan.targets.length).toBe(1);
          const savedRefPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: binding.threadId,
              sourceHandle: savedRef,
              nowIso,
            }),
          );
          expect(savedRefPlan.plan.targets.length).toBe(1);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding,
              storedPlan: savedRefPlan,
              targetIds: savedRefPlan.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          const afterSavedForget = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "SavedExcerptUnique88",
              nowIso,
            }),
          );
          expect(afterSavedForget.results).toEqual([]);

          // P1-3, P1-4, P2-6, P2-13: Feed privacy boundary, editorial provenance Forget, instruction-only regen, reason != "topic"
          const conv = yield* Effect.promise(() =>
            conversationFile(stateDir, binding, binding.threadId).read(),
          );
          const medicalPair = {
            request: {
              threadId: binding.threadId,
              messageId: "m-med-req",
              text: "王明患有哮喘",
              updatedAt: nowIso,
            },
            answer: {
              threadId: binding.threadId,
              messageId: "m-med-ans",
              text: "了解，注意避免过敏原并随身带药。",
              updatedAt: nowIso,
            },
          };
          expect(digestBatch(conv, [medicalPair], 0, null, { feedOnly: true })).toBeNull();
          const noFallbackConv = appendDigests(conv, [medicalPair], undefined, nowIso, nowIso, {
            feedOnly: true,
            editorialBoundary: true,
          });
          expect(noFallbackConv.feed).toEqual([]);
          expect(noFallbackConv.ideas).toEqual([]);

          const links: Array<{
            readonly itemId: string;
            readonly kind: "feed" | "idea";
            readonly requestMessageId: string;
            readonly answerMessageId: string;
          }> = [];
          const normalPair = {
            request: {
              threadId: binding.threadId,
              messageId: "m-orig-req",
              text: "Let us track quarterly cloud cost optimization benchmarks",
              updatedAt: nowIso,
            },
            answer: {
              threadId: binding.threadId,
              messageId: "m-orig-ans",
              text: "We can review compute reservations and storage tiering.",
              updatedAt: nowIso,
            },
          };
          const generatedMap = new Map([
            [
              normalPair,
              {
                index: 0,
                note: "",
                headline: "Infrastructure spending trends",
                update: "Reviewing compute utilization quarterly lowers baseline costs.",
                idea: "Audit idle clusters",
                reason: "Helps trim recurring overhead.",
              },
            ],
          ]);
          const editorialConv = appendDigests(conv, [normalPair], generatedMap, nowIso, nowIso, {
            feedOnly: true,
            editorialBoundary: true,
            onEditorialLink: (l) => links.push(l),
          });
          expect(editorialConv.feed[0]?.reason).toBe("conversation");
          expect(links.length).toBe(2);
          yield* Effect.promise(() =>
            conversationFile(stateDir, binding, binding.threadId).write(editorialConv),
          );
          const tasteStore = feedTasteFile(stateDir, binding, binding.threadId);
          const curTaste = yield* Effect.promise(() => tasteStore.read());
          yield* Effect.promise(() =>
            tasteStore.write({ ...curTaste, editorialProvenance: links }),
          );
          const forgetByOrigin = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: binding.threadId,
              sourceHandle: `message:${binding.threadId}:m-orig-req`,
              nowIso,
            }),
          );
          expect(forgetByOrigin.plan.targets.length).toBe(2);
          const instructionOnlyRegen = regenerateDigestBatch(
            conv,
            [],
            "Daily concise brief on Rust and local LLMs",
          );
          expect(instructionOnlyRegen?.instructionOnly).toBe(true);

          // P1-5: Asking to compare coffee methods with assistant suggesting cinnamon routes to conflict review!
          const coffeeSnapshot = yield* Effect.promise(() =>
            buildDreamingSnapshot({
              stateDir,
              binding,
              mainThreadId: binding.threadId,
              exchanges: [
                {
                  request: {
                    threadId: binding.threadId,
                    messageId: "m-coffee-u",
                    text: "Compare pour-over and espresso coffee brewing methods",
                    updatedAt: "2026-12-27T11:00:00.000Z",
                  },
                  answer: {
                    threadId: binding.threadId,
                    messageId: "m-coffee-a",
                    text: "Pour-over highlights citrus notes, and adding cinnamon brings extra warmth.",
                    updatedAt: "2026-12-27T11:00:05.000Z",
                  },
                },
              ],
              nowIso: "2026-12-27T11:01:00.000Z",
            }),
          );
          const coffeeCandidates = parseDreamCandidates(coffeeSnapshot!, [
            {
              index: 0,
              note: "User prefers coffee brewing with cinnamon",
              headline: "preference|high|0.9|user",
              update: "Prefer cinnamon in coffee brewing",
              idea: "",
              reason: "coffee brewing",
            },
          ]);
          expect(coffeeCandidates[0]?.requiresHumanReview).toBe(true);

          // P1-6: Expired claim with paraphrased memoryLine suppresses the bullet in retrieval!
          const expiredClaimId = NodeCrypto.randomUUID();
          const curClaims = yield* Effect.promise(() => store.readClaims(binding.id));
          yield* Effect.promise(() =>
            store.writeClaims({
              ...curClaims,
              claims: [
                {
                  claimId: expiredClaimId,
                  kind: "preference",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Temporarily commuting via ExpressTrain until Dec 20",
                  memoryLine: "- Use ExpressTrain service",
                  evidenceHandles: [
                    { sourceKind: "memory", observedAt: "2026-12-01T00:00:00.000Z" },
                  ],
                  status: "active",
                  validUntil: "2026-12-20T00:00:00.000Z",
                  createdAt: "2026-12-01T00:00:00.000Z",
                  updatedAt: "2026-12-01T00:00:00.000Z",
                },
                ...curClaims.claims,
              ],
            }),
          );
          const diskBeforeExp = yield* Effect.promise(() => store.readDiskMemory(binding));
          yield* Effect.promise(() =>
            store.commitMemoryWrite({
              binding,
              baseRevision: diskBeforeExp.revision,
              content: "- Use ExpressTrain service\n- KeepAlwaysVisibleR3",
              actor: "user",
              summary: "Add temp bullet",
              nowIso,
            }),
          );
          const expiredSearch = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "ExpressTrain",
              nowIso,
            }),
          );
          expect(expiredSearch.results).toEqual([]);

          // P1-7 & P2-5: Transient recovery preserves pending markers; daily editions cap is 5!
          expect(
            parseProactivePreferencesMarkdown("Max editions per day: 6").dailyEditionsMax,
          ).toBe(2);
          expect(
            parseProactivePreferencesMarkdown("Max editions per day: 5").dailyEditionsMax,
          ).toBe(5);
          const edStore = proactiveEditionsStore(stateDir, binding);
          yield* Effect.promise(() =>
            edStore.stagePendingEdition({
              expectedConvSequence: 1,
              at: nowIso,
              kind: "morning",
              urgent: false,
              itemCount: 2,
              summary: "morning edition",
            }),
          );
          // Make destination temporarily unreadable (directory with same name -> non-ENOENT error)
          const edFilePath = NodePath.join(
            stateDir,
            "pavra",
            "journals",
            binding.id,
            "proactive-editions.json",
          );
          yield* Effect.promise(() => NodeFSP.mkdir(edFilePath, { recursive: true }));
          const failedRead = yield* Effect.exit(Effect.promise(() => edStore.read(1)));
          expect(failedRead._tag).toBe("Failure");
          yield* Effect.promise(() => NodeFSP.rmdir(edFilePath));
          const recoveredEd = yield* Effect.promise(() => edStore.read(1));
          expect(recoveredEd.editions.length).toBe(1);

          // Same transient recovery check for routineGoalLinksStore!
          const rStore = routineGoalLinksStore(stateDir);
          const fakeGoalId = NodeCrypto.randomUUID();
          const fakeRoutineId = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            rStore.stagePending(binding, {
              expectedRevisions: { [binding.threadId]: 1 },
              links: {
                version: 1,
                bindingId: binding.id,
                routines: [{ threadId: binding.threadId, id: fakeRoutineId, goalId: fakeGoalId }],
                proposals: [],
              },
            }),
          );
          const rLinksPath = NodePath.join(
            stateDir,
            "pavra",
            "routines",
            `${binding.id}.goal-links.json`,
          );
          yield* Effect.promise(() => NodeFSP.mkdir(rLinksPath, { recursive: true }));
          const fakeStoredRoutines = {
            version: 1 as const,
            bindingId: binding.id,
            revisions: { [binding.threadId]: 1 },
            routines: [],
            proposals: [],
            receipts: [],
          };
          const failedRRead = yield* Effect.exit(
            Effect.promise(() => rStore.read(binding, fakeStoredRoutines)),
          );
          expect(failedRRead._tag).toBe("Failure");
          yield* Effect.promise(() => NodeFSP.rmdir(rLinksPath));
          const recoveredR = yield* Effect.promise(() => rStore.read(binding, fakeStoredRoutines));
          expect(recoveredR.routines[0]?.goalId).toBe(fakeGoalId);

          // P1-8: Legacy uppercase side-chat UUID preserves exact 2.16.0 projectId and directory!
          const upperUuid = NodeCrypto.randomUUID().toUpperCase();
          const legacyUpperTid = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}${upperUuid}`);
          expect(sideChatProjectId(binding, legacyUpperTid)).toBe(
            `${PAVRA_ASSISTANT_PROJECT_PREFIX}side-${binding.id}-${upperUuid}`,
          );
          const legacyUpperDir = yield* Effect.promise(() =>
            sideChatHome(stateDir, binding, legacyUpperTid, true),
          );
          expect(legacyUpperDir.endsWith(NodePath.join(binding.id, upperUuid))).toBe(true);

          // P2-3: Qualified side daily handle never widens to main!
          const dupEntryId = "dupentry1234";
          yield* Effect.promise(() =>
            appendDailyMemoryEntry({
              stateDir,
              binding,
              threadId: binding.threadId,
              observedAt: nowIso,
              speaker: "user",
              kind: "fact",
              text: "MainOnlyFactForDupEntry",
              handleKey: `message:${binding.threadId}:m-main-dup`,
              entryId: dupEntryId,
            }),
          );
          yield* Effect.promise(() =>
            appendDailyMemoryEntry({
              stateDir,
              binding,
              threadId: sideA,
              observedAt: nowIso,
              speaker: "user",
              kind: "fact",
              text: "SideOnlyFactForDupEntry",
              handleKey: `message:${sideA}:m-side-dup2`,
              entryId: dupEntryId,
            }),
          );
          const qualifiedPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: binding.threadId,
              sourceHandle: `daily_note:${sideA}:2026-12-27.md:${dupEntryId}`,
              nowIso,
            }),
          );
          expect(qualifiedPlan.plan.targets.length).toBe(1);
          expect(qualifiedPlan.plan.targets[0]?.excerpt).toContain("SideOnlyFactForDupEntry");

          // P2-7: memory/people/INDEX.md & memory/groups/INDEX.md included in relationship index!
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(NodePath.join(homeDir, "memory", "people"), {
              recursive: true,
              mode: 0o700,
            });
            await NodeFSP.mkdir(NodePath.join(homeDir, "memory", "groups"), {
              recursive: true,
              mode: 0o700,
            });
            await NodeFSP.writeFile(
              NodePath.join(homeDir, "memory", "people", "INDEX.md"),
              "- Bob: Backend architect\n",
              { mode: 0o600 },
            );
            await NodeFSP.writeFile(
              NodePath.join(homeDir, "memory", "groups", "INDEX.md"),
              "- CoreTeam: Platform engineering\n",
              { mode: 0o600 },
            );
          });
          const relHead = yield* Effect.promise(() =>
            readRelationshipIndexHead({ stateDir, binding }),
          );
          expect(relHead).toContain("memory/people/INDEX.md");
          expect(relHead).toContain("Backend architect");
          expect(relHead).toContain("memory/groups/INDEX.md");

          // P2-8 & P2-9: goalMeta staged pending recovery + paused goal excluded from turnContext!
          const pausedGoalId = NodeCrypto.randomUUID();
          const gmStore = goalMetaStore(stateDir);
          yield* Effect.promise(async () => {
            const ws = await wsStore.read(binding);
            const nextRev = ws.revision + 1;
            await gmStore.stagePending(binding.id, nextRev, "upsert", pausedGoalId, {
              status: "paused",
              category: "career",
              lastEventAt: nowIso,
            });
            await wsStore.write(binding, {
              ...ws,
              revision: nextRev,
              goals: [
                {
                  id: pausedGoalId,
                  title: "PausedGoalHiddenFromContext",
                  spaceId: null,
                  completed: false,
                  detail: "",
                  source: null,
                  updatedAt: nowIso,
                },
              ],
            });
          });
          const turnCtxPausedGoal = yield* assistantTurnContext({
            thread: { id: binding.threadId, projectId: binding.projectId, worktreePath: null },
            cwd: homeDir,
            stateDir,
          });
          expect(turnCtxPausedGoal).not.toContain("PausedGoalHiddenFromContext");

          // P2-10: explainScopedClaims returns > 8 predecessors AND transitive successors!
          const chainIds = Array.from({ length: 11 }, () => NodeCrypto.randomUUID());
          const chainClaims = chainIds.map((cid, idx) => ({
            claimId: cid,
            kind: "fact" as const,
            salience: "high" as const,
            confidence: 0.9 as const,
            speaker: "user" as const,
            text: `ChainClaimStep${idx}`,
            evidenceHandles: [{ sourceKind: "memory" as const, observedAt: nowIso }],
            status: idx === chainIds.length - 1 ? ("active" as const) : ("superseded" as const),
            ...(idx > 0 ? { supersedesClaimId: chainIds[idx - 1]! } : {}),
            createdAt: nowIso,
            updatedAt: nowIso,
          }));
          yield* Effect.promise(() =>
            store.writeClaims({ version: 1, bindingId: binding.id, claims: chainClaims }),
          );
          const explainedHead = yield* Effect.promise(() =>
            explainScopedClaims({
              stateDir,
              binding,
              threadId: binding.threadId,
              claimId: chainIds[chainIds.length - 1]!,
            }),
          );
          expect(explainedHead.claims[0]?.predecessorChain.length).toBe(10);
          const explainedRoot = yield* Effect.promise(() =>
            explainScopedClaims({
              stateDir,
              binding,
              threadId: binding.threadId,
              claimId: chainIds[0]!,
            }),
          );
          expect(explainedRoot.claims[0]?.supersededByClaimIds.length).toBe(10);

          // P3-1: Preexisting 18,000-Han heading capped <= 48 KiB on rewrite!
          const dreamsDir = NodePath.join(homeDir, "dreams");
          yield* Effect.promise(() => NodeFSP.mkdir(dreamsDir, { recursive: true, mode: 0o700 }));
          const reflPath = NodePath.join(dreamsDir, "2026-12-27.md");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(reflPath, `# ${"梦".repeat(18_000)}\n- old line\n`, { mode: 0o600 }),
          );
          yield* Effect.promise(() =>
            writeDreamReflectionFiles({
              stateDir,
              binding,
              nowIso,
              reflectionLines: ["- new reflection entry"],
              synthesisLines: [],
            }),
          );
          const reflStat = yield* Effect.promise(() => NodeFSP.stat(reflPath));
          expect(reflStat.size).toBeLessThanOrEqual(48 * 1024);

          // P3-2: chatPinStore supports afterThreadId ordering!
          const pStore = chatPinStore(stateDir);
          const pin1 = sideChatThreadId(NodeCrypto.randomUUID());
          const pin2 = sideChatThreadId(NodeCrypto.randomUUID());
          const pin3 = sideChatThreadId(NodeCrypto.randomUUID());
          yield* Effect.promise(async () => {
            await pStore.pinChat(binding.id, pin1, true);
            await pStore.pinChat(binding.id, pin2, true, null);
            await pStore.pinChat(binding.id, pin3, true, undefined, pin1);
          });
          const pinAfter = yield* Effect.promise(() => pStore.read(binding.id));
          expect(pinAfter.pinnedThreadIds).toEqual([pin1, pin3, pin2]);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Astra Round 4 P0-1..5, P1-6..16, P2-17..21, P3-22: paired exchange Forget fence, pre-query auth, multiline daily/synthesis PEM, claim-by-ID memoryLine & claim-meta rollback, Dreaming polarity/question/value grounding, mixed batch & medical Feed filter, goal-result unlinking, orphan result Forget, and memory:L1 shift",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-r4-" });
        const home = assistantHome(stateDir, "personal");
        const binding = yield* Effect.promise(async () =>
          home.storeBinding({ ...(await home.initialize()), launched: true }),
        );
        const homeDir = home.directory(binding);
        const nowIso = "2026-12-27T11:00:00.000Z";
        const store = memoryVersionStore(stateDir);
        const wsStore = assistantWorkspaceStore(stateDir);
        const side = sideChatThreadId(NodeCrypto.randomUUID());
        const ws0 = yield* Effect.promise(() => wsStore.read(binding));
        yield* Effect.promise(() =>
          wsStore.write(binding, {
            ...ws0,
            revision: ws0.revision + 1,
            chats: [
              {
                threadId: side,
                title: "Side R4",
                spaceId: null,
                archived: false,
                updatedAt: nowIso,
              },
            ],
          }),
        );

        // #1 & #2 & #10: Paired exchange Forget during rerank/lexical/get/reindex + pre-query live auth + side vector scrub
        yield* Effect.promise(() =>
          appendDailyMemoryEntry({
            stateDir,
            binding,
            threadId: side,
            observedAt: nowIso,
            speaker: "user",
            kind: "fact",
            text: "Lakeside carbon workshop prompt",
            handleKey: `message:${side}:u-r4`,
          }),
        );
        const sidePlan = yield* Effect.promise(() =>
          buildForgetPlan({
            stateDir,
            binding,
            threadId: side,
            sourceHandle: `message:${side}:u-r4`,
            nowIso,
          }),
        );
        const chatHistory = [
          {
            threadId: side,
            messageId: "u-r4",
            role: "user" as const,
            text: "Lakeside carbon workshop prompt",
            runId: "run-r4",
            observedAt: nowIso,
          },
          {
            threadId: side,
            messageId: "a-r4",
            role: "assistant" as const,
            text: "Bring notebook to Lakeside carbon meeting",
            runId: "run-r4",
            observedAt: nowIso,
          },
        ];
        const mockHttp = async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            input?: string[];
            documents?: string[];
          };
          return Response.json(
            body.input
              ? { data: body.input.map((_, index) => ({ index, embedding: [1, 0, 0] })) }
              : {
                  results: (body.documents ?? []).map((_, index) => ({
                    index,
                    relevance_score: 0.9,
                  })),
                },
          );
        };
        yield* Effect.promise(() =>
          store.writeRetrievalConfig({
            version: 1,
            bindingId: binding.id,
            embedding: { enabled: true, baseUrl: "http://127.0.0.1:9991/v1", model: "embed" },
            rerank: { enabled: true, baseUrl: "http://127.0.0.1:9992/v1", model: "rank" },
            degradedToLexical: false,
          }),
        );
        const unauthQueries: string[] = [];
        yield* Effect.promise(() =>
          searchScopedMemory({
            stateDir,
            binding,
            threadId: side,
            query: "UnauthorizedTerm",
            chatHistory,
            kinds: ["chat_history"],
            isBindingLive: async () => false,
            fetchImpl: async (url, init) => {
              const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
              if (body.input) unauthQueries.push(...body.input);
              return mockHttp(url, init);
            },
          }),
        );
        expect(unauthQueries).toEqual([]);

        const midForgetRes = yield* Effect.promise(() =>
          searchScopedMemory({
            stateDir,
            binding,
            threadId: binding.threadId,
            query: "Lakeside",
            authorizedSideThreadIds: [side],
            chatHistory,
            kinds: ["chat_history"],
            fetchImpl: async (url, init) => {
              if (String(url).includes("rerank")) {
                await executeForgetSweep({
                  stateDir,
                  binding,
                  storedPlan: sidePlan,
                  targetIds: sidePlan.targets.map((t) => t.targetId),
                  nowIso,
                });
              }
              return mockHttp(url, init);
            },
          }),
        );
        expect(midForgetRes.results).toEqual([]);
        const getAfterForget = yield* Effect.promise(() =>
          getScopedMemoryRef({
            stateDir,
            binding,
            threadId: binding.threadId,
            ref: `chat:${side}:a-r4`,
            authorizedSideThreadIds: [side],
            chatHistory,
          }),
        );
        expect(getAfterForget.found).toBe(false);

        // #4: Multiline PEM in daily log & truncated ALIGNMENT_SYNTHESIS.md redacted before split/slice
        const pem = (tag: string) =>
          `-----BEGIN PRIVATE KEY-----\n${tag}\n${"X".repeat(550)}\n-----END PRIVATE KEY-----`;
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(homeDir, "memory"), { recursive: true, mode: 0o700 });
          await NodeFSP.writeFile(
            NodePath.join(homeDir, "memory", "2026-12-27.md"),
            `# 2026-12-27\n${pem("DailySecretTag")}\n`,
            { mode: 0o600 },
          );
          await NodeFSP.mkdir(NodePath.join(homeDir, "dreams", "alignment", "derived"), {
            recursive: true,
            mode: 0o700,
          });
          await NodeFSP.writeFile(
            NodePath.join(homeDir, "dreams", "alignment", "derived", "ALIGNMENT_SYNTHESIS.md"),
            `${"A".repeat(2300)}\n${pem("SynthSecretTag")}\n`,
            { mode: 0o600 },
          );
        });
        const ctxSec = yield* assistantTurnContext({
          thread: { id: binding.threadId, projectId: binding.projectId, worktreePath: null },
          cwd: homeDir,
          stateDir,
        });
        expect(ctxSec).not.toContain("SynthSecretTag");
        const sentToEmbed: string[] = [];
        yield* Effect.promise(() =>
          reindexScopedMemory({
            stateDir,
            binding,
            threadId: binding.threadId,
            nowIso,
            fetchImpl: async (url, init) => {
              const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
              if (body.input) sentToEmbed.push(...body.input);
              return mockHttp(url, init);
            },
          }),
        );
        expect(sentToEmbed.join("\n")).not.toContain("DailySecretTag");
        expect(sentToEmbed.join("\n")).not.toContain("SynthSecretTag");

        // #5 & #14 & #21: Claim-by-ID forgets linked memoryLine, Dreaming omits expired lines, and memory:L1 deletion doesn't hide surviving L2
        const expClaimId = NodeCrypto.randomUUID();
        yield* Effect.promise(async () => {
          await store.writeClaims({
            version: 1,
            bindingId: binding.id,
            claims: [
              {
                claimId: expClaimId,
                kind: "preference",
                salience: "high",
                confidence: 0.9,
                speaker: "user",
                text: "Temporarily commuting via ExpressTrain until Dec 20",
                memoryLine: "- Use ExpressTrain service",
                evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                status: "active",
                validUntil: "2026-12-20T00:00:00.000Z",
                createdAt: nowIso,
                updatedAt: nowIso,
              },
            ],
          });
          const curDisk = await store.readDiskMemory(binding);
          await store.commitMemoryWrite({
            binding,
            baseRevision: curDisk.revision,
            content: "- DeletePosFirst\n- Use ExpressTrain service\n- KeepPosSurviving",
            actor: "user",
            summary: "Seed memory lines",
            nowIso,
          });
        });
        const dreamSnap = yield* Effect.promise(() =>
          buildDreamingSnapshot({
            stateDir,
            binding,
            mainThreadId: binding.threadId,
            exchanges: [
              {
                request: {
                  threadId: binding.threadId,
                  messageId: "m-d1",
                  text: "I prefer working in the garden.",
                  updatedAt: nowIso,
                },
                answer: {
                  threadId: binding.threadId,
                  messageId: "a-d1",
                  text: "Noted.",
                  updatedAt: nowIso,
                },
              },
            ],
            nowIso,
          }),
        );
        expect(buildDreamingExtractionPrompt(dreamSnap!)).not.toContain("ExpressTrain");

        const claimPlan = yield* Effect.promise(() =>
          buildForgetPlan({
            stateDir,
            binding,
            threadId: binding.threadId,
            claimId: expClaimId,
            nowIso,
          }),
        );
        yield* Effect.promise(() =>
          executeForgetSweep({
            stateDir,
            binding,
            storedPlan: claimPlan,
            targetIds: claimPlan.targets.map((t) => t.targetId),
            nowIso,
          }),
        );
        expect((yield* Effect.promise(() => store.readDiskMemory(binding))).content).not.toContain(
          "ExpressTrain",
        );

        const posPlan = yield* Effect.promise(() =>
          buildForgetPlan({
            stateDir,
            binding,
            threadId: binding.threadId,
            sourceHandle: "memory:L1",
            nowIso,
          }),
        );
        yield* Effect.promise(() =>
          executeForgetSweep({
            stateDir,
            binding,
            storedPlan: posPlan,
            targetIds: posPlan.targets.map((t) => t.targetId),
            nowIso,
          }),
        );
        const posSearch = yield* Effect.promise(() =>
          searchScopedMemory({
            stateDir,
            binding,
            threadId: binding.threadId,
            query: "KeepPosSurviving",
            nowIso,
          }),
        );
        expect(posSearch.results.length).toBeGreaterThanOrEqual(1);

        // #13: Dreaming rejects interrogative questions, negated polarity flips, and invented values
        for (const [u, a, n] of [
          [
            "Do I prefer cinnamon coffee brewing methods?",
            "I do not know.",
            "I prefer cinnamon coffee brewing methods",
          ],
          ["I never use cinnamon in drip coffee.", "Understood.", "I use cinnamon in drip coffee"],
          [
            "I prefer dark roast Colombian coffee.",
            "Understood.",
            "I prefer dark roast Colombian coffee with cinnamon",
          ],
        ] as const) {
          const snap = yield* Effect.promise(() =>
            buildDreamingSnapshot({
              stateDir,
              binding,
              mainThreadId: binding.threadId,
              exchanges: [
                {
                  request: {
                    threadId: binding.threadId,
                    messageId: "u-g",
                    text: u,
                    updatedAt: nowIso,
                  },
                  answer: {
                    threadId: binding.threadId,
                    messageId: "a-g",
                    text: a,
                    updatedAt: nowIso,
                  },
                },
              ],
              nowIso,
            }),
          );
          const cands = parseDreamCandidates(snap!, [
            {
              index: 0,
              note: n,
              headline: "preference|high|0.9|user",
              update: n,
              idea: "",
              reason: "",
            },
          ]);
          expect(cands[0]?.requiresHumanReview).toBe(true);
        }

        // #11 & #20: Sensitive third-party medical disclosures blocked while sibling safe topic publishes
        const conv = yield* Effect.promise(() =>
          conversationFile(stateDir, binding, binding.threadId).read(),
        );
        for (const sensitive of [
          "Alice has HIV",
          "Alice has leukemia",
          "张三，患白血病，正在化疗",
          "Jane Smith is pregnant",
        ]) {
          const blocked = digestBatch(
            conv,
            [
              {
                request: {
                  threadId: binding.threadId,
                  messageId: "u-s",
                  text: sensitive,
                  updatedAt: nowIso,
                },
                answer: {
                  threadId: binding.threadId,
                  messageId: "a-s",
                  text: "Noted.",
                  updatedAt: nowIso,
                },
              },
            ],
            0,
            null,
            { feedOnly: true },
          );
          expect(blocked).toBeNull();
        }
        const mixedPairs = [
          {
            request: {
              threadId: binding.threadId,
              messageId: "u-m0",
              text: "王明患有哮喘",
              updatedAt: nowIso,
            },
            answer: {
              threadId: binding.threadId,
              messageId: "a-m0",
              text: "Noted.",
              updatedAt: nowIso,
            },
          },
          {
            request: {
              threadId: binding.threadId,
              messageId: "u-m1",
              text: "Latest telescope sensor research",
              updatedAt: nowIso,
            },
            answer: {
              threadId: binding.threadId,
              messageId: "a-m1",
              text: "Great topic.",
              updatedAt: nowIso,
            },
          },
        ];
        const mixedBatch = digestBatch(conv, mixedPairs, 0, null, { feedOnly: true });
        expect(mixedBatch).not.toBeNull();
        const mixedConv = appendDigests(
          conv,
          mixedPairs,
          mixedBatch!.match([
            {
              index: 1,
              note: "",
              headline: "New telescope sensor advances",
              update: "Improved optical clarity for sky surveys.",
              idea: "",
              reason: "",
            },
          ]),
          nowIso,
          nowIso,
          { feedOnly: true, editorialBoundary: true },
        );
        expect(mixedConv.feed.length).toBe(1);

        // #6 & #8: Forgetting a goal unlinks retained results cleanly, and orphaned side results are forgettable by main
        const gId = NodeCrypto.randomUUID();
        const retiredSide = sideChatThreadId(NodeCrypto.randomUUID());
        const ws1 = yield* Effect.promise(() => wsStore.read(binding));
        yield* Effect.promise(() =>
          wsStore.write(binding, {
            ...ws1,
            revision: ws1.revision + 1,
            goals: [
              {
                id: gId,
                title: "Quarterly study program",
                detail: "",
                spaceId: null,
                completed: false,
                source: null,
                updatedAt: nowIso,
              },
            ],
            results: [
              {
                id: taskKey("message", retiredSide, "m-res", ""),
                threadId: retiredSide,
                source: {
                  kind: "message",
                  threadId: retiredSide,
                  messageId: "m-res",
                  itemId: TurnItemId.make("i-res"),
                },
                kind: "message",
                title: "Saved work",
                preview: "OrchidOrphanResult",
                goalId: gId,
                updatedAt: nowIso,
              },
            ],
          }),
        );
        const goalPlan = yield* Effect.promise(() =>
          buildForgetPlan({
            stateDir,
            binding,
            threadId: binding.threadId,
            sourceHandle: `goal:${gId}`,
            nowIso,
          }),
        );
        const goalSweep = yield* Effect.promise(() =>
          executeForgetSweep({
            stateDir,
            binding,
            storedPlan: goalPlan,
            targetIds: goalPlan.targets.map((t) => t.targetId),
            nowIso,
          }),
        );
        expect(goalSweep.removedSharedSummaries).toBe(1);
        const wsAfterGoal = yield* Effect.promise(() => wsStore.read(binding));
        expect(wsAfterGoal.results?.[0]?.goalId).toBeNull();

        const orphanPlan = yield* Effect.promise(() =>
          buildForgetPlan({
            stateDir,
            binding,
            threadId: binding.threadId,
            query: "OrchidOrphanResult",
            nowIso,
          }),
        );
        expect(orphanPlan.targets.length).toBe(1);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Round 5 backend & truncation invariants: PEM Forget, chat ref round-trip, 201-claim rollover, oversized SOUL/Library rejection, and editorial taxonomy",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-round5-" });
        const home = assistantHome(stateDir, "personal");
        const initial = yield* Effect.promise(() => home.initialize());
        const binding = yield* Effect.promise(() =>
          home.storeBinding({ ...initial, launched: true }),
        );
        const homeDir = home.directory(binding);
        const store = memoryVersionStore(stateDir);
        const nowIso = "2026-12-27T11:00:00.000Z";
        const nowMs = Date.parse(nowIso);

        // 1. Oversized SOUL.md returns truncated:true and rejects writes instead of silently truncating
        const oversizedSoul = "# Soul\n" + "a".repeat(18_100);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(homeDir, "SOUL.md"), oversizedSoul, { mode: 0o600 }),
        );
        const soulRead = yield* Effect.promise(() =>
          readStandingIdentityFile({ stateDir, binding, fileName: "SOUL.md" }),
        );
        expect(soulRead.truncated).toBe(true);
        const saveTruncatedOutcome = yield* Effect.promise(() =>
          saveStandingIdentityFile({
            stateDir,
            binding,
            fileName: "SOUL.md",
            baseRevision: soulRead.revision,
            content: soulRead.content,
          }).then(
            () => "saved",
            (err: unknown) => (err instanceof Error ? err.message : String(err)),
          ),
        );
        expect(saveTruncatedOutcome).toContain("read-only");
        expect(
          (yield* Effect.promise(() => NodeFSP.readFile(NodePath.join(homeDir, "SOUL.md"), "utf8")))
            .length,
        ).toBe(oversizedSoul.length);

        // 2. Multibyte UTF-8 Library file (> 64 KB bytes, < 64,000 chars) reports truncated:true
        const bigChinese = "测试数据".repeat(6_000); // 24,000 chars, 72,000 UTF-8 bytes
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(homeDir, "big-zh.md"), bigChinese, { mode: 0o600 }),
        );
        const libRead = yield* Effect.promise(() =>
          readAssistantLibraryFile({
            stateDir,
            binding,
            path: "big-zh.md",
            exclusions: buildExclusionLookup({
              version: 1,
              bindingId: binding.id,
              exclusions: [],
            }),
          }),
        );
        expect(libRead.truncated).toBe(true);
        expect(Buffer.byteLength(libRead.content, "utf8")).toBeLessThanOrEqual(64 * 1024);

        // 3. Forgetting PEM delimiter lines removes entire single AND same-line END+BEGIN chained blocks so no payload ever leaks
        const pemDoc = [
          "-----BEGIN PRIVATE KEY-----",
          "SyntheticRound5SecretBodyA",
          "-----END PRIVATE KEY----------BEGIN PRIVATE KEY-----",
          "SyntheticRound5SecretBodyB",
          "-----END PRIVATE KEY-----",
        ].join("\n");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(homeDir, "USER.md"), `${pemDoc}\n`, { mode: 0o600 }),
        );
        const pemPlan = yield* Effect.promise(() =>
          buildForgetPlan({
            stateDir,
            binding,
            threadId: binding.threadId,
            query: "private key",
            nowIso,
          }),
        );
        expect(pemPlan.targets.length).toBeGreaterThan(0);
        // Even forgetting ONLY the first delimiter target must transitively remove BOTH chained blocks!
        yield* Effect.promise(() =>
          executeForgetSweep({
            stateDir,
            binding,
            storedPlan: pemPlan,
            targetIds: [pemPlan.targets[0]!.targetId],
            nowIso,
          }),
        );
        const userAfterPem = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(homeDir, "USER.md"), "utf8"),
        );
        expect(userAfterPem).not.toContain("SyntheticRound5SecretBodyA");
        expect(userAfterPem).not.toContain("SyntheticRound5SecretBodyB");

        // 4. chat:<tid>:<msg> ref from searchScopedMemory round-trips cleanly through buildForgetPlan
        const sideId = sideChatThreadId(NodeCrypto.randomUUID());
        const wsStore = assistantWorkspaceStore(stateDir);
        const ws = yield* Effect.promise(() => wsStore.read(binding));
        yield* Effect.promise(() =>
          wsStore.write(binding, {
            ...ws,
            revision: ws.revision + 1,
            chats: [
              {
                threadId: sideId,
                title: "Side",
                spaceId: null,
                archived: false,
                updatedAt: nowIso,
              },
            ],
          }),
        );
        const chatHit = yield* Effect.promise(() =>
          searchScopedMemory({
            stateDir,
            binding,
            threadId: sideId,
            query: "OwnerRotationToken",
            kinds: ["chat_history"],
            chatHistory: [
              {
                threadId: sideId,
                messageId: "u-rot",
                role: "user",
                text: "OwnerRotationToken",
                runId: "r-rot",
                observedAt: nowIso,
              },
            ],
            nowIso,
            nowMs,
          }),
        );
        expect(chatHit.results.length).toBe(1);
        const chatRefPlan = yield* Effect.promise(() =>
          buildForgetPlan({
            stateDir,
            binding,
            threadId: sideId,
            sourceHandle: chatHit.results[0]!.ref,
            nowIso,
          }),
        );
        expect(chatRefPlan.targets.length).toBeGreaterThan(0);

        // 5. Expired claim survives 200-claim Dreaming ledger rollover via rolledOffClaimMeta
        const expId = NodeCrypto.randomUUID();
        const expiredClaim = {
          claimId: expId,
          kind: "preference" as const,
          salience: "high" as const,
          confidence: 0.9 as const,
          speaker: "user" as const,
          text: "Temporary ExpressTrain pass",
          memoryLine: "- Use ExpressTrain service",
          evidenceHandles: [{ sourceKind: "memory" as const, observedAt: nowIso }],
          status: "active" as const,
          validUntil: "2026-12-20T00:00:00.000Z",
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        const fillerClaims = Array.from({ length: 199 }, (_, idx) => ({
          claimId: NodeCrypto.randomUUID(),
          kind: "fact" as const,
          salience: "high" as const,
          confidence: 0.9 as const,
          speaker: "user" as const,
          text: `Museum item ${idx}`,
          evidenceHandles: [{ sourceKind: "memory" as const, observedAt: nowIso }],
          status: "active" as const,
          createdAt: nowIso,
          updatedAt: nowIso,
        }));
        yield* Effect.promise(() =>
          store.writeClaims({
            version: 1,
            bindingId: binding.id,
            claims: [...fillerClaims, expiredClaim],
          }),
        );
        const diskMem = yield* Effect.promise(() => store.readDiskMemory(binding));
        yield* Effect.promise(() =>
          store.commitMemoryWrite({
            binding,
            baseRevision: diskMem.revision,
            content: `${expiredClaim.memoryLine}\n- KeepAlwaysVisibleR5`,
            actor: "user",
            summary: "seed",
            nowIso,
          }),
        );
        const dreamText = "I prefer Colombian coffee in the morning";
        const snap = yield* Effect.promise(() =>
          buildDreamingSnapshot({
            stateDir,
            binding,
            mainThreadId: binding.threadId,
            nowIso,
            exchanges: [
              {
                request: {
                  threadId: binding.threadId,
                  messageId: "u-coffee",
                  text: dreamText,
                  updatedAt: nowIso,
                },
                answer: {
                  threadId: binding.threadId,
                  messageId: "a-coffee",
                  text: "Noted.",
                  updatedAt: nowIso,
                },
              },
            ],
          }),
        );
        expect(snap).not.toBeNull();
        const cands = parseDreamCandidates(snap!, [
          {
            index: 0,
            note: dreamText,
            headline: "preference|high|0.9|user",
            update: "",
            idea: "",
            reason: "",
          },
        ]);
        const decision = consolidateDreamCandidates(snap!, cands, nowIso);
        const commitRes = yield* Effect.promise(() =>
          commitDreamingPlan({
            stateDir,
            binding,
            startedAt: nowIso,
            nowIso,
            nowDate: nowIso.slice(0, 10),
            snapshot: snap!,
            plan: decision,
          }),
        );
        expect(commitRes.summary.claimsAdded).toBe(1);
        const afterRolloverSearch = yield* Effect.promise(() =>
          searchScopedMemory({
            stateDir,
            binding,
            threadId: binding.threadId,
            query: "ExpressTrain",
            nowIso,
            nowMs,
          }),
        );
        expect(afterRolloverSearch.results).toEqual([]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Round 6 regressions: cold-start oversized MEMORY.md recovery, 1 MiB UTF-8 lone-lead/partial-line boundary, binary Library PNG readOnly + write rejection, and exact chat ref get/Forget",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-r6-" });
        const home = assistantHome(stateDir, "personal");
        const binding = yield* Effect.promise(async () => {
          const b = await home.initialize();
          return home.storeBinding({ ...b, launched: true });
        });
        const homeDir = home.directory(binding);
        const store = memoryVersionStore(stateDir);
        const nowIso = "2026-12-27T11:00:00.000Z";
        const nowMs = Date.parse(nowIso);

        // 1. Cold-start oversized MEMORY.md (22,000 Chinese chars = 66 KB) must NOT break
        // store.recover() or listStandingIdentityFiles / reading unrelated IDENTITY.md!
        const oversizedMemory = "文".repeat(22_000);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(homeDir, "MEMORY.md"), oversizedMemory, { mode: 0o600 }),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(homeDir, "IDENTITY.md"), "# Identity OK\n", {
            mode: 0o600,
          }),
        );
        const recovered = yield* Effect.promise(() => store.recover(binding, nowIso));
        expect(recovered.bindingId).toBe(binding.id);
        const listed = yield* Effect.promise(() =>
          listStandingIdentityFiles({ stateDir, binding, nowMs }),
        );
        expect(listed.length).toBe(7);
        const identityDetail = yield* Effect.promise(() =>
          readStandingIdentityFile({ stateDir, binding, fileName: "IDENTITY.md", nowMs }),
        );
        expect(identityDetail.content).toContain("Identity OK");
        const memDetail = yield* Effect.promise(() =>
          readStandingIdentityFile({ stateDir, binding, fileName: "MEMORY.md", nowMs }),
        );
        expect(memDetail.truncated).toBe(true);
        expect(memDetail.content.isWellFormed()).toBe(true);

        // 2. 1 MiB boundary lone UTF-8 leading byte + incomplete trailing line before line filtering
        const repeatedHan = "你好\n".repeat(150_000);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(homeDir, "USER.md"), repeatedHan, { mode: 0o600 }),
        );
        const excl = buildExclusionLookup({
          version: 1,
          bindingId: binding.id,
          exclusions: [
            {
              id: NodeCrypto.randomUUID(),
              scopeKey: `binding:${binding.id}`,
              contentHash: fingerprintMemoryContent("你好"),
              createdAt: nowIso,
            },
          ],
        });
        const userDetail = yield* Effect.promise(() =>
          readStandingIdentityFile({
            stateDir,
            binding,
            fileName: "USER.md",
            exclusions: excl,
            nowMs,
          }),
        );
        expect(userDetail.truncated).toBe(true);
        expect(userDetail.content.isWellFormed()).toBe(true);
        expect(userDetail.content.trim()).toBe("");

        // 3. Binary 69-byte valid PNG in Library stays manageable (Rename/Delete allowed in list)
        // while text editing stays read-only and cannot corrupt bytes.
        const pngBytes = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=",
          "base64",
        );
        const pngPath = NodePath.join(homeDir, "sample.png");
        yield* Effect.promise(() => NodeFSP.writeFile(pngPath, pngBytes, { mode: 0o600 }));
        const emptyExcl = buildExclusionLookup({
          version: 1,
          bindingId: binding.id,
          exclusions: [],
        });
        const libList = yield* Effect.promise(() =>
          listAssistantLibraryFiles({ stateDir, binding }),
        );
        const pngEntry = libList.entries.find((e) => e.path === "sample.png");
        expect(pngEntry?.readOnly).toBeUndefined();
        const pngRead = yield* Effect.promise(() =>
          readAssistantLibraryFile({
            stateDir,
            binding,
            path: "sample.png",
            exclusions: emptyExcl,
          }),
        );
        expect(pngRead.readOnly).toBe(true);
        expect(pngRead.sizeBytes).toBe(pngBytes.length);
        expect(pngRead.content).toBe("");
        const writeRejected = yield* Effect.promise(() =>
          writeAssistantLibraryFile({
            stateDir,
            binding,
            path: "sample.png",
            baseRevision: pngRead.revision,
            content: "corrupted",
            exclusions: emptyExcl,
          }).then(
            () => false,
            () => true,
          ),
        );
        expect(writeRejected).toBe(true);
        const pngAfter = yield* Effect.promise(() => NodeFSP.readFile(pngPath));
        expect(pngAfter.equals(pngBytes)).toBe(true);

        // 4. 201-line short MEMORY.md (603 chars) MUST report truncated: true so Identity never enables Save
        const lines201 = Array.from({ length: 201 }, () => "ab").join("\n");
        expect(lines201.length).toBeLessThan(1_000);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(homeDir, "MEMORY.md"), lines201, { mode: 0o600 }),
        );
        const mem201 = yield* Effect.promise(() =>
          readStandingIdentityFile({ stateDir, binding, fileName: "MEMORY.md", nowMs }),
        );
        expect(mem201.truncated).toBe(true);

        // 5. CR-only and single-line >1 MiB standing files drop incomplete trailing lines before exclusion
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(homeDir, "USER.md"), "你好\r".repeat(150_000), {
            mode: 0o600,
          }),
        );
        const userCr = yield* Effect.promise(() =>
          readStandingIdentityFile({
            stateDir,
            binding,
            fileName: "USER.md",
            exclusions: excl,
            nowMs,
          }),
        );
        expect(userCr.truncated).toBe(true);
        expect(userCr.content.trim()).toBe("");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(homeDir, "SOUL.md"), "secret ".repeat(200_000), {
            mode: 0o600,
          }),
        );
        const soulSingleLine = yield* Effect.promise(() =>
          readStandingIdentityFile({
            stateDir,
            binding,
            fileName: "SOUL.md",
            exclusions: excl,
            nowMs,
          }),
        );
        expect(soulSingleLine.truncated).toBe(true);
        expect(soulSingleLine.content).toBe("");

        // 6. UTF-8 BOM CSV preserves leading EF BB BF across read + unchanged save round trip
        const bomCsvBytes = Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from("姓名,城市\n张三,北京\n", "utf8"),
        ]);
        const bomCsvPath = NodePath.join(homeDir, "bom.csv");
        yield* Effect.promise(() => NodeFSP.writeFile(bomCsvPath, bomCsvBytes, { mode: 0o600 }));
        const bomRead = yield* Effect.promise(() =>
          readAssistantLibraryFile({
            stateDir,
            binding,
            path: "bom.csv",
            exclusions: emptyExcl,
          }),
        );
        expect(bomRead.readOnly).toBeUndefined();
        expect(bomRead.content.startsWith("\uFEFF")).toBe(true);
        const bomWrite = yield* Effect.promise(() =>
          writeAssistantLibraryFile({
            stateDir,
            binding,
            path: "bom.csv",
            baseRevision: bomRead.revision,
            content: bomRead.content,
            exclusions: emptyExcl,
          }),
        );
        expect(bomWrite.conflict).toBe(false);
        const bomAfter = yield* Effect.promise(() => NodeFSP.readFile(bomCsvPath));
        expect(bomAfter.equals(bomCsvBytes)).toBe(true);

        // 7. Folder rename pushing a descendant past the 320-char path schema limit MUST be rejected
        const deepDir = NodePath.join(homeDir, "a", "b".repeat(100), "c".repeat(100));
        yield* Effect.promise(() => NodeFSP.mkdir(deepDir, { recursive: true, mode: 0o700 }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(deepDir, `${"d".repeat(100)}.txt`), "ok\n", {
            mode: 0o600,
          }),
        );
        const longRenameRejected = yield* Effect.promise(() =>
          renameAssistantLibraryFile({
            stateDir,
            binding,
            fromPath: "a",
            toPath: "x".repeat(40),
          }).then(
            () => false,
            () => true,
          ),
        );
        expect(longRenameRejected).toBe(true);
        // Renaming text -> .bin -> .txt remains recoverable (not trapped)
        const notePath = NodePath.join(homeDir, "notes.txt");
        yield* Effect.promise(() => NodeFSP.writeFile(notePath, "hello\n", { mode: 0o600 }));
        yield* Effect.promise(() =>
          renameAssistantLibraryFile({
            stateDir,
            binding,
            fromPath: "notes.txt",
            toPath: "notes.bin",
          }),
        );
        const binListed = yield* Effect.promise(() =>
          listAssistantLibraryFiles({ stateDir, binding }),
        );
        expect(binListed.entries.find((e) => e.path === "notes.bin")?.readOnly).toBeUndefined();
        yield* Effect.promise(() =>
          renameAssistantLibraryFile({
            stateDir,
            binding,
            fromPath: "notes.bin",
            toPath: "notes-restored.txt",
          }),
        );
        const restoredRead = yield* Effect.promise(() =>
          readAssistantLibraryFile({
            stateDir,
            binding,
            path: "notes-restored.txt",
            exclusions: emptyExcl,
          }),
        );
        expect(restoredRead.readOnly).toBeUndefined();
        expect(restoredRead.content).toBe("hello\n");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Round 7 backend regressions: Dreaming direction/sentence swaps, editorial fertility/medication scrubbing, exact goalMeta commit check, derivative paired Forget + 358-char ref, Library expired-claim filtering, and entertainment taxonomy",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-r7-be-" });
        const home = assistantHome(stateDir, "personal");
        const binding = yield* Effect.promise(home.initialize);
        const homeDir = home.directory(binding);
        const store = memoryVersionStore(stateDir);
        const ws = assistantWorkspaceStore(stateDir);
        const nowIso = "2026-12-27T11:30:00.000Z";

        // 1. Dreaming evidence rejects reversed multi-word preferences, origin/dest moves, and period-separated swaps
        const adversarialDreamCases: ReadonlyArray<readonly [string, string]> = [
          ["I prefer green tea over black tea", "I prefer black tea over green tea"],
          ["I moved from New York to New Jersey", "I moved from New Jersey to New York"],
          ["I moved from New York to New Jersey", "I moved to New York"],
          ["I live in Paris. My sister lives in Madrid.", "I live in Madrid"],
          ["I run 5 miles on Monday. I run 9 miles on Friday.", "I run 9 miles on Monday"],
          ["On Monday I run 5. On Friday I run 9.", "On Monday I run 9"],
          ["I ran 5. My sister lives in Madrid.", "I live in Madrid"],
          ["I prefer coffee over tea", "I prefer tea"],
        ];
        for (const [idx, [userText, note]] of adversarialDreamCases.entries()) {
          const snap = yield* Effect.promise(() =>
            buildDreamingSnapshot({
              stateDir,
              binding,
              mainThreadId: binding.threadId,
              exchanges: [
                {
                  request: {
                    threadId: binding.threadId,
                    messageId: `r7-u-${idx}`,
                    text: userText,
                    updatedAt: nowIso,
                  },
                  answer: {
                    threadId: binding.threadId,
                    messageId: `r7-a-${idx}`,
                    text: "Noted.",
                    updatedAt: nowIso,
                  },
                },
              ],
              nowIso,
            }),
          );
          expect(snap).not.toBeNull();
          const parsed = parseDreamCandidates(snap!, [
            {
              index: 0,
              headline: "fact|high|0.9|user",
              note,
              reason: "",
              update: note,
              idea: "",
            },
          ]);
          expect(parsed[0]?.speaker).toBe("observed");
          expect(parsed[0]?.requiresHumanReview).toBe(true);
        }

        // 2. Editorial sanitization drops fertility/medication/third-party clauses while preserving benign Chinese/English goals
        expect(sanitizeSavedExcerptForEditorial("Schedule my egg freezing appointment")).toBeNull();
        expect(sanitizeSavedExcerptForEditorial("提醒我周三去冻卵")).toBeNull();
        expect(
          sanitizeSavedExcerptForEditorial("Remind me that Alice takes warfarin daily"),
        ).toBeNull();
        expect(sanitizeSavedExcerptForEditorial("报税 today")).toBe("报税 today");

        // 3. Staged uncommitted pause is NOT promoted when v2.16.0 renames the same goal at a later timestamp
        const goalId = NodeCrypto.randomUUID();
        const goalObj = {
          id: goalId,
          title: "Initial title",
          spaceId: null,
          detail: "",
          source: null,
          completed: false,
          updatedAt: "2026-12-27T04:00:00.000Z",
        };
        const baseWs = yield* Effect.promise(() => ws.read(binding));
        yield* Effect.promise(() =>
          ws.write(binding, { ...baseWs, revision: 1, goals: [goalObj] }),
        );
        const meta = goalMetaStore(stateDir);
        yield* Effect.promise(() =>
          meta.stagePending(binding.id, 2, "upsert", goalId, { status: "paused" }, 1, {
            previousGoalUpdatedAt: goalObj.updatedAt,
            expectedGoalUpdatedAt: "2026-12-27T05:00:00.000Z",
          }),
        );
        yield* Effect.promise(() =>
          ws.write(binding, {
            ...baseWs,
            revision: 2,
            goals: [
              { ...goalObj, title: "Renamed by v2.16.0", updatedAt: "2026-12-27T06:00:00.000Z" },
            ],
          }),
        );
        const recoveredMeta = yield* Effect.promise(() => meta.read(binding.id, 2));
        expect(recoveredMeta.entries).toHaveLength(0);

        // 4. Library read of MEMORY.md and memory/YYYY-MM-DD.md filters expired rolled-off claims beyond 200-claim cap
        const expiredLine = "OrchidPastEvent rolled off";
        const expiredDailyLine = "DailyExpiredToken milestone";
        const expiredClaimId = NodeCrypto.randomUUID();
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(homeDir, "MEMORY.md"), `- ${expiredLine}\n`, {
            mode: 0o600,
          }),
        );
        yield* Effect.promise(() =>
          NodeFSP.mkdir(NodePath.join(homeDir, "memory"), { recursive: true, mode: 0o700 }),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(homeDir, "memory", "2026-12-27.md"),
            `- [08:15:00] (user/fact) ${expiredDailyLine} <!-- entry:e1 | claim:${expiredClaimId} | message:${binding.threadId}:m9 -->\n- [08:16:00] (user/fact) Active daily entry <!-- entry:e2 -->\n`,
            { mode: 0o600 },
          ),
        );
        const rolledClaims = Array.from({ length: 201 }, (_, i) => ({
          claimId: i === 200 ? expiredClaimId : NodeCrypto.randomUUID(),
          text: i === 200 ? expiredLine : `Active fact ${i}`,
          kind: "fact" as const,
          salience: "high" as const,
          speaker: "user" as const,
          status: i === 200 ? ("expired" as const) : ("active" as const),
          confidence: 0.9 as const,
          createdAt: nowIso,
          updatedAt: nowIso,
          evidenceHandles: [{ sourceKind: "memory" as const, observedAt: nowIso }],
          ...(i === 200 ? { memoryLine: expiredLine, validUntil: "2025-01-01T00:00:00.000Z" } : {}),
        }));
        yield* Effect.promise(() =>
          store.writeClaims({ version: 1, bindingId: binding.id, claims: rolledClaims }),
        );
        const emptyExclLookup = buildExclusionLookup({
          version: 1,
          bindingId: binding.id,
          exclusions: [],
        });
        const libMem = yield* Effect.promise(() =>
          readAssistantLibraryFile({
            stateDir,
            binding,
            path: "MEMORY.md",
            exclusions: emptyExclLookup,
          }),
        );
        expect(libMem.content).not.toContain(expiredLine);
        const libDaily = yield* Effect.promise(() =>
          readAssistantLibraryFile({
            stateDir,
            binding,
            path: "memory/2026-12-27.md",
            exclusions: emptyExclLookup,
          }),
        );
        expect(libDaily.content).not.toContain(expiredDailyLine);
        expect(libDaily.content).toContain("Active daily entry");
        expect(libDaily.readOnly).toBe(true);
        expect(libDaily.binary).toBe(false);

        // User note under memory/ (not YYYY-MM-DD.md) keeps all bullets and stays editable!
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(homeDir, "memory", "packing-list.md"),
            `- ${expiredLine}\n- Pack umbrella\n`,
            { mode: 0o600 },
          ),
        );
        const packingRead = yield* Effect.promise(() =>
          readAssistantLibraryFile({
            stateDir,
            binding,
            path: "memory/packing-list.md",
            exclusions: emptyExclLookup,
          }),
        );
        expect(packingRead.content).toContain(expiredLine);
        expect(packingRead.content).toContain("Pack umbrella");
        expect(packingRead.readOnly).toBeUndefined();
        expect(packingRead.binary).toBe(false);

        // 16,008-char raw MEMORY.md whose excluded line brings filtered text under 16,000 STILL sets truncated: true
        const exclLine = "EXCLUDED_SECRET_TOKEN_999";
        const oversizedFilteredRaw = `${"a".repeat(15_980)}\n${exclLine}\n`;
        expect(oversizedFilteredRaw.length).toBeGreaterThan(16_000);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(homeDir, "MEMORY.md"), oversizedFilteredRaw, {
            mode: 0o600,
          }),
        );
        const exclForOversized = buildExclusionLookup({
          version: 1,
          bindingId: binding.id,
          exclusions: [
            {
              id: NodeCrypto.randomUUID(),
              scopeKey: `binding:${binding.id}`,
              contentHash: fingerprintMemoryContent(exclLine),
              createdAt: nowIso,
            },
          ],
        });
        const memFilteredOversized = yield* Effect.promise(() =>
          readStandingIdentityFile({
            stateDir,
            binding,
            fileName: "MEMORY.md",
            exclusions: exclForOversized,
            nowMs: Date.parse(nowIso),
          }),
        );
        expect(memFilteredOversized.truncated).toBe(true);
        expect(memFilteredOversized.content.length).toBeLessThanOrEqual(16_000);

        // Case-insensitive self-descendant move (`Folder` -> `folder/new/inside`) fails without creating `Folder/new`
        yield* Effect.promise(() =>
          NodeFSP.mkdir(NodePath.join(homeDir, "Folder"), { recursive: true, mode: 0o700 }),
        );
        const selfMoveRejected = yield* Effect.promise(() =>
          renameAssistantLibraryFile({
            stateDir,
            binding,
            fromPath: "Folder",
            toPath: "folder/new/inside",
          }).then(
            () => false,
            () => true,
          ),
        );
        expect(selfMoveRejected).toBe(true);
        const strayCreated = yield* Effect.promise(() =>
          NodeFSP.lstat(NodePath.join(homeDir, "Folder", "new")).then(
            () => true,
            () => false,
          ),
        );
        expect(strayCreated).toBe(false);

        // Nested Library listing never emits 7th-segment files
        const sevenDeep = NodePath.join(homeDir, "s1", "s2", "s3", "s4", "s5", "s6");
        yield* Effect.promise(() => NodeFSP.mkdir(sevenDeep, { recursive: true, mode: 0o700 }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(sevenDeep, "too-deep.txt"), "deep\n", { mode: 0o600 }),
        );
        const nestedListed = yield* Effect.promise(() =>
          listAssistantLibraryFiles({ stateDir, binding, subpath: "s1/s2", query: "too-deep" }),
        );
        expect(nestedListed.entries).toHaveLength(0);

        // 5. Long 300-char messageId handle (358 chars) passes PavraMemoryCommandInput planForget schema
        const longHandle = `chat:${binding.threadId}:${"x".repeat(300)}`;
        expect(longHandle.length).toBeGreaterThan(320);
        expect(
          isValidMemoryCommandInput({
            action: "planForget",
            threadId: binding.threadId,
            sourceHandle: longHandle,
          }),
        ).toBe(true);

        // 6. Entertainment taxonomy classifies plural movies and music festivals accurately
        const taste = yield* Effect.promise(() =>
          feedTasteFile(stateDir, binding, binding.threadId).read(),
        );
        const projected = projectMuseFeedAndIdeas({
          bindingId: binding.id,
          threadId: binding.threadId,
          feed: [],
          ideas: ["Watch movies", "Attend a music festival", "一起看电影"].map((title, idx) => ({
            id: `idea-${idx}`,
            title,
            detail: "",
            reason: "saved" as const,
            source: { kind: "message" as const, threadId: binding.threadId, messageId: `m-${idx}` },
            updatedAt: nowIso,
          })),
          taste,
          ignored: [],
          isMainChat: true,
          nowIso,
        });
        expect(projected.ideas.map((i) => i.domain)).toEqual([
          "entertainment",
          "entertainment",
          "entertainment",
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Astra R8 Backend (C, D, E, G, I, J, K, L, O) + R9 UI/Service (lossy read-only, dreams/YYYY-MM-DD.md, quoted daily exclusions, atomic conflict accept, first-snapshot recovery)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r8-r9-verify-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));
          const homeDir = home.directory(launched);
          const store = memoryVersionStore(stateDir);
          const wsStore = assistantWorkspaceStore(stateDir);
          const nowIso = "2026-12-27T08:00:00.000Z";
          const nowMs = Date.parse(nowIso);

          // C: Case-colliding side chats strictly isolate allowed roots (never accept sibling's legacy dir)
          const rawUuid = "11111111-2222-4333-8444-aaaaaaaaaaaa";
          const upperTid = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}${rawUuid.toUpperCase()}`);
          const lowerTid = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}${rawUuid.toLowerCase()}`);
          const upperDir = yield* Effect.promise(() =>
            sideChatHome(stateDir, launched, upperTid, true),
          );
          const lowerDir = yield* Effect.promise(() =>
            sideChatHome(stateDir, launched, lowerTid, true),
          );
          expect(lowerDir).not.toBe(upperDir);
          const lowerAllowed = yield* Effect.promise(() =>
            sideChatAllowedRoots(stateDir, launched, lowerTid),
          );
          expect(lowerAllowed).toEqual([lowerDir]);
          const upperAllowed = yield* Effect.promise(() =>
            sideChatAllowedRoots(stateDir, launched, upperTid),
          );
          expect(upperAllowed).toEqual([upperDir]);

          // D: digestBatch & regenerateDigestBatch exclude forgotten headlines from priorHeadlines
          const conv0 = yield* Effect.promise(() =>
            conversationFile(stateDir, launched, launched.threadId).read(),
          );
          const convWithForgottenFeed = {
            ...conv0,
            feed: [
              {
                id: "feed-forgotten-1",
                title: "ForgottenMarker headline",
                detail: "Details about ForgottenMarker",
                reason: "conversation" as const,
                source: {
                  kind: "message" as const,
                  threadId: launched.threadId,
                  messageId: "m-forgotten-headline",
                },
                updatedAt: nowIso,
              },
            ],
          };
          const exclForgottenHeadline = buildExclusionLookup({
            version: 1,
            bindingId: launched.id,
            exclusions: [
              {
                id: NodeCrypto.randomUUID(),
                scopeKey: `binding:${launched.id}`,
                contentHash: fingerprintMemoryContent("ForgottenMarker headline"),
                createdAt: nowIso,
              },
            ],
          });
          const sampleExchange = [
            {
              request: {
                threadId: launched.threadId,
                messageId: "m-fresh-u",
                text: "Planning a weekend coastal photography itinerary in autumn",
                updatedAt: "2026-12-27T07:50:00.000Z",
              },
              answer: {
                threadId: launched.threadId,
                messageId: "m-fresh-a",
                text: "Here are scenic coastal viewpoints and golden hour tips.",
                updatedAt: "2026-12-27T07:50:10.000Z",
              },
            },
          ];
          const editBatch = digestBatch(
            convWithForgottenFeed,
            sampleExchange,
            Date.parse("2026-12-27T07:00:00.000Z"),
            null,
            { feedOnly: true, exclusions: exclForgottenHeadline },
          );
          expect(editBatch).not.toBeNull();
          expect(editBatch!.prompt).not.toContain("ForgottenMarker headline");
          const regenBatch = regenerateDigestBatch(
            convWithForgottenFeed,
            sampleExchange,
            null,
            undefined,
            exclForgottenHeadline,
          );
          expect(regenBatch).not.toBeNull();
          expect(regenBatch!.prompt).not.toContain("ForgottenMarker headline");

          // E: Surgical mergeWorkspaceForgetRollback preserves concurrent pause on another watch
          // and never re-introduces tracking for a concurrently removed unrelated goal
          const goalA = NodeCrypto.randomUUID();
          const goalB = NodeCrypto.randomUUID();
          const goalC = NodeCrypto.randomUUID();
          const wsLive = yield* Effect.promise(() => wsStore.read(launched));
          const liveWithConcurrentEdits = {
            ...wsLive,
            revision: wsLive.revision + 2,
            goals: [
              {
                id: goalB,
                title: "Goal B",
                detail: "",
                spaceId: null,
                completed: false,
                source: null,
                updatedAt: nowIso,
              },
            ],
            tracking: {
              watches: [
                {
                  goalId: goalB,
                  threadId: launched.threadId,
                  paused: true,
                  schedule: { startAt: nowIso, timeZone: "UTC", repeat: "daily" as const },
                  nextAt: "2026-12-28T08:00:00.000Z",
                  staleDays: 3 as const,
                },
              ],
              checks: [],
            },
          };
          const mergedRollback = mergeWorkspaceForgetRollback(liveWithConcurrentEdits, {
            removedSaved: [],
            removedGoals: [
              {
                id: goalA,
                title: "Goal A",
                detail: "",
                spaceId: null,
                completed: false,
                source: null,
                updatedAt: nowIso,
              },
            ],
            removedResults: [],
            detachedChildParents: [],
            unlinkedResultGoals: [],
            removedGoalMeta: [],
            removedRoutineLinks: [],
            removedProposalLinks: [],
            removedTrackingWatches: [
              {
                goalId: goalA,
                threadId: launched.threadId,
                paused: false,
                schedule: { startAt: nowIso, timeZone: "UTC", repeat: "daily" as const },
                nextAt: "2026-12-28T08:00:00.000Z",
                staleDays: 3 as const,
              },
              {
                // Concurrently deleted unrelated goalC MUST NOT be reintroduced into tracking!
                goalId: goalC,
                threadId: launched.threadId,
                paused: false,
                schedule: { startAt: nowIso, timeZone: "UTC", repeat: "daily" as const },
                nextAt: "2026-12-28T08:00:00.000Z",
                staleDays: 3 as const,
              },
            ],
            removedTrackingChecks: [],
          });
          expect(mergedRollback.goals.map((g) => g.id)).toContain(goalA);
          expect(mergedRollback.tracking?.watches.find((w) => w.goalId === goalB)?.paused).toBe(
            true,
          );
          expect(mergedRollback.tracking?.watches.some((w) => w.goalId === goalA)).toBe(true);
          expect(mergedRollback.tracking?.watches.some((w) => w.goalId === goalC)).toBe(false);

          // R9 E: Restoring a subgoal whose parent was concurrently deleted detaches parentId cleanly
          const deletedParentId = NodeCrypto.randomUUID();
          const orphanSubgoalId = NodeCrypto.randomUUID();
          const subgoalRollback = mergeWorkspaceForgetRollback(liveWithConcurrentEdits, {
            removedSaved: [],
            removedGoals: [
              {
                id: orphanSubgoalId,
                title: "Child subgoal",
                detail: "",
                spaceId: null,
                parentId: deletedParentId,
                completed: false,
                source: null,
                updatedAt: nowIso,
              },
            ],
            removedResults: [],
            detachedChildParents: [],
            unlinkedResultGoals: [],
            removedGoalMeta: [],
            removedRoutineLinks: [],
            removedProposalLinks: [],
            removedTrackingWatches: [],
            removedTrackingChecks: [],
          });
          const restoredChild = subgoalRollback.goals.find((g) => g.id === orphanSubgoalId);
          expect(restoredChild).toBeDefined();
          expect(restoredChild?.parentId).toBeUndefined();

          // G: Editorial privacy catches ZH third-party meds/address (including prefixed clauses),
          // hyphenated egg-freezing, dosage & OTC frequency meds, while allowing benign note-taking
          expect(sanitizeSavedExcerptForEditorial("张三 服用阿莫西林")).toBeNull();
          expect(sanitizeSavedExcerptForEditorial("李明，住在朝阳区")).toBeNull();
          expect(sanitizeSavedExcerptForEditorial("提醒我：李明，住在朝阳区")).toBeNull();
          expect(
            sanitizeSavedExcerptForEditorial("Schedule my egg-freezing appointment"),
          ).toBeNull();
          expect(sanitizeSavedExcerptForEditorial("I take 10 mg of amlodipine daily")).toBeNull();
          expect(sanitizeSavedExcerptForEditorial("I take ibuprofen daily")).toBeNull();
          expect(sanitizeSavedExcerptForEditorial("I take aspirin every morning")).toBeNull();
          expect(sanitizeSavedExcerptForEditorial("I take cetirizine daily")).toBeNull();
          expect(sanitizeSavedExcerptForEditorial("I take notes every day")).toBe(
            "I take notes every day",
          );

          // I: Decimal literals are atomic (`5.3` and `5` rejected against `3.5`), and verb-agnostic
          // `to X from Y` rejects `I went to New York from New Jersey` against `I went from New York to New Jersey`!
          const dreamSnap = yield* Effect.promise(() =>
            buildDreamingSnapshot({
              stateDir,
              binding: launched,
              mainThreadId: launched.threadId,
              exchanges: [
                {
                  request: {
                    threadId: launched.threadId,
                    messageId: "m-move-u",
                    text: "I went from New York to New Jersey last month.",
                    updatedAt: "2026-12-27T07:40:00.000Z",
                  },
                  answer: {
                    threadId: launched.threadId,
                    messageId: "m-move-a",
                    text: "Hope the trip went smoothly!",
                    updatedAt: "2026-12-27T07:40:05.000Z",
                  },
                },
                {
                  request: {
                    threadId: launched.threadId,
                    messageId: "m-dec-u",
                    text: "I run 3.5 miles every Monday.",
                    updatedAt: "2026-12-27T07:41:00.000Z",
                  },
                  answer: {
                    threadId: launched.threadId,
                    messageId: "m-dec-a",
                    text: "Great consistency!",
                    updatedAt: "2026-12-27T07:41:05.000Z",
                  },
                },
              ],
              nowIso,
            }),
          );
          expect(dreamSnap).not.toBeNull();
          const parsedDream = parseDreamCandidates(dreamSnap!, [
            {
              index: 0,
              note: "I went to New York from New Jersey",
              headline: "fact|high|0.9|user",
              update: "I went to New York from New Jersey",
              idea: "",
              reason: "went from New York to New Jersey",
            },
            {
              index: 1,
              note: "I run 3.5 miles every Monday.",
              headline: "fact|high|0.9|user",
              update: "I run 3.5 miles every Monday.",
              idea: "",
              reason: "I run 3.5 miles every Monday.",
            },
          ]);
          const parsedDreamSwappedDec = parseDreamCandidates(dreamSnap!, [
            {
              index: 1,
              note: "I run 5.3 miles every Monday.",
              headline: "fact|high|0.9|user",
              update: "I run 5.3 miles every Monday.",
              idea: "",
              reason: "I run 3.5 miles every Monday.",
            },
          ]);
          const parsedDreamHalfDec = parseDreamCandidates(dreamSnap!, [
            {
              index: 1,
              note: "I run 5 miles every Monday.",
              headline: "fact|high|0.9|user",
              update: "I run 5 miles every Monday.",
              idea: "",
              reason: "I run 3.5 miles every Monday.",
            },
          ]);
          expect(parsedDream.find((c) => c.text.includes("New York"))?.requiresHumanReview).toBe(
            true,
          );
          expect(
            parsedDream.find((c) => c.text.includes("3.5 miles"))?.requiresHumanReview,
          ).not.toBe(true);
          expect(parsedDreamSwappedDec[0]?.requiresHumanReview).toBe(true);
          expect(parsedDreamHalfDec[0]?.requiresHumanReview).toBe(true);

          // J & R9-P2: Nightly reflections (`dreams/YYYY-MM-DD.md`), `.MD` case variants, rename protection,
          // AND quoted daily entries (`: "quote"`) filter cleanly on both expiration and content exclusion!
          const expClaimId = NodeCrypto.randomUUID();
          const expFactText = "Temporary conference pass expires Friday";
          yield* Effect.promise(() =>
            store.writeClaims({
              version: 1,
              bindingId: launched.id,
              claims: [
                {
                  claimId: expClaimId,
                  kind: "fact",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: expFactText,
                  evidenceHandles: [
                    { sourceKind: "memory", observedAt: "2026-12-20T09:00:00.000Z" },
                  ],
                  validUntil: "2026-12-25T00:00:00.000Z",
                  status: "expired",
                  createdAt: "2026-12-20T09:00:00.000Z",
                  updatedAt: "2026-12-20T09:00:00.000Z",
                },
              ],
            }),
          );
          yield* Effect.promise(() =>
            writeDreamReflectionFiles({
              stateDir,
              binding: launched,
              nowIso,
              reflectionLines: [
                `- (fact/user) ${expFactText}`,
                "- (fact/user) Active standing note",
              ],
              synthesisLines: [],
            }),
          );
          const reflRead = yield* Effect.promise(() =>
            readAssistantLibraryFile({
              stateDir,
              binding: launched,
              path: "dreams/2026-12-27.md",
              exclusions: buildExclusionLookup({
                version: 1,
                bindingId: launched.id,
                exclusions: [],
              }),
            }),
          );
          expect(reflRead.content).not.toContain(expFactText);
          expect(reflRead.content).toContain("Active standing note");
          expect(reflRead.readOnly).toBe(true);

          yield* Effect.promise(() =>
            appendDailyMemoryEntry({
              stateDir,
              binding: launched,
              threadId: launched.threadId,
              observedAt: nowIso,
              speaker: "user",
              kind: "fact",
              text: "Quoted exclusion test fact",
              quote: 'I said "window" please',
              handleKey: `message:${launched.threadId}:m-quote-1`,
            }),
          );
          const quotedDailyExcl = buildExclusionLookup({
            version: 1,
            bindingId: launched.id,
            exclusions: [
              {
                id: NodeCrypto.randomUUID(),
                scopeKey: `binding:${launched.id}`,
                contentHash: fingerprintMemoryContent("Quoted exclusion test fact"),
                createdAt: nowIso,
              },
            ],
          });
          // Test both exact lowercase daily log AND an explicit uppercase `.MD` file so the test
          // verifies case-insensitive protection deterministically on BOTH macOS APFS and Linux ext4!
          const dailyReadLowerExt = yield* Effect.promise(() =>
            readAssistantLibraryFile({
              stateDir,
              binding: launched,
              path: "memory/2026-12-27.md",
              exclusions: quotedDailyExcl,
            }),
          );
          expect(dailyReadLowerExt.content).not.toContain("Quoted exclusion test fact");
          expect(dailyReadLowerExt.readOnly).toBe(true);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(homeDir, "memory", "2026-12-26.MD"),
              `- [08:00:00] (user/fact) ${expFactText}: "I said "window" please"\n`,
              { mode: 0o600 },
            ),
          );
          const dailyReadUpperExt = yield* Effect.promise(() =>
            readAssistantLibraryFile({
              stateDir,
              binding: launched,
              path: "memory/2026-12-26.MD",
              exclusions: buildExclusionLookup({
                version: 1,
                bindingId: launched.id,
                exclusions: [],
              }),
            }),
          );
          expect(dailyReadUpperExt.content).not.toContain(expFactText);
          expect(dailyReadUpperExt.readOnly).toBe(true);

          // R10 P2-4: Bare expired `claim:<uuid>` references in ordinary notes are filtered & read-only
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(homeDir, "notes-bare-claim.md"),
              `- copied info claim:${expClaimId}\n- keep ordinary bullet\n`,
              { mode: 0o600 },
            ),
          );
          const bareClaimRead = yield* Effect.promise(() =>
            readAssistantLibraryFile({
              stateDir,
              binding: launched,
              path: "notes-bare-claim.md",
              exclusions: buildExclusionLookup({
                version: 1,
                bindingId: launched.id,
                exclusions: [],
              }),
            }),
          );
          expect(bareClaimRead.content).not.toContain(expClaimId);
          expect(bareClaimRead.content).toContain("keep ordinary bullet");
          expect(bareClaimRead.readOnly).toBe(true);
          const bareClaimWriteRejected = yield* Effect.promise(() =>
            writeAssistantLibraryFile({
              stateDir,
              binding: launched,
              path: "notes-bare-claim.md",
              baseRevision: bareClaimRead.revision,
              content: bareClaimRead.content,
              exclusions: buildExclusionLookup({
                version: 1,
                bindingId: launched.id,
                exclusions: [],
              }),
            }).then(
              () => false,
              () => true,
            ),
          );
          expect(bareClaimWriteRejected).toBe(true);
          const renameDailyRejected = yield* Effect.promise(() =>
            renameAssistantLibraryFile({
              stateDir,
              binding: launched,
              fromPath: "memory/2026-12-27.md",
              toPath: "memory/trip.md",
            }).then(
              () => false,
              () => true,
            ),
          );
          expect(renameDailyRejected).toBe(true);

          // R9 P1-2: Redacted SOUL.md opens readOnly and rejects unchanged saves
          const soulSecret = "sk-live-secret-token-9876543210abcdef";
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(homeDir, "SOUL.md"), `# Soul\nToken: ${soulSecret}\n`, {
              mode: 0o600,
            }),
          );
          const soulDetail = yield* Effect.promise(() =>
            readStandingIdentityFile({
              stateDir,
              binding: launched,
              fileName: "SOUL.md",
            }),
          );
          expect(soulDetail.content).not.toContain(soulSecret);
          expect(soulDetail.readOnly).toBe(true);
          const soulSaveRejected = yield* Effect.promise(() =>
            saveStandingIdentityFile({
              stateDir,
              binding: launched,
              fileName: "SOUL.md",
              baseRevision: soulDetail.revision,
              content: soulDetail.content,
            }).then(
              () => false,
              () => true,
            ),
          );
          expect(soulSaveRejected).toBe(true);
          const soulStillOnDisk = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(homeDir, "SOUL.md"), "utf8"),
          );
          expect(soulStillOnDisk).toContain(soulSecret);

          // K: Unreadable workspace fails closed AND fixed-clock equal timestamps NEVER falsely
          // promote an uncommitted completion patch over a still-incomplete goal!
          const gIdFixedClock = NodeCrypto.randomUUID();
          const wsWithIncompleteGoal = {
            ...wsLive,
            revision: 100,
            goals: [
              {
                id: gIdFixedClock,
                title: "Fixed clock goal",
                detail: "",
                spaceId: null,
                completed: false,
                source: null,
                updatedAt: nowIso,
              },
            ],
          };
          yield* Effect.promise(() => wsStore.write(launched, wsWithIncompleteGoal));
          const gMeta = goalMetaStore(stateDir);
          yield* Effect.promise(() =>
            gMeta.stagePending(
              launched.id,
              101,
              "upsert",
              gIdFixedClock,
              { status: "completed", completedAt: nowIso },
              100,
              {
                previousGoalUpdatedAt: nowIso,
                expectedGoalUpdatedAt: nowIso,
                expectedGoalCompleted: true,
                expectedGoalFingerprint: goalSnapshotFingerprint({
                  ...wsWithIncompleteGoal.goals[0]!,
                  completed: true,
                }),
              },
            ),
          );
          // Unrelated v2.16.0 save bumps revision to 101 while goal stays completed: false at same timestamp!
          yield* Effect.promise(() =>
            wsStore.write(launched, { ...wsWithIncompleteGoal, revision: 101 }),
          );
          const equalClockMeta = yield* Effect.promise(() => gMeta.read(launched.id, 101));
          expect(equalClockMeta.entries.some((e) => e.goalId === gIdFixedClock)).toBe(false);

          const gIdK = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            gMeta.stagePending(
              launched.id,
              102,
              "upsert",
              gIdK,
              { status: "completed", completedAt: nowIso },
              101,
              { expectedGoalUpdatedAt: nowIso, expectedGoalCompleted: true },
            ),
          );
          const wsFilePath = NodePath.join(stateDir, "pavra", "workspaces", `${launched.id}.json`);
          const origWsRaw = yield* Effect.promise(() => NodeFSP.readFile(wsFilePath, "utf8"));
          yield* Effect.promise(() =>
            NodeFSP.writeFile(wsFilePath, "{corrupt json", { mode: 0o600 }),
          );
          const unreadMeta = yield* Effect.promise(() => gMeta.read(launched.id, 102));
          expect(unreadMeta.entries.some((e) => e.goalId === gIdK)).toBe(false);
          yield* Effect.promise(() => NodeFSP.writeFile(wsFilePath, origWsRaw, { mode: 0o600 }));

          // R8 L: Real verified retrieval caches paired handles, so incomplete page-2 verifyChatMessage
          // STILL targets BOTH halves in buildForgetPlan!
          const pairMsgU = "msg-pair-u-1";
          const pairMsgA = "msg-pair-a-1";
          const pairSearch = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding: launched,
              threadId: launched.threadId,
              query: "UniquePairToken7788",
              chatHistory: [
                {
                  threadId: launched.threadId,
                  messageId: pairMsgU,
                  runId: "run-pair-1",
                  role: "user",
                  text: "UniquePairToken7788 user request details",
                  observedAt: nowIso,
                },
                {
                  threadId: launched.threadId,
                  messageId: pairMsgA,
                  runId: "run-pair-1",
                  role: "assistant",
                  text: "UniquePairToken7788 assistant answer details",
                  observedAt: nowIso,
                },
              ],
            }),
          );
          expect(pairSearch.results.length).toBeGreaterThan(0);
          yield* Effect.promise(() =>
            appendDailyMemoryEntry({
              stateDir,
              binding: launched,
              threadId: launched.threadId,
              observedAt: nowIso,
              speaker: "user",
              kind: "fact",
              text: "Paired user half daily note",
              handleKey: `message:${launched.threadId}:${pairMsgU}`,
            }),
          );
          yield* Effect.promise(() =>
            appendDailyMemoryEntry({
              stateDir,
              binding: launched,
              threadId: launched.threadId,
              observedAt: nowIso,
              speaker: "observed",
              kind: "fact",
              text: "Paired assistant half daily note",
              handleKey: `message:${launched.threadId}:${pairMsgA}`,
            }),
          );
          const incompletePlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding: launched,
              threadId: launched.threadId,
              sourceHandle: `chat:${launched.threadId}:${pairMsgU}`,
              nowIso,
              verifyChatMessage: async () => ({
                exists: true,
                pairedHandles: [`message:${launched.threadId}:${pairMsgU}`],
                incomplete: true,
              }),
            }),
          );
          expect(
            incompletePlan.targets.some((t) => t.excerpt.includes("Paired user half daily note")),
          ).toBe(true);
          expect(
            incompletePlan.targets.some((t) =>
              t.excerpt.includes("Paired assistant half daily note"),
            ),
          ).toBe(true);

          // Verify filterExcludedMemoryLines strips reflection prefix AND colon-quote suffix
          const reflExcl = buildExclusionLookup({
            version: 1,
            bindingId: launched.id,
            exclusions: [
              {
                id: NodeCrypto.randomUUID(),
                scopeKey: `binding:${launched.id}`,
                contentHash: fingerprintMemoryContent("Secret reflection line"),
                createdAt: nowIso,
              },
            ],
          });
          expect(
            filterExcludedMemoryLines("- (fact/user) Secret reflection line\n- Keep", reflExcl)
              .content,
          ).toBe("- Keep");

          // R10/R11/R12 regressions:
          // 1) Editorial privacy blocks medications & Chinese building/third-party addresses
          // while allowing benign preferences ("I use Ubuntu daily", "周末买2袋咖啡豆")
          expect(sanitizeSavedExcerptForEditorial("I take paracetamol every night")).toBeNull();
          expect(sanitizeSavedExcerptForEditorial("I take losartan")).toBeNull();
          expect(sanitizeSavedExcerptForEditorial("I take clopidogrel")).toBeNull();
          expect(sanitizeSavedExcerptForEditorial("Refill my sleeping pills")).toBeNull();
          expect(sanitizeSavedExcerptForEditorial("帮我记一下李明住在朝阳区")).toBeNull();
          expect(sanitizeSavedExcerptForEditorial("李明的地址是北京市朝阳区建国路88号")).toBeNull();
          expect(sanitizeSavedExcerptForEditorial("王阿姨家在杭州西湖区文三路20号")).toBeNull();
          expect(sanitizeSavedExcerptForEditorial("请寄给王明万科城5号楼301室")).toBeNull();
          expect(sanitizeSavedExcerptForEditorial("I take notes every day")).toBe(
            "I take notes every day",
          );
          expect(sanitizeSavedExcerptForEditorial("I use Ubuntu daily")).toBe("I use Ubuntu daily");
          expect(sanitizeSavedExcerptForEditorial("I use Vim every day")).toBe(
            "I use Vim every day",
          );
          expect(sanitizeSavedExcerptForEditorial("周末买2袋咖啡豆")).toBe("周末买2袋咖啡豆");
          expect(sanitizeSavedExcerptForEditorial("北京周末咖啡探店")).toBe("北京周末咖啡探店");

          // 1b) Dreaming numeric substring rejection & verb-agnostic direction
          const dreamEdgeSnap = yield* Effect.promise(() =>
            buildDreamingSnapshot({
              stateDir,
              binding: launched,
              mainThreadId: launched.threadId,
              exchanges: [
                {
                  request: {
                    threadId: launched.threadId,
                    messageId: "m-walk-u",
                    text: "I walked from Paris to Berlin on my summer trip.",
                    updatedAt: "2026-12-27T07:45:00.000Z",
                  },
                  answer: {
                    threadId: launched.threadId,
                    messageId: "m-walk-a",
                    text: "Sounds amazing!",
                    updatedAt: "2026-12-27T07:45:05.000Z",
                  },
                },
                {
                  request: {
                    threadId: launched.threadId,
                    messageId: "m-num-u",
                    text: "The invoice total was 23.75 dollars and shipping was 10.25 dollars.",
                    updatedAt: "2026-12-27T07:46:00.000Z",
                  },
                  answer: {
                    threadId: launched.threadId,
                    messageId: "m-num-a",
                    text: "Got it.",
                    updatedAt: "2026-12-27T07:46:05.000Z",
                  },
                },
              ],
              nowIso,
            }),
          );
          expect(dreamEdgeSnap).not.toBeNull();
          expect(
            parseDreamCandidates(dreamEdgeSnap!, [
              {
                index: 0,
                note: "I walked to Paris",
                headline: "fact|high|0.9|user",
                update: "I walked to Paris",
                idea: "",
                reason: "walked from Paris to Berlin",
              },
            ])[0]?.requiresHumanReview,
          ).toBe(true);
          expect(
            parseDreamCandidates(dreamEdgeSnap!, [
              {
                index: 1,
                note: "The invoice total was 3.75 dollars",
                headline: "fact|high|0.9|user",
                update: "The invoice total was 3.75 dollars",
                idea: "",
                reason: "23.75 dollars",
              },
            ])[0]?.requiresHumanReview,
          ).toBe(true);
          expect(
            parseDreamCandidates(dreamEdgeSnap!, [
              {
                index: 1,
                note: "Shipping was 10.2 dollars",
                headline: "fact|high|0.9|user",
                update: "Shipping was 10.2 dollars",
                idea: "",
                reason: "10.25 dollars",
              },
            ])[0]?.requiresHumanReview,
          ).toBe(true);

          // 1c) v2.16.0 Forget exclusions for `•` and `3)` lines stay blocked after upgrade
          const legacyBulletExcl = buildExclusionLookup({
            version: 1,
            bindingId: launched.id,
            exclusions: [
              {
                id: NodeCrypto.randomUUID(),
                scopeKey: `binding:${launched.id}`,
                contentHash: fingerprintMemoryContent("• Example to forget"),
                createdAt: nowIso,
              },
              {
                id: NodeCrypto.randomUUID(),
                scopeKey: `binding:${launched.id}`,
                contentHash: fingerprintMemoryContent("3) Example to forget"),
                createdAt: nowIso,
              },
            ],
          });
          expect(
            filterExcludedMemoryLines(
              "• Example to forget\n3) Example to forget\n- Keep",
              legacyBulletExcl,
            ).content,
          ).toBe("- Keep");

          // 1d) Aborted Forget rollback does NOT create invalid 3-level goal tree when B gained child C
          const gA = NodeCrypto.randomUUID();
          const gB = NodeCrypto.randomUUID();
          const gC = NodeCrypto.randomUUID();
          const mergedNo3Level = mergeWorkspaceForgetRollback(
            {
              ...wsLive,
              goals: [
                {
                  id: gB,
                  title: "Child B now top-level",
                  detail: "",
                  spaceId: null,
                  completed: false,
                  source: null,
                  updatedAt: nowIso,
                },
                {
                  id: gC,
                  title: "Grandchild C under B",
                  detail: "",
                  spaceId: null,
                  completed: false,
                  source: null,
                  parentId: gB,
                  updatedAt: nowIso,
                },
              ],
            },
            {
              removedSaved: [],
              removedGoals: [
                {
                  id: gA,
                  title: "Restored parent A",
                  detail: "",
                  spaceId: null,
                  completed: false,
                  source: null,
                  updatedAt: nowIso,
                },
              ],
              detachedChildParents: [{ id: gB, parentId: gA, updatedAt: nowIso }],
              removedResults: [],
              unlinkedResultGoals: [],
              removedTrackingWatches: [],
              removedTrackingChecks: [],
              removedGoalMeta: [],
              removedRoutineLinks: [],
              removedProposalLinks: [],
            },
          );
          expect(mergedNo3Level.goals.find((g) => g.id === gB)?.parentId).toBeUndefined();

          // 2) Equal-clock v2.16.0 planGoal write (adds followUp at identical timestamp) NEVER
          // falsely promotes an uncommitted setGoalMeta({ status: "paused" }) patch!
          const gEqId = NodeCrypto.randomUUID();
          const wsEqBase = {
            ...wsLive,
            revision: 120,
            goals: [
              {
                id: gEqId,
                title: "Plan trip",
                detail: "",
                spaceId: null,
                completed: false,
                source: null,
                updatedAt: "2026-12-27T07:00:00.000Z",
              },
            ],
          };
          const wsEqExpectedMeta = {
            ...wsEqBase,
            revision: 121,
            goals: [{ ...wsEqBase.goals[0]!, updatedAt: nowIso }],
          };
          const wsEqLegacyPlanGoal = {
            ...wsEqBase,
            revision: 121,
            goals: [
              {
                ...wsEqBase.goals[0]!,
                updatedAt: nowIso,
                followUp: {
                  threadId: launched.threadId,
                  startAt: "2026-12-28T08:00:00.000Z",
                  timeZone: "UTC",
                  repeat: "once" as const,
                  nextAt: "2026-12-28T08:00:00.000Z",
                  state: "scheduled" as const,
                },
              },
            ],
          };
          yield* Effect.promise(() => wsStore.write(launched, wsEqBase));
          yield* Effect.promise(() =>
            gMeta.stagePending(
              launched.id,
              121,
              "upsert",
              gEqId,
              { status: "paused", lastEventAt: nowIso },
              120,
              {
                previousGoalUpdatedAt: "2026-12-27T07:00:00.000Z",
                expectedGoalUpdatedAt: nowIso,
                expectedGoalCompleted: false,
                expectedGoalFingerprint: goalSnapshotFingerprint(wsEqExpectedMeta.goals[0]!),
                expectedWorkspaceHash: workspaceSnapshotHash(wsEqExpectedMeta),
              },
            ),
          );
          yield* Effect.promise(() => wsStore.write(launched, wsEqLegacyPlanGoal));
          const eqRead = yield* Effect.promise(() => gMeta.read(launched.id, 121));
          expect(eqRead.entries.some((e) => e.goalId === gEqId)).toBe(false);

          // 3) 203-char memoryLine & 201-claim store commit cleanly via commitDreamingTransaction,
          // AND divergent-disk crash recovery rolls back conflictClaimRollback cleanly!
          const longBullet = "- " + "a".repeat(203);
          const addedClaimId = NodeCrypto.randomUUID();
          const prevClaimId = NodeCrypto.randomUUID();
          const twoHundredClaims = Array.from({ length: 200 }, (_, i) => ({
            claimId: i === 0 ? prevClaimId : NodeCrypto.randomUUID(),
            kind: "fact" as const,
            salience: "high" as const,
            confidence: 0.9 as const,
            speaker: "user" as const,
            text: `Claim number ${i}`,
            evidenceHandles: [{ sourceKind: "memory" as const, observedAt: nowIso }],
            status: "active" as const,
            createdAt: nowIso,
            updatedAt: nowIso,
          }));
          yield* Effect.promise(() =>
            store.writeClaims({ version: 1, bindingId: launched.id, claims: twoHundredClaims }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(homeDir, "MEMORY.md"), "- Initial\n", { mode: 0o600 }),
          );
          const diskBefore201 = yield* Effect.promise(() => store.readDiskMemory(launched));
          const tx201 = yield* Effect.promise(() =>
            store.commitDreamingTransaction({
              binding: launched,
              expectedBaseRevision: diskBefore201.revision,
              requireBaseRevisionMatch: true,
              nowIso,
              memoryUpdate: {
                content: `- Initial\n${longBullet}`,
                summary: "Accept 203-char proposal at 200 claims",
                nowIso,
                actor: "user",
                operator: "owner",
              },
              claimsStore: {
                version: 1,
                bindingId: launched.id,
                claims: [
                  {
                    claimId: addedClaimId,
                    kind: "preference",
                    salience: "high",
                    confidence: 0.9,
                    speaker: "user",
                    text: "a".repeat(203),
                    memoryLine: longBullet,
                    evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                    status: "active",
                    supersedesClaimId: prevClaimId,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                  },
                  ...twoHundredClaims.map((c) =>
                    c.claimId === prevClaimId ? { ...c, status: "superseded" as const } : c,
                  ),
                ],
              },
              conflictClaimRollback: { addedClaimId, supersededClaimId: prevClaimId },
              buildNextManifest: (m) => m,
            }),
          );
          expect(tx201.conflict).toBe(false);
          const claimsAfter201 = yield* Effect.promise(() => store.readClaims(launched.id));
          expect(claimsAfter201.claims.length).toBe(200);
          expect(claimsAfter201.claims[0]?.memoryLine).toBe(longBullet);

          // 4) Multi-write v2.16.0 reminder add+cancel at rev 124 NEVER falsely promotes rev 123 pause!
          yield* Effect.promise(() => wsStore.write(launched, { ...wsEqBase, revision: 122 }));
          const wsEq123 = { ...wsEqExpectedMeta, revision: 123 };
          yield* Effect.promise(() =>
            gMeta.stagePending(
              launched.id,
              123,
              "upsert",
              gEqId,
              { status: "paused", lastEventAt: nowIso },
              122,
              {
                previousGoalUpdatedAt: "2026-12-27T07:00:00.000Z",
                expectedGoalUpdatedAt: nowIso,
                expectedGoalCompleted: false,
                expectedGoalFingerprint: goalSnapshotFingerprint(wsEq123.goals[0]!),
                expectedWorkspaceHash: workspaceSnapshotHash(wsEq123),
                expectedGoalEventsHash: goalEventsHash(wsEq123, gEqId),
              },
            ),
          );
          yield* Effect.promise(() =>
            wsStore.write(launched, {
              ...wsEq123,
              revision: 124,
              planning: {
                pending: [],
                receipts: [],
                links: [],
                events: [
                  {
                    revision: 124,
                    goalId: gEqId,
                    action: "setReminder" as const,
                    at: nowIso,
                    threadId: launched.threadId,
                  },
                ],
              },
            }),
          );
          const eqRead124 = yield* Effect.promise(() => gMeta.read(launched.id, 124));
          expect(eqRead124.entries.some((e) => e.goalId === gEqId)).toBe(false);

          // 5) Real divergent-disk crash recovery restores all 200 claims before manifest commit
          // while preserving committed acceptance + full 240-char memoryLine after manifest commit!
          const long240Bullet = "- " + "b".repeat(233) + " at 8pm";
          const divAddId = NodeCrypto.randomUUID();
          const divPrevId = NodeCrypto.randomUUID();
          const divTwoHundred = Array.from({ length: 200 }, (_, i) => ({
            claimId: i === 0 ? divPrevId : NodeCrypto.randomUUID(),
            kind: "fact" as const,
            salience: "high" as const,
            confidence: 0.9 as const,
            speaker: "user" as const,
            text: `Div claim ${i}`,
            evidenceHandles: [{ sourceKind: "memory" as const, observedAt: nowIso }],
            status: "active" as const,
            createdAt: nowIso,
            updatedAt: nowIso,
          }));
          yield* Effect.promise(() =>
            store.writeClaims({ version: 1, bindingId: launched.id, claims: divTwoHundred }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(homeDir, "MEMORY.md"), "- Start\n", { mode: 0o600 }),
          );
          const diskDiv0 = yield* Effect.promise(() => store.readDiskMemory(launched));
          const conflictIdDiv = NodeCrypto.randomUUID();
          const mDiv = yield* Effect.promise(() => store.readManifestRaw(launched.id));
          yield* Effect.promise(() =>
            store.writeManifest({
              ...mDiv!,
              pendingConflicts: [
                {
                  conflictId: conflictIdDiv,
                  reason: "contradiction",
                  createdAt: nowIso,
                  baseRevision: diskDiv0.revision,
                  currentText: "- Div claim 0",
                  candidateText: "b".repeat(233) + " at 8pm",
                  summary: "Divergent test",
                  observedAt: nowIso,
                  evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                  sourceFingerprint: NodeCrypto.createHash("sha256").update("div-1").digest("hex"),
                  existingClaimId: divPrevId,
                },
              ],
            }),
          );
          const divAllClaims = [
            {
              claimId: divAddId,
              kind: "preference" as const,
              salience: "high" as const,
              confidence: 0.9 as const,
              speaker: "user" as const,
              text: "b".repeat(233) + " at 8pm",
              memoryLine: long240Bullet,
              evidenceHandles: [{ sourceKind: "memory" as const, observedAt: nowIso }],
              status: "active" as const,
              supersedesClaimId: divPrevId,
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            ...divTwoHundred.map((c) =>
              c.claimId === divPrevId ? { ...c, status: "superseded" as const } : c,
            ),
          ];
          const crashedPre = yield* Effect.promise(() =>
            store
              .commitDreamingTransaction({
                binding: launched,
                expectedBaseRevision: diskDiv0.revision,
                requireBaseRevisionMatch: true,
                nowIso,
                memoryUpdate: {
                  content: `- Start\n${long240Bullet}`,
                  summary: "Divergent crash test",
                  nowIso,
                  actor: "user",
                  operator: "owner",
                },
                claimsStore: {
                  version: 1,
                  bindingId: launched.id,
                  claims: divAllClaims.slice(0, 200),
                },
                conflictClaimRollback: {
                  resolvedConflictId: conflictIdDiv,
                  addedClaimId: divAddId,
                  supersededClaimId: divPrevId,
                  rolledOffClaims: divAllClaims.slice(200, 204),
                },
                buildNextManifest: (m) => ({
                  ...m,
                  pendingConflicts: m.pendingConflicts.filter(
                    (c) => c.conflictId !== conflictIdDiv,
                  ),
                }),
                simulateCrashAfterStage: async () => {
                  await store.writeClaims({
                    version: 1,
                    bindingId: launched.id,
                    claims: divAllClaims.slice(0, 200),
                  });
                  await NodeFSP.writeFile(
                    NodePath.join(homeDir, "MEMORY.md"),
                    "- External edit after crash\n",
                    { mode: 0o600 },
                  );
                  throw new Error("SIMULATED_HARD_CRASH");
                },
              })
              .then(
                () => false,
                () => true,
              ),
          );
          expect(crashedPre).toBe(true);
          yield* Effect.promise(() => store.recoverPendingOnly(launched));
          const recPre = yield* Effect.promise(() => store.readClaims(launched.id));
          expect(recPre.claims.length).toBe(200);
          expect(recPre.claims.some((c) => c.claimId === divAddId)).toBe(false);
          expect(recPre.claims.find((c) => c.claimId === divPrevId)?.status).toBe("active");
          expect(recPre.claims.some((c) => c.claimId === divTwoHundred[199]!.claimId)).toBe(true);

          const diskDiv1 = yield* Effect.promise(() => store.readDiskMemory(launched));
          const txDivCommit = yield* Effect.promise(() =>
            store.commitDreamingTransaction({
              binding: launched,
              expectedBaseRevision: diskDiv1.revision,
              requireBaseRevisionMatch: true,
              nowIso,
              memoryUpdate: {
                content: `${diskDiv1.content}\n${long240Bullet}`,
                summary: "Accept 240-char after recovery",
                nowIso,
                actor: "user",
                operator: "owner",
              },
              claimsStore: {
                version: 1,
                bindingId: launched.id,
                claims: divAllClaims.slice(0, 200),
              },
              conflictClaimRollback: {
                resolvedConflictId: conflictIdDiv,
                addedClaimId: divAddId,
                supersededClaimId: divPrevId,
                rolledOffClaims: divAllClaims.slice(200, 204),
              },
              buildNextManifest: (m) => ({
                ...m,
                pendingConflicts: m.pendingConflicts.filter((c) => c.conflictId !== conflictIdDiv),
              }),
            }),
          );
          expect(txDivCommit.conflict).toBe(false);
          const committedM = yield* Effect.promise(() => store.readManifestRaw(launched.id));
          const pendingTxPath = NodePath.join(
            stateDir,
            "pavra",
            "memory-state",
            launched.id,
            "pending-tx.json",
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              pendingTxPath,
              JSON.stringify({
                version: 1,
                txId: NodeCrypto.randomUUID(),
                bindingId: launched.id,
                expectedBaseRevision: diskDiv1.revision,
                versionId: committedM!.activeVersionId,
                conflictClaimRollback: {
                  resolvedConflictId: conflictIdDiv,
                  addedClaimId: divAddId,
                  supersededClaimId: divPrevId,
                  rolledOffClaims: divAllClaims.slice(200, 204),
                },
                manifest: committedM!,
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(homeDir, "MEMORY.md"),
              "- External edit after manifest commit\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() => store.recoverPendingOnly(launched));
          const recPost = yield* Effect.promise(() => store.readClaims(launched.id));
          expect(recPost.claims.some((c) => c.claimId === divAddId)).toBe(true);
          expect(recPost.claims.find((c) => c.claimId === divPrevId)?.status).toBe("superseded");
          void nowMs;
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Astra R12 Backend + R13 UI: durable rollback snapshots, slot-200 claim restore, non-destructive optimistic validation, bullet Forget/expiry/Dreaming, signed & directional grounding, and editorial privacy",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-r12-r13-" });
          const { isSensitivePersonalClause, sanitizeSavedExcerptForEditorial } =
            yield* Effect.promise(() => import("./journalDigest.ts"));
          const { buildFeedGuidanceBlock } = yield* Effect.promise(
            () => import("./feedBriefStore.ts"),
          );
          const { buildBriefSignal } = yield* Effect.promise(
            () => import("@t3tools/contracts/pavraJournal"),
          );
          const { parseDreamCandidates, consolidateDreamCandidates } = yield* Effect.promise(
            () => import("./memoryDreaming.ts"),
          );
          const { readStandingIdentityFile } = yield* Effect.promise(
            () => import("./memoryStandingFiles.ts"),
          );
          const { sha256Hex } = yield* Effect.promise(() => import("./memoryRedaction.ts"));

          // 1. Editorial privacy: specialty medications & fragmented negative feedback blocked,
          //    while benign recurring purchases pass.
          for (const med of [
            "I use Lantus every night",
            "I use Lantus daily",
            "I use Flovent daily",
            "I use Spiriva daily",
            "I use Trulicity weekly",
          ]) {
            expect(isSensitivePersonalClause(med)).toBe(true);
            expect(sanitizeSavedExcerptForEditorial(med)).toBeNull();
          }
          expect(isSensitivePersonalClause("每天买2袋咖啡豆")).toBe(false);
          expect(isSensitivePersonalClause("每次买2袋咖啡豆")).toBe(false);
          expect(sanitizeSavedExcerptForEditorial("每天买2袋咖啡豆")).toBe("每天买2袋咖啡豆");
          expect(sanitizeSavedExcerptForEditorial("每次买2袋咖啡豆")).toBe("每次买2袋咖啡豆");

          const nowIso = "2026-12-27T01:00:00.000Z";
          const legacyMedSignal = buildBriefSignal(
            {
              id: "item-ms",
              reason: "conversation",
              title: "Jane has multiple sclerosis",
              detail: "Check specialist schedule",
              updatedAt: nowIso,
              source: {
                kind: "message",
                threadId: ThreadId.make("pavra-assistant-main"),
                messageId: MessageId.make("msg-ms"),
              },
            },
            "irrelevant",
            nowIso,
          );
          const legacyAddrSignal = buildBriefSignal(
            {
              id: "item-addr",
              reason: "conversation",
              title: "请寄给王明万科城5号楼301室",
              detail: "明天发出",
              updatedAt: nowIso,
              source: {
                kind: "message",
                threadId: ThreadId.make("pavra-assistant-main"),
                messageId: MessageId.make("msg-addr"),
              },
            },
            "irrelevant",
            nowIso,
          );
          const guidance = buildFeedGuidanceBlock({
            briefing: {
              focus: "",
              read: [],
              feedback: [],
              signals: [legacyMedSignal, legacyAddrSignal],
            },
          });
          expect(guidance).toBeNull();

          // 2. Signed numeric & directional trailing-temporal grounding + canonical Dreaming bullets.
          const baseSnapshot = {
            jobId: NodeCrypto.randomUUID(),
            bindingId: NodeCrypto.randomUUID(),
            baseRevision: sha256Hex("- Prefer green tea"),
            exclusionEpoch: 0,
            currentMemory: "- Prefer green tea",
            policyVersion: 1 as const,
            cursorAt: null,
            cursorSeq: 0,
            cursorLastId: null,
            nextCursorAt: nowIso,
            nextCursorSeq: 3,
            nextCursorLastId: "message:m3",
            activeClaims: [],
            exclusions: { contentHashes: new Set<string>(), sourceHandleHashes: new Set<string>() },
            rejectedFingerprints: new Set<string>(),
            signals: [
              {
                index: 0,
                signalId: "message:m0",
                seqMs: Date.parse(nowIso),
                observedAt: nowIso,
                evidenceHandle: {
                  sourceKind: "message" as const,
                  threadId: ThreadId.make("pavra-assistant-main"),
                  messageId: MessageId.make("m0"),
                  observedAt: nowIso,
                },
                userText: "I ran from Paris to Berlin yesterday.",
              },
              {
                index: 1,
                signalId: "message:m1",
                seqMs: Date.parse(nowIso) + 1000,
                observedAt: nowIso,
                evidenceHandle: {
                  sourceKind: "message" as const,
                  threadId: ThreadId.make("pavra-assistant-main"),
                  messageId: MessageId.make("m1"),
                  observedAt: nowIso,
                },
                userText: "My balance is -23.75 dollars.",
              },
              {
                index: 2,
                signalId: "message:m2",
                seqMs: Date.parse(nowIso) + 2000,
                observedAt: nowIso,
                evidenceHandle: {
                  sourceKind: "message" as const,
                  threadId: ThreadId.make("pavra-assistant-main"),
                  messageId: MessageId.make("m2"),
                  observedAt: nowIso,
                },
                userText: "I prefer green tea and I prefer Earl Grey tea.",
              },
            ],
          };
          const parsedBad = parseDreamCandidates(baseSnapshot, [
            {
              index: 0,
              note: "I ran to Paris yesterday",
              headline: "event|high|0.9|user",
              update: "",
              idea: "",
              reason: "",
            },
            {
              index: 1,
              note: "My balance is 23.75 dollars",
              headline: "fact|high|0.9|user",
              update: "",
              idea: "",
              reason: "",
            },
          ]);
          expect(parsedBad[0]?.requiresHumanReview).toBe(true);
          expect(parsedBad[1]?.requiresHumanReview).toBe(true);

          const parsedSignedOk = parseDreamCandidates(baseSnapshot, [
            {
              index: 1,
              note: "My balance is -23.75 dollars",
              headline: "fact|high|0.9|user",
              update: "",
              idea: "",
              reason: "",
            },
          ]);
          expect(parsedSignedOk[0]?.requiresHumanReview).toBeUndefined();

          const parsedBullets = parseDreamCandidates(baseSnapshot, [
            {
              index: 2,
              note: "I prefer green tea",
              headline: "preference|high|0.9|user",
              update: "• Prefer green tea",
              idea: "",
              reason: "",
            },
          ]);
          const planDedupe = consolidateDreamCandidates(baseSnapshot, parsedBullets, nowIso);
          expect(planDedupe.nextMemoryContent).toBe("- Prefer green tea");
          const planEarlGrey = consolidateDreamCandidates(
            { ...baseSnapshot, currentMemory: "", baseRevision: sha256Hex("") },
            parseDreamCandidates(baseSnapshot, [
              {
                index: 2,
                note: "I prefer Earl Grey tea",
                headline: "preference|high|0.9|user",
                update: "* I prefer Earl Grey tea",
                idea: "",
                reason: "",
              },
            ]),
            nowIso,
          );
          expect(planEarlGrey.nextMemoryContent).toBe("- I prefer Earl Grey tea");
          expect(planEarlGrey.newClaims[0]?.memoryLine).toBe("- I prefer Earl Grey tea");

          // 3. Service tests: slot-200 divergent hard crash, Dreaming derived-file hard crash,
          //    non-destructive cold Advanced Save, bullet Forget, and expired numbered-list line.
          const home = assistantHome(stateDir, "personal");
          const rawBinding = yield* Effect.promise(home.initialize);
          const launched = { ...rawBinding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));
          const homeDir = home.directory(launched);
          const layer = Layer.effect(
            PavraMemoryService.PavraMemoryService,
            PavraMemoryService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: null,
                resolve: () => Effect.succeed(launched),
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                    threadId: tid,
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getTimelinePage: () =>
                  Effect.succeed({ items: [], hasMore: false, hasEarlier: false }),
                getThreadShell: () =>
                  Effect.succeed({
                    id: launched.threadId,
                    archivedAt: null,
                    deletedAt: null,
                    activeRunId: null,
                    latestRunCompletedAt: null,
                    latestUserMessageAt: null,
                  }),
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () => Effect.succeed([]),
              }),
            ),
          );
          const store = memoryVersionStore(stateDir);
          const slot200Id = NodeCrypto.randomUUID();
          const addId = NodeCrypto.randomUUID();
          const twoHundred = Array.from({ length: 200 }, (_, i) => ({
            claimId: i === 199 ? slot200Id : NodeCrypto.randomUUID(),
            kind: "preference" as const,
            salience: "medium" as const,
            confidence: 0.7 as const,
            speaker: "user" as const,
            text: `Slot claim ${i}`,
            memoryLine: `- Slot claim ${i}`,
            evidenceHandles: [{ sourceKind: "memory" as const, observedAt: nowIso }],
            status: "active" as const,
            createdAt: nowIso,
            updatedAt: nowIso,
          }));
          yield* Effect.promise(() =>
            store.writeClaims({ version: 1, bindingId: launched.id, claims: twoHundred }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(homeDir, "MEMORY.md"), "- Start\n", { mode: 0o600 }),
          );
          const d0 = yield* Effect.promise(() => store.readDiskMemory(launched));
          const cId = NodeCrypto.randomUUID();
          const mutated200 = [
            {
              claimId: addId,
              kind: "preference" as const,
              salience: "high" as const,
              confidence: 0.9 as const,
              speaker: "user" as const,
              text: "Replacement for slot 200",
              memoryLine: "- Replacement for slot 200",
              evidenceHandles: [{ sourceKind: "memory" as const, observedAt: nowIso }],
              status: "active" as const,
              supersedesClaimId: slot200Id,
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            ...twoHundred.map((c) =>
              c.claimId === slot200Id ? { ...c, status: "superseded" as const } : c,
            ),
          ].slice(0, 200);
          const dailyDate = nowIso.slice(0, 10);
          const dailyPath = NodePath.join(homeDir, "memory", `${dailyDate}.md`);
          const reflPath = NodePath.join(homeDir, "dreams", `${dailyDate}.md`);
          const synthPath = NodePath.join(
            homeDir,
            "dreams",
            "alignment",
            "derived",
            "ALIGNMENT_SYNTHESIS.md",
          );
          const crashed = yield* Effect.promise(() =>
            store
              .commitDreamingTransaction({
                binding: launched,
                expectedBaseRevision: d0.revision,
                requireBaseRevisionMatch: true,
                resolvedConflictId: cId,
                nowIso,
                memoryUpdate: {
                  content: "- Start\n- Replacement for slot 200",
                  summary: "Slot 200 + derived crash",
                  nowIso,
                },
                claimsStore: { version: 1, bindingId: launched.id, claims: mutated200 },
                dailyEntries: [
                  {
                    observedAt: nowIso,
                    speaker: "user",
                    kind: "preference",
                    text: "Replacement for slot 200",
                    handleKey: "memory:L1",
                    claimId: addId,
                  },
                ],
                reflectionLines: ["- (preference/user) Replacement for slot 200"],
                synthesisLines: ["- Replacement for slot 200"],
                buildNextManifest: (m) => m,
                simulateCrashAfterStage: async () => {
                  await NodeFSP.mkdir(NodePath.dirname(dailyPath), { recursive: true });
                  await NodeFSP.writeFile(dailyPath, "# 2026-12-27\n- temp daily\n");
                  await NodeFSP.mkdir(NodePath.dirname(reflPath), { recursive: true });
                  await NodeFSP.writeFile(reflPath, "# Reflection\n- temp refl\n");
                  await NodeFSP.mkdir(NodePath.dirname(synthPath), { recursive: true });
                  await NodeFSP.writeFile(synthPath, "# Synthesis\n- temp synth\n");
                  await store.writeClaims({
                    version: 1,
                    bindingId: launched.id,
                    claims: mutated200,
                  });
                  await NodeFSP.writeFile(
                    NodePath.join(homeDir, "MEMORY.md"),
                    "- External divergent edit\n",
                    { mode: 0o600 },
                  );
                  throw new Error("SIMULATED_HARD_EXIT");
                },
              })
              .then(
                () => false,
                () => true,
              ),
          );
          expect(crashed).toBe(true);
          yield* Effect.promise(() => store.recoverPendingOnly(launched));
          const restored = yield* Effect.promise(() => store.readClaims(launched.id));
          expect(restored.claims.length).toBe(200);
          expect(restored.claims.some((c) => c.claimId === addId)).toBe(false);
          expect(restored.claims.find((c) => c.claimId === slot200Id)?.status).toBe("active");
          const dailyExists = yield* Effect.promise(() =>
            NodeFSP.access(dailyPath).then(
              () => true,
              () => false,
            ),
          );
          const reflExists = yield* Effect.promise(() =>
            NodeFSP.access(reflPath).then(
              () => true,
              () => false,
            ),
          );
          const synthExists = yield* Effect.promise(() =>
            NodeFSP.access(synthPath).then(
              () => true,
              () => false,
            ),
          );
          expect(dailyExists).toBe(false);
          expect(reflExists).toBe(false);
          expect(synthExists).toBe(false);

          // 4. Forget on `• Prefer green tea` & `3) Prefer jasmine tea` blocks accepting plain text;
          //    expired `3) Expiry fact` is filtered and read-only; cold Advanced Save preserves external disk.
          yield* Effect.gen(function* () {
            const memSvc = yield* PavraMemoryService.PavraMemoryService;
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(homeDir, "MEMORY.md"),
                "• Prefer green tea\n3) Prefer jasmine tea\n- Keep me\n",
                { mode: 0o600 },
              ),
            );
            const planTea = yield* memSvc.command({
              action: "planForget",
              threadId: launched.threadId,
              query: "Prefer green tea",
            });
            expect(planTea.kind).toBe("forgetPlan");
            if (planTea.kind === "forgetPlan") {
              yield* memSvc.command({
                action: "executeForget",
                threadId: launched.threadId,
                planId: planTea.plan.planId,
                targetIds: planTea.plan.targets.map((t) => t.targetId),
              });
            }
            const planJasmine = yield* memSvc.command({
              action: "planForget",
              threadId: launched.threadId,
              query: "Prefer jasmine tea",
            });
            expect(planJasmine.kind).toBe("forgetPlan");
            if (planJasmine.kind === "forgetPlan") {
              yield* memSvc.command({
                action: "executeForget",
                threadId: launched.threadId,
                planId: planJasmine.plan.planId,
                targetIds: planJasmine.plan.targets.map((t) => t.targetId),
              });
            }
            const mAfterForget = yield* Effect.promise(() =>
              store.readManifestOrDefault(launched.id),
            );
            const cfTeaId = NodeCrypto.randomUUID();
            const cfJasId = NodeCrypto.randomUUID();
            yield* Effect.promise(() =>
              store.writeManifest({
                ...mAfterForget,
                pendingConflicts: [
                  {
                    conflictId: cfTeaId,
                    reason: "contradiction",
                    createdAt: nowIso,
                    baseRevision: mAfterForget.currentRevision,
                    currentText: "",
                    candidateText: "Prefer green tea",
                    summary: "Tea conflict",
                    observedAt: nowIso,
                    evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                    sourceFingerprint: sha256Hex("cf-tea"),
                  },
                  {
                    conflictId: cfJasId,
                    reason: "contradiction",
                    createdAt: nowIso,
                    baseRevision: mAfterForget.currentRevision,
                    currentText: "",
                    candidateText: "- Prefer jasmine tea",
                    summary: "Jasmine conflict",
                    observedAt: nowIso,
                    evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                    sourceFingerprint: sha256Hex("cf-jas"),
                  },
                ],
              }),
            );
            const teaErr = yield* memSvc
              .command({
                action: "resolveConflict",
                threadId: launched.threadId,
                conflictId: cfTeaId,
                decision: "accept_candidate",
              })
              .pipe(Effect.flip);
            expect(String(teaErr)).toMatch(/forgotten|already been resolved/iu);
            const jasErr = yield* memSvc
              .command({
                action: "resolveConflict",
                threadId: launched.threadId,
                conflictId: cfJasId,
                decision: "accept_candidate",
              })
              .pipe(Effect.flip);
            expect(String(jasErr)).toMatch(/forgotten|already been resolved/iu);
            const manifestAfterTeaJas = yield* Effect.promise(() =>
              store.readManifestOrDefault(launched.id),
            );
            expect(manifestAfterTeaJas.pendingConflicts).toHaveLength(0);
            const diskAfterTeaJas = yield* Effect.promise(() => store.readDiskMemory(launched));
            expect(diskAfterTeaJas.content).not.toMatch(/green tea|jasmine tea/iu);

            // Cold/warm non-destructive conflict: external edit adds forgotten line so redacted/filtered
            // content would match old revision, yet raw revision differs -> must return conflict: true
            // WITHOUT modifying disk!
            const cleanBefore = yield* Effect.promise(() => store.readDiskMemory(launched));
            const rawExternal = `${cleanBefore.content}\nPrefer green tea\n`;
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(homeDir, "MEMORY.md"), rawExternal, { mode: 0o600 }),
            );
            const staleSave = yield* memSvc.command({
              action: "saveMemory",
              threadId: launched.threadId,
              baseRevision: cleanBefore.revision,
              content: "- Overwrite attempt",
            });
            expect(staleSave.kind).toBe("save");
            if (staleSave.kind === "save") expect(staleSave.conflict).toBe(true);
            const diskUnchanged = yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(homeDir, "MEMORY.md"), "utf8"),
            );
            expect(diskUnchanged).toBe(rawExternal);

            // Expired numbered-list `3) Expiry fact` is filtered and read-only on same revision.
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(homeDir, "MEMORY.md"),
                "3) Expiry fact\n- Active fact\n",
                { mode: 0o600 },
              ),
            );
            const expDisk = yield* Effect.promise(() => store.readDiskMemory(launched));
            yield* Effect.promise(() =>
              store.writeClaims({
                version: 1,
                bindingId: launched.id,
                claims: [
                  {
                    claimId: NodeCrypto.randomUUID(),
                    kind: "fact",
                    salience: "medium",
                    confidence: 0.7,
                    speaker: "user",
                    text: "Expiry fact",
                    evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                    status: "expired",
                    validUntil: "2020-01-01T00:00:00.000Z",
                    createdAt: nowIso,
                    updatedAt: nowIso,
                  },
                ],
              }),
            );
            const detail = yield* Effect.promise(() =>
              readStandingIdentityFile({
                stateDir,
                binding: launched,
                fileName: "MEMORY.md",
                exclusions: { contentHashes: new Set(), sourceHandleHashes: new Set() },
                claims: [
                  {
                    claimId: NodeCrypto.randomUUID(),
                    kind: "fact",
                    salience: "medium",
                    confidence: 0.7,
                    speaker: "user",
                    text: "Expiry fact",
                    evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                    status: "expired",
                    validUntil: "2020-01-01T00:00:00.000Z",
                    createdAt: nowIso,
                    updatedAt: nowIso,
                  },
                ],
                nowMs: Date.parse(nowIso),
              }),
            );
            expect(detail.content).not.toContain("Expiry fact");
            expect(detail.readOnly).toBe(true);
            const expSave = yield* memSvc.command({
              action: "saveMemory",
              threadId: launched.threadId,
              baseRevision: expDisk.revision,
              content: "- Try overwrite",
            });
            expect(expSave.kind).toBe("save");
            if (expSave.kind === "save") expect(expSave.conflict).toBe(true);

            // 5. Round 13 Backend + Round 14 UI regressions:
            // (a) Reordered/tokenized legacy signals + topicQuery sensitivity
            const reorderedMs = buildBriefSignal(
              {
                id: "item-reordered-ms",
                reason: "conversation",
                title: "Multiple reminders",
                detail: "Jane has multiple sclerosis",
                updatedAt: nowIso,
                source: {
                  kind: "message",
                  threadId: launched.threadId,
                  messageId: MessageId.make("m-rms"),
                },
              },
              "irrelevant",
              nowIso,
            );
            const cysticSig = buildBriefSignal(
              {
                id: "item-cf",
                reason: "conversation",
                title: "Jane has cystic fibrosis",
                detail: "Follow up",
                updatedAt: nowIso,
                source: {
                  kind: "message",
                  threadId: launched.threadId,
                  messageId: MessageId.make("m-cf"),
                },
              },
              "irrelevant",
              nowIso,
            );
            const addrEnSig = buildBriefSignal(
              {
                id: "item-en-addr",
                reason: "conversation",
                title: "Jane lives at 123 Maple Street",
                detail: "Drop off parcel",
                updatedAt: nowIso,
                source: {
                  kind: "message",
                  threadId: launched.threadId,
                  messageId: MessageId.make("m-addr-en"),
                },
              },
              "irrelevant",
              nowIso,
            );
            expect(
              buildFeedGuidanceBlock({
                briefing: {
                  focus: "",
                  read: [],
                  feedback: [],
                  signals: [reorderedMs, cysticSig, addrEnSig],
                },
              }),
            ).toBeNull();

            // (b) Chinese/equals signed numbers, `from <dest>`, `two days ago`, `1)` grounding,
            //     and `-` vs `•` claim/synthesis dedupe
            const edgeSnap = {
              ...baseSnapshot,
              currentMemory: "",
              baseRevision: sha256Hex(""),
              signals: [
                {
                  index: 0,
                  signalId: "message:e0",
                  seqMs: Date.parse(nowIso),
                  observedAt: nowIso,
                  evidenceHandle: {
                    sourceKind: "message" as const,
                    threadId: launched.threadId,
                    messageId: MessageId.make("e0"),
                    observedAt: nowIso,
                  },
                  userText: "我的余额是-23.75元。",
                },
                {
                  index: 1,
                  signalId: "message:e1",
                  seqMs: Date.parse(nowIso) + 1000,
                  observedAt: nowIso,
                  evidenceHandle: {
                    sourceKind: "message" as const,
                    threadId: launched.threadId,
                    messageId: MessageId.make("e1"),
                    observedAt: nowIso,
                  },
                  userText: "Balance=-23.75 dollars.",
                },
                {
                  index: 2,
                  signalId: "message:e2",
                  seqMs: Date.parse(nowIso) + 2000,
                  observedAt: nowIso,
                  evidenceHandle: {
                    sourceKind: "message" as const,
                    threadId: launched.threadId,
                    messageId: MessageId.make("e2"),
                    observedAt: nowIso,
                  },
                  userText: "I ran from Paris to Berlin yesterday.",
                },
                {
                  index: 3,
                  signalId: "message:e3",
                  seqMs: Date.parse(nowIso) + 3000,
                  observedAt: nowIso,
                  evidenceHandle: {
                    sourceKind: "message" as const,
                    threadId: launched.threadId,
                    messageId: MessageId.make("e3"),
                    observedAt: nowIso,
                  },
                  userText: "I ran from Paris to Berlin two days ago.",
                },
                {
                  index: 4,
                  signalId: "message:e4",
                  seqMs: Date.parse(nowIso) + 4000,
                  observedAt: nowIso,
                  evidenceHandle: {
                    sourceKind: "message" as const,
                    threadId: launched.threadId,
                    messageId: MessageId.make("e4"),
                    observedAt: nowIso,
                  },
                  userText: "I prefer green tea.",
                },
                {
                  index: 5,
                  signalId: "message:e5",
                  seqMs: Date.parse(nowIso) + 5000,
                  observedAt: nowIso,
                  evidenceHandle: {
                    sourceKind: "message" as const,
                    threadId: launched.threadId,
                    messageId: MessageId.make("e5"),
                    observedAt: nowIso,
                  },
                  userText: "I prefer green tea.",
                },
              ],
            };
            const parsedEdgeBad = parseDreamCandidates(edgeSnap, [
              {
                index: 0,
                note: "我的余额是23.75元",
                headline: "fact|high|0.9|user",
                update: "",
                idea: "",
                reason: "",
              },
              {
                index: 1,
                note: "Balance=23.75 dollars",
                headline: "fact|high|0.9|user",
                update: "",
                idea: "",
                reason: "",
              },
              {
                index: 2,
                note: "I ran from Berlin yesterday",
                headline: "event|high|0.9|user",
                update: "",
                idea: "",
                reason: "",
              },
              {
                index: 3,
                note: "I ran to Paris two days ago",
                headline: "event|high|0.9|user",
                update: "",
                idea: "",
                reason: "",
              },
            ]);
            for (const c of parsedEdgeBad) {
              expect(c.requiresHumanReview).toBe(true);
            }
            const parsedNumBullet = parseDreamCandidates(edgeSnap, [
              {
                index: 4,
                note: "- Prefer green tea",
                headline: "preference|high|0.9|user",
                update: "1) Prefer green tea",
                idea: "",
                reason: "",
              },
              {
                index: 5,
                note: "• Prefer green tea",
                headline: "preference|high|0.9|user",
                update: "• Prefer green tea",
                idea: "",
                reason: "",
              },
            ]);
            expect(parsedNumBullet[0]?.requiresHumanReview).toBeUndefined();
            const dedupedPlan = consolidateDreamCandidates(edgeSnap, parsedNumBullet, nowIso);
            expect(dedupedPlan.newClaims.length).toBe(1);
            expect(dedupedPlan.nextMemoryContent).toBe("- Prefer green tea");

            // (c) Legacy v2.16.0-only `•` and `3)` exclusions block plain/hyphenated acceptance
            const freshDir = yield* fs.makeTempDirectoryScoped({
              prefix: "pavra-muse-r13-legacy-",
            });
            const freshHome = assistantHome(freshDir, "personal");
            const freshBinding = {
              ...(yield* Effect.promise(freshHome.initialize)),
              launched: true,
            };
            yield* Effect.promise(() => freshHome.storeBinding(freshBinding));
            const freshStore = memoryVersionStore(freshDir);
            // First save on nonempty unversioned MEMORY.md retains BOTH imported + user versions
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(freshHome.directory(freshBinding), "MEMORY.md"),
                "- Original unversioned note\n",
                { mode: 0o600 },
              ),
            );
            const unvDisk = yield* Effect.promise(() => freshStore.readDiskMemory(freshBinding));
            const firstSave = yield* Effect.promise(() =>
              freshStore.commitMemoryWrite({
                binding: freshBinding,
                baseRevision: unvDisk.revision,
                content: "- Original unversioned note\n- Second note",
                actor: "user",
                summary: "First user save",
                nowIso,
              }),
            );
            expect(firstSave.conflict).toBe(false);
            expect(firstSave.manifest.versions.length).toBe(2);
            expect(firstSave.manifest.versions[1]?.actor).toBe("import");

            // Legacy v2.16.0 exclusion hash for `• Prefer green tea` & `3) Prefer jasmine tea`
            const { matchesExcludedContentHash } = yield* Effect.promise(
              () => import("./memoryRedaction.ts"),
            );
            const legacyOnlySet = new Set([
              fingerprintMemoryContent("• Prefer green tea"),
              fingerprintMemoryContent("3) Prefer jasmine tea"),
            ]);
            expect(matchesExcludedContentHash("Prefer green tea", legacyOnlySet)).toBe(true);
            expect(matchesExcludedContentHash("- Prefer green tea", legacyOnlySet)).toBe(true);
            expect(matchesExcludedContentHash("Prefer jasmine tea", legacyOnlySet)).toBe(true);
            expect(matchesExcludedContentHash("- Prefer jasmine tea", legacyOnlySet)).toBe(true);

            // External edit after save clears activeVersionId in snapshot so last version is restorable
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(homeDir, "MEMORY.md"), "- Clean saved note\n", {
                mode: 0o600,
              }),
            );
            const cleanDisk0 = yield* Effect.promise(() => store.readDiskMemory(launched));
            const savedClean = yield* memSvc.command({
              action: "saveMemory",
              threadId: launched.threadId,
              baseRevision: cleanDisk0.revision,
              content: "- Clean saved note v2",
            });
            expect(savedClean.kind).toBe("save");
            if (savedClean.kind === "save") {
              expect(savedClean.conflict).toBe(false);
              expect(savedClean.snapshot.activeVersionId).not.toBeNull();
            }
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(homeDir, "MEMORY.md"),
                "- Externally modified note\n",
                { mode: 0o600 },
              ),
            );
            const afterExtSnap = yield* Stream.runHead(memSvc.subscribe(launched.threadId));
            expect(afterExtSnap._tag).toBe("Some");
            if (afterExtSnap._tag === "Some") {
              expect(afterExtSnap.value.activeVersionId).toBeNull();
            }
          }).pipe(Effect.provide(layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Astra R14 Backend + R15 UI: private-note/quote exclusions, per-field & legacy editorial privacy, non-mutating Dreaming & read-only rollback, metadata-only first-save import, unpaired directional grounding, conflict dedup, post-commit cleanup & downgrade recovery",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-r14-r15-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));
          const store = memoryVersionStore(stateDir);
          const nowIso = "2026-12-27T02:30:00.000Z";

          // 1. Per-field & legacy editorial privacy (briefing.ts + feedBriefStore.ts)
          const convStore = conversationFile(stateDir, launched, launched.threadId);
          const baseConv = yield* Effect.promise(() => convStore.read());
          const topicIds = [
            { id: NodeCrypto.randomUUID(), query: "Jane has migraines" },
            { id: NodeCrypto.randomUUID(), query: "Jane has a peanut allergy" },
            { id: NodeCrypto.randomUUID(), query: "Jane has a pacemaker" },
          ];
          const newsItems = topicIds.map((t, i) => ({
            id: sha256Hex(`news-r14-${i}`),
            title: "Daily summary",
            detail: "Weather report",
            reason: "topic" as const,
            source: {
              kind: "news" as const,
              topicId: t.id,
              url: `https://news.google.com/rss/articles/test-${i}`,
              publisher: "Example News",
              publishedAt: nowIso,
            },
            updatedAt: nowIso,
          }));
          yield* Effect.promise(() =>
            convStore.write({
              ...baseConv,
              topics: topicIds.map((t) => ({
                id: t.id,
                query: t.query,
                enabled: true,
                lastCheckedAt: null,
                failed: false,
              })),
              feed: newsItems,
              briefing: {
                focus: "",
                read: [],
                feedback: [],
                signals: [
                  {
                    itemId: sha256Hex("legacy-kidney"),
                    kind: "irrelevant",
                    sourceKind: "message",
                    reason: "topic",
                    terms: ["jane", "kidney"],
                    updatedAt: nowIso,
                  },
                  {
                    itemId: sha256Hex("legacy-mail-addr"),
                    kind: "irrelevant",
                    sourceKind: "message",
                    reason: "topic",
                    terms: ["send", "mail", "jane", "maple", "street"],
                    updatedAt: nowIso,
                  },
                  {
                    itemId: sha256Hex("legacy-deliver-addr"),
                    kind: "irrelevant",
                    sourceKind: "message",
                    reason: "topic",
                    terms: ["deliver", "jane", "maple", "street"],
                    updatedAt: nowIso,
                  },
                  {
                    itemId: sha256Hex("legacy-zh-addr"),
                    kind: "irrelevant",
                    sourceKind: "message",
                    reason: "topic",
                    terms: ["发货", "货到", "到青", "青松", "松路"],
                    updatedAt: nowIso,
                  },
                  {
                    itemId: sha256Hex("benign-coffee"),
                    kind: "irrelevant",
                    sourceKind: "message",
                    reason: "topic",
                    terms: ["每天", "买2袋", "咖啡豆"],
                    updatedAt: nowIso,
                  },
                ],
              },
            }),
          );
          const { applyBriefChange } = yield* Effect.promise(() => import("./briefing.ts"));
          const { buildFeedGuidanceBlock } = yield* Effect.promise(
            () => import("./feedBriefStore.ts"),
          );
          for (const item of newsItems) {
            const local = yield* Effect.promise(() => convStore.read());
            const updated = applyBriefChange(
              local,
              local,
              {
                action: "briefFeedback",
                itemId: item.id,
                kind: "irrelevant",
              },
              nowIso,
            );
            expect(updated).not.toBeNull();
            expect(updated).not.toBe("unchanged");
            if (updated && updated !== "unchanged") {
              expect(updated.briefing?.signals?.find((s) => s.itemId === item.id)?.terms).toEqual(
                [],
              );
              yield* Effect.promise(() => convStore.write(updated));
            }
          }
          const afterConv = yield* Effect.promise(() => convStore.read());
          const guidance = buildFeedGuidanceBlock({ briefing: afterConv.briefing }) ?? "";
          for (const forbidden of [
            "migraines",
            "allergy",
            "pacemaker",
            "kidney",
            "maple",
            "青松",
          ]) {
            expect(guidance.toLowerCase()).not.toContain(forbidden);
          }
          expect(guidance).toContain("咖啡豆");

          // 2. Private-note legacy exclusion + claim.quote exclusion
          const legacyExclHash = fingerprintMemoryContent("• Prefer jasmine tea");
          yield* Effect.promise(() =>
            store.writeExclusions({
              version: 1,
              bindingId: launched.id,
              exclusions: [
                {
                  id: NodeCrypto.randomUUID(),
                  scopeKey: `binding:${launched.id}`,
                  contentHash: legacyExclHash,
                  createdAt: nowIso,
                },
              ],
            }),
          );
          const convBeforeNote = yield* Effect.promise(() => convStore.read());
          yield* Effect.promise(() =>
            convStore.write({
              ...convBeforeNote,
              notes: [
                {
                  id: sha256Hex("note-jasmine"),
                  summary: "Prefer jasmine tea",
                  source: {
                    kind: "message",
                    threadId: launched.threadId,
                    messageId: "m-jasmine",
                  },
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          const { buildDreamingSnapshot, parseDreamCandidates, consolidateDreamCandidates } =
            yield* Effect.promise(() => import("./memoryDreaming.ts"));
          const dreamSnap = yield* Effect.promise(() =>
            buildDreamingSnapshot({
              stateDir,
              binding: launched,
              mainThreadId: launched.threadId,
              exchanges: [],
              nowIso,
            }),
          );
          expect(dreamSnap).toBeNull();
          const { buildExclusionLookup, isClaimExcluded } = yield* Effect.promise(
            () => import("./memoryVersioning.ts"),
          );
          const exclLookup = buildExclusionLookup(
            yield* Effect.promise(() => store.readExclusions(launched.id)),
            launched.threadId,
          );
          expect(
            isClaimExcluded(
              {
                claimId: NodeCrypto.randomUUID(),
                kind: "preference",
                salience: "high",
                confidence: 0.9,
                speaker: "observed",
                text: "Prefer tea",
                quote: "Prefer jasmine tea",
                evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                status: "active",
                createdAt: nowIso,
                updatedAt: nowIso,
              },
              exclLookup,
            ),
          ).toBe(true);

          // 3. Unpaired directional reversal & `early yesterday` boundary in Dreaming grounding
          const runSnap = yield* Effect.promise(() =>
            buildDreamingSnapshot({
              stateDir,
              binding: launched,
              mainThreadId: launched.threadId,
              exchanges: [
                {
                  request: {
                    threadId: launched.threadId,
                    messageId: MessageId.make("m-dir-1"),
                    text: "I ran to Berlin yesterday.",
                    updatedAt: nowIso,
                  },
                  answer: {
                    threadId: launched.threadId,
                    messageId: MessageId.make("a-dir-1"),
                    text: "Nice run!",
                    updatedAt: nowIso,
                  },
                },
                {
                  request: {
                    threadId: launched.threadId,
                    messageId: MessageId.make("m-dir-2"),
                    text: "I ran from Paris to Berlin early yesterday.",
                    updatedAt: nowIso,
                  },
                  answer: {
                    threadId: launched.threadId,
                    messageId: MessageId.make("a-dir-2"),
                    text: "Great trip!",
                    updatedAt: nowIso,
                  },
                },
              ],
              nowIso,
            }),
          );
          expect(runSnap).not.toBeNull();
          const dirCandidates = parseDreamCandidates(runSnap!, [
            {
              index: runSnap!.signals[0]!.index,
              headline: "fact|high|0.9|user",
              note: "I ran from Berlin yesterday",
              reason: "I ran to Berlin yesterday.",
              idea: "",
              update: "- I ran from Berlin yesterday",
            },
            {
              index: runSnap!.signals[1]!.index,
              headline: "fact|high|0.9|user",
              note: "I ran to Paris early yesterday",
              reason: "I ran from Paris to Berlin early yesterday.",
              idea: "",
              update: "- I ran to Paris early yesterday",
            },
          ]);
          expect(dirCandidates).toHaveLength(2);
          expect(dirCandidates.every((c) => c.requiresHumanReview === true)).toBe(true);

          // Duplicate human-review proposals across signals deduped in consolidateDreamCandidates
          const dupCandidates = parseDreamCandidates(runSnap!, [
            {
              index: runSnap!.signals[0]!.index,
              headline: "fact|high|0.9|user",
              note: "I ran from Berlin yesterday",
              reason: "I ran to Berlin yesterday.",
              idea: "",
              update: "- I ran from Berlin yesterday",
            },
            {
              index: runSnap!.signals[1]!.index,
              headline: "fact|high|0.9|user",
              note: "I ran from Berlin yesterday",
              reason: "I ran from Paris to Berlin early yesterday.",
              idea: "",
              update: "• I ran from Berlin yesterday",
            },
          ]);
          expect(dupCandidates).toHaveLength(2);
          const dupPlan = consolidateDreamCandidates(runSnap!, dupCandidates, nowIso);
          expect(dupPlan.conflicts).toHaveLength(1);

          // 4. First-save import after metadata-only Dreaming + post-commit cleanup EBUSY + downgrade recovery
          const metaDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-r14-meta-" });
          const metaHome = assistantHome(metaDir, "personal");
          const metaBinding = { ...(yield* Effect.promise(metaHome.initialize)), launched: true };
          yield* Effect.promise(() => metaHome.storeBinding(metaBinding));
          const metaStore = memoryVersionStore(metaDir);
          const metaMemPath = NodePath.join(metaHome.directory(metaBinding), "MEMORY.md");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(metaMemPath, "- Original pre-dreaming line\n", { mode: 0o600 }),
          );
          const origDisk = yield* Effect.promise(() => metaStore.readDiskMemory(metaBinding));
          // Metadata-only Dreaming tx creates manifest.json with versions: [] and currentRevision === origDisk.revision
          yield* Effect.promise(() =>
            metaStore.commitDreamingTransaction({
              binding: metaBinding,
              expectedBaseRevision: origDisk.revision,
              nowIso,
              buildNextManifest: (base) => ({
                ...base,
                dreaming: { ...base.dreaming, lastRunAt: nowIso },
              }),
            }),
          );
          const afterMetaManifest = yield* Effect.promise(() =>
            metaStore.readManifestRaw(metaBinding.id),
          );
          expect(afterMetaManifest?.versions).toHaveLength(0);
          // First manual save MUST still import "- Original pre-dreaming line" as version 1!
          const afterMetaSave = yield* Effect.promise(() =>
            metaStore.commitMemoryWrite({
              binding: metaBinding,
              baseRevision: origDisk.revision,
              content: "- Original pre-dreaming line\n- Added by user",
              actor: "user",
              summary: "User save after metadata-only Dreaming",
              nowIso,
            }),
          );
          expect(afterMetaSave.conflict).toBe(false);
          expect(afterMetaSave.manifest.versions).toHaveLength(2);
          expect(afterMetaSave.manifest.versions[1]?.actor).toBe("import");

          // Leftover post-commit pending-tx-v2 + staged/rollback files recover idempotently
          const savedRev = afterMetaSave.revision;
          const cleanupRes = yield* Effect.promise(() =>
            metaStore.commitMemoryWrite({
              binding: metaBinding,
              baseRevision: savedRev,
              content: "- Original pre-dreaming line\n- Added by user\n- Third line",
              actor: "user",
              summary: "Save with staged publish",
              nowIso,
            }),
          );
          expect(cleanupRes.conflict).toBe(false);
          expect(cleanupRes.versionId).not.toBeNull();
          const metaPaths = memoryStatePaths(metaDir, metaBinding.id);
          const postSaveFiles = yield* Effect.promise(() => NodeFSP.readdir(metaPaths.dir));
          expect(
            postSaveFiles.some((f) => f.startsWith("staged-") || f.startsWith("rollback-")),
          ).toBe(false);
          // Re-plant a leftover pending-tx-v2.json pointing to the already-committed versionId
          const committedRaw = yield* Effect.promise(() =>
            NodeFSP.readFile(metaPaths.manifestFile, "utf8"),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              metaPaths.pendingTxV2File,
              JSON.stringify({
                version: 2,
                txId: NodeCrypto.randomUUID(),
                bindingId: metaBinding.id,
                expectedBaseRevision: savedRev,
                policy: "rollback_unless_committed",
                manifestHash: sha256Hex(committedRaw),
                nowIso,
                memoryContent: cleanupRes.content,
                versionId: cleanupRes.versionId,
                manifest: JSON.parse(committedRaw),
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() => metaStore.recoverPendingOnly(metaBinding));
          expect(yield* Effect.promise(() => metaStore.hasPendingTx(metaBinding.id))).toBe(false);

          // Roll-forward reconstructs v2.16.0-pruned staged version file cleanly!
          const preAutoDisk = yield* Effect.promise(() => metaStore.readDiskMemory(metaBinding));
          let stagedVerId = "";
          yield* Effect.promise(() =>
            metaStore
              .commitDreamingTransaction({
                binding: metaBinding,
                expectedBaseRevision: preAutoDisk.revision,
                rollForwardOnCrash: true,
                nowIso,
                memoryUpdate: {
                  content: `${preAutoDisk.content}\n- Auto dreamed bullet`,
                  summary: "Auto dreaming",
                  nowIso,
                },
                buildNextManifest: (b) => b,
                simulateCrashAfterStage: async () => {
                  const paths = memoryStatePaths(metaDir, metaBinding.id);
                  const rawTx = JSON.parse(
                    await NodeFSP.readFile(paths.pendingTxV2File, "utf8"),
                  ) as { versionId?: string };
                  stagedVerId = rawTx.versionId ?? "";
                  throw new Error("simulated crash");
                },
              })
              .catch(() => null),
          );
          expect(stagedVerId).not.toBe("");
          // Simulate v2.16.0 pruning the staged version snapshot file during downgrade
          yield* Effect.promise(() =>
            NodeFSP.rm(memoryStatePaths(metaDir, metaBinding.id).versionFile(stagedVerId), {
              force: true,
            }),
          );
          yield* Effect.promise(() => metaStore.recoverPendingOnly(metaBinding));
          const reconstructed = yield* Effect.promise(() =>
            metaStore.readVersion(metaBinding.id, stagedVerId),
          );
          expect(reconstructed).not.toBeNull();
          expect(reconstructed?.content).toContain("- Auto dreamed bullet");

          // Spurious v2.16.0 import of a rejected write is stripped cleanly on v2.17 rollback recovery!
          const preRejDisk = yield* Effect.promise(() => metaStore.readDiskMemory(metaBinding));
          const preRejManifest = yield* Effect.promise(() =>
            metaStore.readManifestOrDefault(metaBinding.id),
          );
          const rejTxId = NodeCrypto.randomUUID();
          const rejVerId = NodeCrypto.randomUUID();
          const rejectedContent = `${preRejDisk.content}\n- Rejected ENOSPC line`;
          const rejectedRev = sha256Hex(rejectedContent);
          const pathsMeta = memoryStatePaths(metaDir, metaBinding.id);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(pathsMeta.rollbackFile(rejTxId, "memory"), preRejDisk.content, {
              mode: 0o600,
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              pathsMeta.pendingTxV2File,
              JSON.stringify({
                version: 2,
                txId: rejTxId,
                bindingId: metaBinding.id,
                expectedBaseRevision: preRejDisk.revision,
                policy: "rollback_unless_committed",
                nowIso,
                memoryContent: rejectedContent,
                versionId: rejVerId,
                rollback: { memory: { state: "file", backupPart: "memory" } },
                manifest: {
                  ...preRejManifest,
                  activeVersionId: rejVerId,
                  currentRevision: rejectedRev,
                },
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(metaMemPath, rejectedContent, { mode: 0o600 }),
          );
          const spuriousVerId = NodeCrypto.randomUUID();
          const spuriousSummary = {
            versionId: spuriousVerId,
            revision: rejectedRev,
            createdAt: nowIso,
            actor: "import" as const,
            summary: "Captured external MEMORY.md edit",
            lineCount: 5,
            charCount: rejectedContent.length,
          };
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              pathsMeta.versionFile(spuriousVerId),
              JSON.stringify({ ...spuriousSummary, content: rejectedContent }) + "\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            metaStore.writeManifest({
              ...preRejManifest,
              activeVersionId: spuriousVerId,
              currentRevision: rejectedRev,
              versions: [spuriousSummary, ...preRejManifest.versions],
            }),
          );
          // v2.17 recovery restores MEMORY.md AND strips the spurious v2.16.0 import version!
          yield* Effect.promise(() => metaStore.recoverPendingOnly(metaBinding));
          const restoredDisk = yield* Effect.promise(() => metaStore.readDiskMemory(metaBinding));
          const restoredManifest = yield* Effect.promise(() =>
            metaStore.readManifestOrDefault(metaBinding.id),
          );
          expect(restoredDisk.revision).toBe(preRejDisk.revision);
          expect(restoredManifest.currentRevision).toBe(preRejDisk.revision);
          expect(restoredManifest.activeVersionId).toBe(preRejManifest.activeVersionId);
          expect(restoredManifest.versions.some((v) => v.versionId === spuriousVerId)).toBe(false);

          // Rollback on read-only external MEMORY.md (secret/excluded line) is rejected non-destructively!
          const beforeRoVersions = (yield* Effect.promise(() =>
            metaStore.readManifestOrDefault(metaBinding.id),
          )).versions;
          const roDiskContent = "- Keep line\n- api_key=sk-ant-1234567890abcdef\n";
          yield* Effect.promise(() =>
            NodeFSP.writeFile(metaMemPath, roDiskContent, { mode: 0o600 }),
          );
          const roDisk = yield* Effect.promise(() => metaStore.readDiskMemory(metaBinding));
          const roRollback = yield* Effect.promise(() =>
            metaStore.rollbackMemoryVersion({
              binding: metaBinding,
              versionId: beforeRoVersions[0]!.versionId,
              baseRevision: roDisk.revision,
              nowIso,
            }),
          );
          expect(roRollback.conflict).toBe(true);
          expect(yield* Effect.promise(() => NodeFSP.readFile(metaMemPath, "utf8"))).toBe(
            roDiskContent,
          );

          // 5. Equivalent accepted conflicts (`- Prefer green tea` & `• Prefer green tea`) produce 1 active claim
          const dedupDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-r14-dedup-" });
          const dedupHome = assistantHome(dedupDir, "personal");
          const dedupBinding = {
            ...(yield* Effect.promise(dedupHome.initialize)),
            launched: true,
          };
          yield* Effect.promise(() => dedupHome.storeBinding(dedupBinding));
          const dedupStore = memoryVersionStore(dedupDir);
          const dedupMemPath = NodePath.join(dedupHome.directory(dedupBinding), "MEMORY.md");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(dedupMemPath, "- Existing baseline\n", { mode: 0o600 }),
          );
          const dedupDisk = yield* Effect.promise(() => dedupStore.readDiskMemory(dedupBinding));
          const c1 = NodeCrypto.randomUUID();
          const c2 = NodeCrypto.randomUUID();
          const dedupBaseManifest = yield* Effect.promise(() =>
            dedupStore.readManifestOrDefault(dedupBinding.id),
          );
          yield* Effect.promise(() =>
            dedupStore.writeManifest({
              ...dedupBaseManifest,
              currentRevision: dedupDisk.revision,
              pendingConflicts: [
                {
                  conflictId: c1,
                  reason: "contradiction",
                  createdAt: nowIso,
                  baseRevision: dedupDisk.revision,
                  currentText: "",
                  candidateText: "- Prefer green tea",
                  summary: "Proposal 1",
                  observedAt: nowIso,
                  evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                  claimKind: "preference",
                  speaker: "user",
                  sourceFingerprint: sha256Hex("fp-c1"),
                },
                {
                  conflictId: c2,
                  reason: "contradiction",
                  createdAt: nowIso,
                  baseRevision: dedupDisk.revision,
                  currentText: "",
                  candidateText: "• Prefer green tea",
                  summary: "Proposal 2",
                  observedAt: nowIso,
                  evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                  claimKind: "preference",
                  speaker: "user",
                  sourceFingerprint: sha256Hex("fp-c2"),
                },
              ],
            }),
          );
          const dedupSvcLayer = Layer.effect(
            PavraMemoryService.PavraMemoryService,
            PavraMemoryService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir: dedupDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: null,
                resolve: () => Effect.succeed(dedupBinding),
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: dedupBinding,
                    projectId: dedupBinding.projectId,
                    archived: false,
                    threadId: tid,
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getTimelinePage: () =>
                  Effect.succeed({ items: [], hasMore: false, hasEarlier: false }),
                getThreadShell: () =>
                  Effect.succeed({
                    id: dedupBinding.threadId,
                    archivedAt: null,
                    deletedAt: null,
                    activeRunId: null,
                    latestRunCompletedAt: null,
                    latestUserMessageAt: null,
                  }),
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () => Effect.succeed(null),
              } as unknown as JournalWriter.JournalWriter["Service"]),
            ),
          );
          yield* Effect.gen(function* () {
            const memSvc = yield* PavraMemoryService.PavraMemoryService;
            yield* memSvc.command({
              action: "resolveConflict",
              threadId: dedupBinding.threadId,
              conflictId: c1,
              decision: "accept_candidate",
            });
            yield* memSvc.command({
              action: "resolveConflict",
              threadId: dedupBinding.threadId,
              conflictId: c2,
              decision: "accept_candidate",
            });
            const finalClaims = yield* Effect.promise(() => dedupStore.readClaims(dedupBinding.id));
            const activeGreenTea = finalClaims.claims.filter(
              (c) => c.status === "active" && c.text.toLowerCase().includes("green tea"),
            );
            expect(activeGreenTea).toHaveLength(1);
            const memAfter = yield* Effect.promise(() => NodeFSP.readFile(dedupMemPath, "utf8"));
            expect(memAfter.match(/green tea/giu)).toHaveLength(1);
          }).pipe(Effect.provide(dedupSvcLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Round 15/16 regressions: redacted concurrent_edit, privacy-aware roll-forward & multi-version rejected downgrade repair, non-destructive Forget & staging guard, bullet private-note & daily quote exclusions, editorial privacy, mixed directional grounding, cross-run & expired conflict resolution, persistent cleanup resilience, and LRU legacy exclusion cache",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const nowIso = "2026-12-27T11:30:00.000Z";
          const pastIso = "1969-12-20T00:00:00.000Z";

          // 1. Editorial privacy (R15 #8 + UI R16 P1-2 + R15 P3-2)
          const topicId = "topic-r15";
          const editorialThreadId = ThreadId.make("pavra-main-editorial-r15");
          const mkJournal = (title: string, detail: string, topicQuery?: string) => ({
            version: 1 as const,
            bindingId: "binding-editorial-r15",
            threadId: editorialThreadId,
            sequence: 1,
            processedAt: null,
            acknowledged: [],
            refresh: [],
            notes: [],
            feed: [
              {
                id: "a".repeat(64),
                title,
                detail,
                reason: "topic" as const,
                source: topicQuery
                  ? ({
                      kind: "news" as const,
                      topicId,
                      url: "https://example.com/item",
                      publisher: "Example",
                      publishedAt: nowIso,
                    } as const)
                  : ({
                      kind: "message" as const,
                      threadId: editorialThreadId,
                      messageId: MessageId.make("msg-1"),
                    } as const),
                updatedAt: nowIso,
              },
            ],
            ideas: [],
            reminders: [],
            ignored: [],
            topics: topicQuery
              ? [
                  {
                    id: topicId,
                    query: topicQuery,
                    enabled: true,
                    lastCheckedAt: null,
                    failed: false,
                  },
                ]
              : [],
            preferences: {
              autoNotes: true,
              autoBriefs: true,
              importantReminders: true,
              quietFrom: 1320,
              quietUntil: 480,
            },
            briefing: { read: [], feedback: [], signals: [], focus: "" },
          });
          for (const [title, detail, topicQuery] of [
            ["Daily digest", "General news", "I am allergic to peanuts"],
            ["Daily digest", "General news", "My daughter is allergic to peanuts"],
            ["Daily digest", "General news", "我有偏头痛"],
            ["Daily digest", "General news", "张三有偏头痛"],
            ["Daily digest", "General news", "王芳做了肾移植"],
          ] as const) {
            const conv = mkJournal(title, detail, topicQuery);
            const next = applyBriefChange(
              conv,
              conv,
              { action: "briefFeedback", itemId: "a".repeat(64), kind: "irrelevant" },
              nowIso,
            );
            expect(next && next !== "unchanged").toBe(true);
            const guidance = buildFeedGuidanceBlock({
              feedBriefText: undefined,
              briefing: next && next !== "unchanged" ? next.briefing : undefined,
              savedExcerpts: [],
              tasteSignals: null,
            });
            expect(guidance ?? "").not.toContain("allergic");
            expect(guidance ?? "").not.toContain("peanuts");
            expect(guidance ?? "").not.toContain("daughter");
            expect(guidance ?? "").not.toContain("偏头");
            expect(guidance ?? "").not.toContain("头痛");
            expect(guidance ?? "").not.toContain("肾移");
            expect(guidance ?? "").not.toContain("移植");
          }
          // Legacy v2.16.0 signals (sanitizedV2 absent) with stopword-dropped / 8-term truncated tokens
          const legacyGuidance = buildFeedGuidanceBlock({
            feedBriefText: undefined,
            briefing: {
              read: [],
              feedback: [],
              focus: "",
              signals: [
                {
                  itemId: "b".repeat(64),
                  kind: "irrelevant",
                  sourceKind: "news",
                  reason: "topic",
                  terms: ["daily", "summary", "weather", "report", "send", "mail", "jane", "maple"],
                  updatedAt: nowIso,
                },
                {
                  itemId: "c".repeat(64),
                  kind: "irrelevant",
                  sourceKind: "news",
                  reason: "topic",
                  terms: ["jane", "heart"],
                  updatedAt: nowIso,
                },
              ],
            },
            savedExcerpts: [],
            tasteSignals: null,
          });
          expect(legacyGuidance).toBeNull();
          // Benign Chinese recurring purchase with adjacent fields MUST still pass
          const benignConv = mkJournal("消费", "购物", "每天买2袋咖啡豆");
          const benignNext = applyBriefChange(
            benignConv,
            benignConv,
            { action: "briefFeedback", itemId: "a".repeat(64), kind: "irrelevant" },
            nowIso,
          );
          expect(benignNext && benignNext !== "unchanged").toBe(true);
          const benignGuidance = buildFeedGuidanceBlock({
            feedBriefText: undefined,
            briefing: benignNext && benignNext !== "unchanged" ? benignNext.briefing : undefined,
            savedExcerpts: [],
            tasteSignals: null,
          });
          expect(benignGuidance ?? "").toContain("咖啡");

          // 2. Mixed directional route + modifier tails + unknown adverb grounding (R15 #9)
          const mkDirSnap = (text: string) => ({
            jobId: NodeCrypto.randomUUID(),
            bindingId: NodeCrypto.randomUUID(),
            baseRevision: sha256Hex(""),
            exclusionEpoch: 0,
            currentMemory: "",
            policyVersion: 1 as const,
            cursorAt: null,
            cursorSeq: 0,
            cursorLastId: null,
            nextCursorAt: nowIso,
            nextCursorSeq: 1,
            nextCursorLastId: "sig-0",
            signals: [
              {
                index: 0,
                signalId: "sig-0",
                seqMs: Date.parse(nowIso),
                observedAt: nowIso,
                evidenceHandle: { sourceKind: "memory" as const, observedAt: nowIso },
                userText: text,
              },
            ],
            activeClaims: [],
            exclusions: { contentHashes: new Set<string>(), sourceHandleHashes: new Set<string>() },
            rejectedFingerprints: new Set<string>(),
          });
          const mixedSnap = mkDirSnap("I walked from Rome to Milan. I ran to Paris.");
          const mixedPlan = consolidateDreamCandidates(
            mixedSnap,
            parseDreamCandidates(mixedSnap, [
              {
                index: 0,
                headline: "fact|high|auto|user",
                note: "I walked from Rome to Milan. I ran from Paris.",
                reason: "I walked from Rome to Milan. I ran to Paris.",
                update: "- I walked from Rome to Milan. I ran from Paris.",
                idea: "",
              },
            ]),
            nowIso,
          );
          expect(mixedPlan.newClaims).toHaveLength(0);
          expect(mixedPlan.conflicts.length).toBeGreaterThanOrEqual(1);

          for (const tail of ["alone yesterday", "nonstop yesterday", "unassisted yesterday"]) {
            const tailSnap = mkDirSnap(`I ran from Paris to Berlin ${tail}.`);
            const tailPlan = consolidateDreamCandidates(
              tailSnap,
              parseDreamCandidates(tailSnap, [
                {
                  index: 0,
                  headline: "fact|high|auto|user",
                  note: `I ran to Paris ${tail}.`,
                  reason: `I ran from Paris to Berlin ${tail}.`,
                  update: `- I ran to Paris ${tail}.`,
                  idea: "",
                },
              ]),
              nowIso,
            );
            expect(tailPlan.newClaims).toHaveLength(0);
            expect(tailPlan.conflicts.length).toBeGreaterThanOrEqual(1);
          }

          // 3. Dreaming concurrent_edit redacts synthetic password field before queuing/persisting (R15 #1)
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-r15-" });
          const home = assistantHome(stateDir, "personal");
          const binding = { ...(yield* Effect.promise(home.initialize)), launched: true };
          yield* Effect.promise(() => home.storeBinding(binding));
          const homeDir = home.directory(binding);
          const memPath = NodePath.join(homeDir, "MEMORY.md");
          const secretToken = "P4ssw0rd_Synth_Token_998877";
          yield* Effect.promise(() =>
            NodeFSP.writeFile(memPath, `- Prefer quiet flights\n- password=${secretToken}\n`, {
              mode: 0o600,
            }),
          );
          const snapSecret = yield* Effect.promise(() =>
            buildDreamingSnapshot({
              stateDir,
              binding,
              mainThreadId: binding.threadId,
              exchanges: [
                {
                  request: {
                    threadId: binding.threadId,
                    messageId: MessageId.make("m-secret-u1"),
                    text: "I prefer matcha lattes in the afternoon.",
                    updatedAt: "2026-12-27T11:29:00.000Z",
                  },
                  answer: {
                    threadId: binding.threadId,
                    messageId: MessageId.make("m-secret-a1"),
                    text: "Noted your afternoon matcha preference.",
                    updatedAt: nowIso,
                  },
                },
              ],
              nowIso,
            }),
          );
          expect(snapSecret).not.toBeNull();
          expect(snapSecret!.currentMemory).not.toContain(secretToken);
          const secretPlan = consolidateDreamCandidates(
            snapSecret!,
            parseDreamCandidates(snapSecret!, [
              {
                index: 0,
                headline: "preference|high|auto|user",
                note: "Prefer matcha lattes in the afternoon",
                reason: "I prefer matcha lattes in the afternoon.",
                update: "- Prefer matcha lattes in the afternoon",
                idea: "",
              },
            ]),
            nowIso,
          );
          const committedSecret = yield* Effect.promise(() =>
            commitDreamingPlan({
              stateDir,
              binding,
              snapshot: snapSecret!,
              plan: secretPlan,
              startedAt: nowIso,
              nowIso,
              nowDate: nowIso.slice(0, 10),
            }),
          );
          const concurrentConflict = committedSecret.manifest.pendingConflicts.find(
            (c) => c.reason === "concurrent_edit",
          );
          expect(concurrentConflict).toBeDefined();
          expect(concurrentConflict?.currentText).not.toContain(secretToken);
          expect(concurrentConflict?.candidateText).not.toContain(secretToken);
          expect(concurrentConflict?.candidateMemoryContent ?? "").not.toContain(secretToken);
          const rawManifestOnDisk = yield* Effect.promise(() =>
            NodeFSP.readFile(memoryStatePaths(stateDir, binding.id).manifestFile, "utf8"),
          );
          expect(rawManifestOnDisk).not.toContain(secretToken);

          // 4. Roll-forward MUST NOT overwrite newer Pause / Forget privacy state (R15 #2)
          const rfDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-r15-rf-" });
          const rfHome = assistantHome(rfDir, "personal");
          const rfBinding = { ...(yield* Effect.promise(rfHome.initialize)), launched: true };
          yield* Effect.promise(() => rfHome.storeBinding(rfBinding));
          const rfStore = memoryVersionStore(rfDir);
          const rfMemPath = NodePath.join(rfHome.directory(rfBinding), "MEMORY.md");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(rfMemPath, "- Baseline fact\n", { mode: 0o600 }),
          );
          const rfInit = yield* Effect.promise(() => rfStore.recover(rfBinding, nowIso));
          const rfDisk0 = yield* Effect.promise(() => rfStore.readDiskMemory(rfBinding));
          const rfClaimId = NodeCrypto.randomUUID();
          const rfStaged = yield* Effect.promise(() =>
            rfStore
              .commitDreamingTransaction({
                binding: rfBinding,
                expectedBaseRevision: rfDisk0.revision,
                rollForwardOnCrash: true,
                nowIso,
                memoryUpdate: {
                  content: "- Baseline fact\n- Prefer hibiscus tea",
                  summary: "Dreaming roll-forward",
                  nowIso,
                },
                claimsStore: {
                  version: 1,
                  bindingId: rfBinding.id,
                  claims: [
                    {
                      claimId: rfClaimId,
                      kind: "preference",
                      salience: "high",
                      confidence: 0.9,
                      speaker: "user",
                      text: "Prefer hibiscus tea",
                      memoryLine: "- Prefer hibiscus tea",
                      evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                      status: "active",
                      createdAt: nowIso,
                      updatedAt: nowIso,
                    },
                  ],
                },
                buildNextManifest: (m) => m,
                simulateCrashAfterStage: async () => {
                  throw new Error("SIMULATED_INTERRUPT");
                },
              })
              .then(
                () => false,
                () => true,
              ),
          );
          expect(rfStaged).toBe(true);
          // Simulate v2.16.0 setPaused(true) + Forget bumping exclusionEpoch after interrupt
          yield* Effect.promise(() =>
            rfStore.writeManifest({
              ...rfInit,
              memoryPaused: true,
              pausedRanges: [{ from: nowIso, until: null }],
              exclusionEpoch: 1,
            }),
          );
          yield* Effect.promise(() =>
            rfStore.writeExclusions({
              version: 1,
              bindingId: rfBinding.id,
              exclusions: [
                {
                  id: NodeCrypto.randomUUID(),
                  scopeKey: `binding:${rfBinding.id}`,
                  contentHash: fingerprintMemoryContent("Prefer hibiscus tea"),
                  createdAt: nowIso,
                },
              ],
            }),
          );
          yield* Effect.promise(() => rfStore.recoverPendingOnly(rfBinding));
          const rfManifestAfter = yield* Effect.promise(() =>
            rfStore.readManifestOrDefault(rfBinding.id),
          );
          const rfDiskAfter = yield* Effect.promise(() => rfStore.readDiskMemory(rfBinding));
          expect(rfManifestAfter.memoryPaused).toBe(true);
          expect(rfManifestAfter.pausedRanges?.length).toBe(1);
          expect(rfManifestAfter.exclusionEpoch).toBe(1);
          expect(rfDiskAfter.content).not.toContain("hibiscus");

          // 5. Rejected downgrade history repair: index > 0 after intervening save AND retry after memory already restored (R15 #3)
          const rejTxId = NodeCrypto.randomUUID();
          const rejVerId = NodeCrypto.randomUUID();
          const spuriousId = NodeCrypto.randomUUID();
          const newerSaveId = NodeCrypto.randomUUID();
          const rejContent = "- Baseline fact\n- Rejected write";
          const rejRev = sha256Hex(rejContent);
          const newerContent = "- Baseline fact\n- Legit v2.16 owner save";
          const newerRev = sha256Hex(newerContent);
          const rfPaths = memoryStatePaths(rfDir, rfBinding.id);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(rfPaths.rollbackFile(rejTxId, "memory"), rfDisk0.content, {
              mode: 0o600,
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              rfPaths.pendingTxV2File,
              JSON.stringify({
                version: 2,
                txId: rejTxId,
                bindingId: rfBinding.id,
                expectedBaseRevision: rfDisk0.revision,
                policy: "rollback_unless_committed",
                nowIso,
                memoryContent: rejContent,
                versionId: rejVerId,
                rollback: { memory: { state: "file", backupPart: "memory" } },
                manifest: {
                  ...rfInit,
                  activeVersionId: rejVerId,
                  currentRevision: rejRev,
                },
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          const spuriousSummary = {
            versionId: spuriousId,
            revision: rejRev,
            createdAt: nowIso,
            actor: "import" as const,
            summary: "Imported rejected edit",
            lineCount: 2,
            charCount: rejContent.length,
          };
          const newerSummary = {
            versionId: newerSaveId,
            revision: newerRev,
            createdAt: "2026-12-27T11:31:00.000Z",
            actor: "user" as const,
            summary: "Owner save",
            lineCount: 2,
            charCount: newerContent.length,
          };
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              rfPaths.versionFile(spuriousId),
              JSON.stringify({ ...spuriousSummary, content: rejContent }) + "\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() => NodeFSP.writeFile(rfMemPath, newerContent, { mode: 0o600 }));
          yield* Effect.promise(() =>
            rfStore.writeManifest({
              ...rfManifestAfter,
              activeVersionId: newerSaveId,
              currentRevision: newerRev,
              versions: [newerSummary, spuriousSummary, ...rfInit.versions],
            }),
          );
          yield* Effect.promise(() => rfStore.recoverPendingOnly(rfBinding));
          const afterDowngradeRepair = yield* Effect.promise(() =>
            rfStore.readManifestOrDefault(rfBinding.id),
          );
          expect(afterDowngradeRepair.versions.some((v) => v.versionId === spuriousId)).toBe(false);
          expect(afterDowngradeRepair.versions.some((v) => v.versionId === newerSaveId)).toBe(true);
          expect(yield* Effect.promise(() => NodeFSP.readFile(rfMemPath, "utf8"))).toBe(
            newerContent,
          );

          // 6. External edit during staging returns conflict:true and preserves disk (R15 #5)
          const preStageDisk = yield* Effect.promise(() => rfStore.readDiskMemory(rfBinding));
          const extDuringStage = "- External edit written during staging\n";
          const stageRes = yield* Effect.promise(() =>
            rfStore.commitDreamingTransaction({
              binding: rfBinding,
              expectedBaseRevision: preStageDisk.revision,
              requireBaseRevisionMatch: true,
              nowIso,
              memoryUpdate: {
                content: "- Should conflict instead of clobbering",
                summary: "Should conflict",
                nowIso,
              },
              buildNextManifest: (m) => m,
              simulateCrashAfterStage: async () => {
                await NodeFSP.writeFile(rfMemPath, extDuringStage, { mode: 0o600 });
              },
            }),
          );
          expect(stageRes.conflict).toBe(true);
          expect(yield* Effect.promise(() => NodeFSP.readFile(rfMemPath, "utf8"))).toBe(
            extDuringStage,
          );

          // 7. Full service regressions: non-destructive side & stale Forget, main Forget on filtered MEMORY.md,
          //    bullet private-note Forget + daily quote exclusion after claim pruning, cross-run conflict dedup,
          //    expired active claim conflict acceptance, and persistent cleanup resilience (R15 #4, #6, #7, #10, #11)
          const svcDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-r15-svc-" });
          const svcHome = assistantHome(svcDir, "personal");
          const svcBinding = { ...(yield* Effect.promise(svcHome.initialize)), launched: true };
          yield* Effect.promise(() => svcHome.storeBinding(svcBinding));
          const svcStore = memoryVersionStore(svcDir);
          const svcHomeDir = svcHome.directory(svcBinding);
          const svcMemPath = NodePath.join(svcHomeDir, "MEMORY.md");
          const sideTid = sideChatThreadId(NodeCrypto.randomUUID());

          const svcLayer = Layer.effect(
            PavraMemoryService.PavraMemoryService,
            PavraMemoryService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir: svcDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: null,
                resolve: () => Effect.succeed(svcBinding),
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: svcBinding,
                    projectId:
                      tid === svcBinding.threadId
                        ? svcBinding.projectId
                        : sideChatProjectId(svcBinding, tid),
                    archived: false,
                    threadId: tid,
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getTimelinePage: () =>
                  Effect.succeed({ items: [], hasMore: false, hasEarlier: false }),
                getThreadShell: (tid: ThreadId) =>
                  Effect.succeed({
                    id: tid,
                    archivedAt: null,
                    deletedAt: null,
                    activeRunId: null,
                    latestRunCompletedAt: null,
                    latestUserMessageAt: null,
                  }),
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () => Effect.succeed(null),
              } as unknown as JournalWriter.JournalWriter["Service"]),
            ),
          );

          yield* Effect.gen(function* () {
            const memSvc = yield* PavraMemoryService.PavraMemoryService;

            // 7a. Side-chat Forget & stale main Forget NEVER rewrite unrelated filtered main MEMORY.md
            const filteredMainRaw = "- Prefer oolong tea\n- api_key=sk-ant-999888777666555444\n";
            yield* Effect.promise(() =>
              NodeFSP.writeFile(svcMemPath, filteredMainRaw, { mode: 0o600 }),
            );
            const sideConv = conversationFile(svcDir, svcBinding, sideTid);
            const sideBase = yield* Effect.promise(() => sideConv.read());
            yield* Effect.promise(() =>
              sideConv.write({
                ...sideBase,
                sequence: 1,
                notes: [
                  {
                    id: "1".repeat(64),
                    summary: "Side note about kite surfing",
                    source: { kind: "message", threadId: sideTid, messageId: MessageId.make("m1") },
                    updatedAt: nowIso,
                  },
                ],
              }),
            );
            const sidePlan = yield* memSvc.command({
              action: "planForget",
              threadId: sideTid,
              query: "kite surfing",
            });
            expect(sidePlan.kind).toBe("forgetPlan");
            if (sidePlan.kind === "forgetPlan") {
              yield* memSvc.command({
                action: "executeForget",
                threadId: sideTid,
                planId: sidePlan.plan.planId,
                targetIds: sidePlan.plan.targets.map((t) => t.targetId),
              });
            }
            expect(yield* Effect.promise(() => NodeFSP.readFile(svcMemPath, "utf8"))).toBe(
              filteredMainRaw,
            );

            // 7b. Main Forget selecting MEMORY line + matching private note on filtered MEMORY.md succeeds cleanly
            const mainConv = conversationFile(svcDir, svcBinding, svcBinding.threadId);
            const mainBase = yield* Effect.promise(() => mainConv.read());
            yield* Effect.promise(() =>
              mainConv.write({
                ...mainBase,
                sequence: 1,
                notes: [
                  {
                    id: "2".repeat(64),
                    summary: "Prefer oolong tea",
                    source: {
                      kind: "message",
                      threadId: svcBinding.threadId,
                      messageId: MessageId.make("m-oolong"),
                    },
                    updatedAt: nowIso,
                  },
                  {
                    id: "3".repeat(64),
                    summary: "• Prefer jasmine tea",
                    source: {
                      kind: "message",
                      threadId: svcBinding.threadId,
                      messageId: MessageId.make("m-jas-1"),
                    },
                    updatedAt: nowIso,
                  },
                  {
                    id: "4".repeat(64),
                    summary: "Prefer jasmine tea",
                    source: {
                      kind: "message",
                      threadId: svcBinding.threadId,
                      messageId: MessageId.make("m-jas-2"),
                    },
                    updatedAt: nowIso,
                  },
                ],
              }),
            );
            const oolongPlan = yield* memSvc.command({
              action: "planForget",
              threadId: svcBinding.threadId,
              query: "oolong",
            });
            expect(oolongPlan.kind).toBe("forgetPlan");
            if (oolongPlan.kind === "forgetPlan") {
              const execRes = yield* memSvc.command({
                action: "executeForget",
                threadId: svcBinding.threadId,
                planId: oolongPlan.plan.planId,
                targetIds: oolongPlan.plan.targets.map((t) => t.targetId),
              });
              expect(execRes.kind).toBe("forgetReceipt");
            }
            const memAfterOolong = yield* Effect.promise(() =>
              NodeFSP.readFile(svcMemPath, "utf8"),
            );
            expect(memAfterOolong).not.toContain("oolong");

            // 7c. Forgetting bullet-form private note (`• Prefer jasmine tea`) blocks independently sourced
            //     plain-text note, claims quoting it, explainClaim, AND daily quote search after claim pruning!
            const quoteClaimId = NodeCrypto.randomUUID();
            yield* Effect.promise(() =>
              svcStore.writeClaims({
                version: 1,
                bindingId: svcBinding.id,
                claims: [
                  {
                    claimId: quoteClaimId,
                    kind: "preference",
                    salience: "high",
                    confidence: 0.9,
                    speaker: "user",
                    text: "Evening tea routine",
                    quote: "Prefer jasmine tea",
                    evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                    status: "active",
                    createdAt: nowIso,
                    updatedAt: nowIso,
                  },
                ],
              }),
            );
            const dailyAnchor = yield* Effect.promise(() =>
              appendDailyMemoryEntry({
                stateDir: svcDir,
                binding: svcBinding,
                threadId: svcBinding.threadId,
                observedAt: nowIso,
                speaker: "user",
                kind: "preference",
                text: "Evening tea routine",
                quote: "Prefer jasmine tea",
                handleKey: "note:independent:999",
                claimId: quoteClaimId,
              }),
            );
            const jasPlan = yield* memSvc.command({
              action: "planForget",
              threadId: svcBinding.threadId,
              query: "jasmine tea",
            });
            expect(jasPlan.kind).toBe("forgetPlan");
            if (jasPlan.kind === "forgetPlan") {
              const bulletOnly = jasPlan.plan.targets.filter(
                (t) => t.locationKind === "private_note" && t.excerpt.includes("•"),
              );
              expect(bulletOnly.length).toBeGreaterThanOrEqual(1);
              yield* memSvc.command({
                action: "executeForget",
                threadId: svcBinding.threadId,
                planId: jasPlan.plan.planId,
                targetIds: bulletOnly.map((t) => t.targetId),
              });
            }
            // Prune claims.json (simulating a subsequent unrelated Dreaming cycle)
            yield* Effect.promise(() =>
              svcStore.writeClaims({ version: 1, bindingId: svcBinding.id, claims: [] }),
            );
            const dailySearch = yield* Effect.promise(() =>
              searchScopedMemory({
                stateDir: svcDir,
                binding: svcBinding,
                threadId: svcBinding.threadId,
                query: "jasmine tea",
                kinds: ["daily_note", "private_note", "claim"],
              }),
            );
            expect(dailySearch.results).toHaveLength(0);
            const dailyGet = yield* Effect.promise(() =>
              getScopedMemoryRef({
                stateDir: svcDir,
                binding: svcBinding,
                threadId: svcBinding.threadId,
                ref: `daily_note:${svcBinding.threadId}:${dailyAnchor.sourcePath.replace(/^memory\//u, "")}:${dailyAnchor.entryId}`,
              }),
            );
            expect(dailyGet.found).toBe(false);

            // 7d. Cross-run conflict deduplication (`- Prefer sencha` then `• Prefer sencha`) + expired active claim acceptance
            //     WITH the expired bullet still present on disk (P2 #11) and genuine 1969 expiry under TestClock (P3-2)
            yield* Effect.promise(() =>
              NodeFSP.writeFile(svcMemPath, "- Baseline memory\n- Prefer sencha\n", {
                mode: 0o600,
              }),
            );
            const expClaimId = NodeCrypto.randomUUID();
            yield* Effect.promise(() =>
              svcStore.writeClaims({
                version: 1,
                bindingId: svcBinding.id,
                claims: [
                  {
                    claimId: expClaimId,
                    kind: "preference",
                    salience: "high",
                    confidence: 0.9,
                    speaker: "user",
                    text: "Prefer sencha",
                    memoryLine: "- Prefer sencha",
                    evidenceHandles: [{ sourceKind: "memory", observedAt: pastIso }],
                    status: "active",
                    validUntil: pastIso,
                    createdAt: pastIso,
                    updatedAt: pastIso,
                  },
                ],
              }),
            );
            const s1 = yield* Effect.promise(() =>
              buildDreamingSnapshot({
                stateDir: svcDir,
                binding: svcBinding,
                mainThreadId: svcBinding.threadId,
                exchanges: [
                  {
                    request: {
                      threadId: svcBinding.threadId,
                      messageId: MessageId.make("m-sencha-1-u"),
                      text: "Maybe I prefer sencha",
                      updatedAt: "2026-12-27T11:25:00.000Z",
                    },
                    answer: {
                      threadId: svcBinding.threadId,
                      messageId: MessageId.make("m-sencha-1-a"),
                      text: "Okay",
                      updatedAt: "2026-12-27T11:26:00.000Z",
                    },
                  },
                ],
                nowIso,
              }),
            );
            expect(s1).not.toBeNull();
            const cfBase = {
              conflictId: NodeCrypto.randomUUID(),
              reason: "contradiction" as const,
              createdAt: nowIso,
              baseRevision: s1!.baseRevision,
              currentText: "",
              candidateText: "- Prefer sencha",
              summary: "Run 1",
              observedAt: nowIso,
              evidenceHandles: [{ sourceKind: "memory" as const, observedAt: nowIso }],
              claimKind: "preference" as const,
              speaker: "user" as const,
              sourceFingerprint: sha256Hex("sencha-run-1"),
            };
            yield* Effect.promise(() =>
              commitDreamingPlan({
                stateDir: svcDir,
                binding: svcBinding,
                snapshot: s1!,
                plan: {
                  nextMemoryContent: s1!.currentMemory,
                  memoryChanged: false,
                  newClaims: [],
                  updatedClaims: s1!.activeClaims,
                  conflicts: [cfBase],
                  supersededCount: 0,
                },
                startedAt: nowIso,
                nowIso,
                nowDate: nowIso.slice(0, 10),
              }),
            );
            const s2 = yield* Effect.promise(() =>
              buildDreamingSnapshot({
                stateDir: svcDir,
                binding: svcBinding,
                mainThreadId: svcBinding.threadId,
                exchanges: [
                  {
                    request: {
                      threadId: svcBinding.threadId,
                      messageId: MessageId.make("m-sencha-2-u"),
                      text: "Also maybe prefer sencha",
                      updatedAt: "2026-12-27T11:27:00.000Z",
                    },
                    answer: {
                      threadId: svcBinding.threadId,
                      messageId: MessageId.make("m-sencha-2-a"),
                      text: "Okay",
                      updatedAt: "2026-12-27T11:28:00.000Z",
                    },
                  },
                ],
                nowIso,
              }),
            );
            expect(s2).not.toBeNull();
            const r2 = yield* Effect.promise(() =>
              commitDreamingPlan({
                stateDir: svcDir,
                binding: svcBinding,
                snapshot: s2!,
                plan: {
                  nextMemoryContent: s2!.currentMemory,
                  memoryChanged: false,
                  newClaims: [],
                  updatedClaims: s2!.activeClaims,
                  conflicts: [
                    {
                      ...cfBase,
                      conflictId: NodeCrypto.randomUUID(),
                      candidateText: "• Prefer sencha",
                      summary: "Run 2",
                      sourceFingerprint: sha256Hex("sencha-run-2"),
                    },
                  ],
                  supersededCount: 0,
                },
                startedAt: nowIso,
                nowIso,
                nowDate: nowIso.slice(0, 10),
              }),
            );
            const senchaConflicts = r2.manifest.pendingConflicts.filter((c) =>
              c.candidateText.toLowerCase().includes("sencha"),
            );
            expect(senchaConflicts).toHaveLength(1);
            // P3-1: duplicate-only run reports 0 newly queued conflicts
            expect(r2.summary.conflictsQueued).toBe(0);

            // Accepting that conflict replaces the expired active claim so 1 effective active claim & visible bullet remain
            const snapAfterAccept = yield* memSvc.command({
              action: "resolveConflict",
              threadId: svcBinding.threadId,
              conflictId: senchaConflicts[0]!.conflictId,
              decision: "accept_candidate",
            });
            expect(snapAfterAccept.kind).toBe("state");
            if (snapAfterAccept.kind === "state") {
              const activeSencha = snapAfterAccept.snapshot.claims.filter(
                (c) => c.status === "active" && c.text.toLowerCase().includes("sencha"),
              );
              expect(activeSencha).toHaveLength(1);
              expect(snapAfterAccept.snapshot.content).toContain("- Prefer sencha");
              expect(snapAfterAccept.snapshot.contentReadOnly ?? false).toBe(false);
            }
          }).pipe(Effect.provide(svcLayer));

          // 8. Legacy exclusion cache handles >64 legacy hashes and 5,001 quoted daily entries with fast warm reads (R15 P3-1 / UI R16 P2-4 / R17 #14)
          const sixtyFiveLegacy = new Set<string>(
            Array.from({ length: 65 }, (_, i) =>
              fingerprintMemoryContent(`• Legacy forgotten item ${i}`),
            ),
          );
          const fiveThousandQuotedDaily = Array.from(
            { length: 5_001 },
            (_, i) =>
              `- [12:00:00] (preference) Daily note entry ${i} — "Quoted user sentence number ${i}" <!-- pavra-entry:d-${i} -->`,
          ).join("\n");
          // Warm across rebuilt lookup objects and verify exact matching for the 65th legacy bullet
          filterExcludedMemoryLines(fiveThousandQuotedDaily, {
            contentHashes: sixtyFiveLegacy,
            legacyContentHashes: sixtyFiveLegacy,
            sourceHandleHashes: new Set(),
          });
          const rebuiltSixtyFive = new Set<string>(sixtyFiveLegacy);
          const filteredWarm = filterExcludedMemoryLines(
            `${fiveThousandQuotedDaily}\n- [12:00:01] (preference) Legacy forgotten item 64 <!-- pavra-entry:d-hit -->`,
            {
              contentHashes: rebuiltSixtyFive,
              legacyContentHashes: rebuiltSixtyFive,
              sourceHandleHashes: new Set(),
            },
          );
          expect(filteredWarm.removedCount).toBe(1);
          expect(filteredWarm.content).not.toContain("Legacy forgotten item 64");

          // 9. Round 16 Backend + Round 17 UI/UX regressions:
          //    (a) Editorial privacy: fresh cancers/heart-attack/murmur/lung-transplant/capitalized My daughter intolerance
          //        + legacy 8-term truncated & Han bigram signals
          for (const phrase of [
            "张三有肺癌",
            "我爸上周心梗了",
            "王芳做了肺移植",
            "I have a heart murmur",
            "My daughter has severe peanut intolerance",
          ]) {
            expect(sanitizeSavedExcerptForEditorial(phrase)).toBeNull();
            const conv = mkJournal("Daily digest", "General news", phrase);
            const next = applyBriefChange(
              conv,
              conv,
              { action: "briefFeedback", itemId: "a".repeat(64), kind: "irrelevant" },
              nowIso,
            );
            expect(next && next !== "unchanged").toBe(true);
            const g = buildFeedGuidanceBlock({
              feedBriefText: undefined,
              briefing: next && next !== "unchanged" ? next.briefing : undefined,
              savedExcerpts: [],
              tasteSignals: null,
            });
            expect(g).toBeNull();
          }
          expect(
            buildFeedGuidanceBlock({
              feedBriefText: undefined,
              briefing: {
                read: [],
                feedback: [],
                focus: "",
                signals: [
                  {
                    itemId: "d".repeat(64),
                    kind: "irrelevant",
                    sourceKind: "news",
                    reason: "topic",
                    terms: ["daily", "digest", "general", "news", "王芳", "芳做", "做了", "了肾"],
                    updatedAt: nowIso,
                  },
                  {
                    itemId: "e".repeat(64),
                    kind: "irrelevant",
                    sourceKind: "news",
                    reason: "topic",
                    terms: [
                      "daily",
                      "digest",
                      "general",
                      "news",
                      "sherlock",
                      "holmes",
                      "live",
                      "221b",
                    ],
                    updatedAt: nowIso,
                  },
                ],
              },
              savedExcerpts: [],
              tasteSignals: null,
            }),
          ).toBeNull();

          // (b) P2 #10: Long route modifiers (>25 chars) still trigger directional grounding check
          const longTailSnap = mkDirSnap(
            "I ran from Paris to Berlin completely unassisted yesterday.",
          );
          const longTailPlan = consolidateDreamCandidates(
            longTailSnap,
            parseDreamCandidates(longTailSnap, [
              {
                index: 0,
                headline: "fact|high|auto|user",
                note: "I ran to Paris completely unassisted yesterday.",
                reason: "I ran from Paris to Berlin completely unassisted yesterday.",
                update: "- I ran to Paris completely unassisted yesterday.",
                idea: "",
              },
            ]),
            nowIso,
          );
          expect(longTailPlan.newClaims).toHaveLength(0);
          expect(longTailPlan.conflicts.length).toBeGreaterThanOrEqual(1);

          // (c) P1 #1 & P2 #13: Dreaming staging-conflict fallback redacts external password & handles oversized file
          const fbDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-r16-fb-" });
          const fbHome = assistantHome(fbDir, "personal");
          const fbBinding = { ...(yield* Effect.promise(fbHome.initialize)), launched: true };
          yield* Effect.promise(() => fbHome.storeBinding(fbBinding));
          const fbMemPath = NodePath.join(fbHome.directory(fbBinding), "MEMORY.md");
          yield* Effect.promise(() => NodeFSP.writeFile(fbMemPath, "- Initial\n", { mode: 0o600 }));
          const fbSnap = yield* Effect.promise(() =>
            buildDreamingSnapshot({
              stateDir: fbDir,
              binding: fbBinding,
              mainThreadId: fbBinding.threadId,
              exchanges: [
                {
                  request: {
                    threadId: fbBinding.threadId,
                    messageId: MessageId.make("m-fb-1"),
                    text: "I prefer earl grey tea.",
                    updatedAt: "2026-12-27T11:20:00.000Z",
                  },
                  answer: {
                    threadId: fbBinding.threadId,
                    messageId: MessageId.make("m-fb-2"),
                    text: "Got it.",
                    updatedAt: nowIso,
                  },
                },
              ],
              nowIso,
            }),
          );
          expect(fbSnap).not.toBeNull();
          const fbPlan = consolidateDreamCandidates(
            fbSnap!,
            parseDreamCandidates(fbSnap!, [
              {
                index: 0,
                headline: "preference|high|auto|user",
                note: "Prefer earl grey tea",
                reason: "I prefer earl grey tea.",
                update: "- Prefer earl grey tea",
                idea: "",
              },
            ]),
            nowIso,
          );
          const stagingSecret = "StagedP4ss_Secret_774411";
          const fbRes = yield* Effect.promise(() =>
            commitDreamingPlan({
              stateDir: fbDir,
              binding: fbBinding,
              snapshot: fbSnap!,
              plan: fbPlan,
              startedAt: nowIso,
              nowIso,
              nowDate: nowIso.slice(0, 10),
              simulateCrashAfterStage: async () => {
                await NodeFSP.writeFile(fbMemPath, `- Initial\n- password=${stagingSecret}\n`, {
                  mode: 0o600,
                });
              },
            }),
          );
          expect(fbRes.summary.outcome).toBe("conflict_queued");
          const fbRawManifest = yield* Effect.promise(() =>
            NodeFSP.readFile(memoryStatePaths(fbDir, fbBinding.id).manifestFile, "utf8"),
          );
          expect(fbRawManifest).not.toContain(stagingSecret);

          // Oversized file written during staging must NOT throw out of commitDreamingPlan (P2 #13)
          yield* Effect.promise(() => NodeFSP.writeFile(fbMemPath, "- Reset\n", { mode: 0o600 }));
          const fbSnap2 = yield* Effect.promise(() =>
            buildDreamingSnapshot({
              stateDir: fbDir,
              binding: fbBinding,
              mainThreadId: fbBinding.threadId,
              exchanges: [
                {
                  request: {
                    threadId: fbBinding.threadId,
                    messageId: MessageId.make("m-fb-3"),
                    text: "I prefer chamomile tea.",
                    updatedAt: "2026-12-27T11:21:00.000Z",
                  },
                  answer: {
                    threadId: fbBinding.threadId,
                    messageId: MessageId.make("m-fb-4"),
                    text: "Got it.",
                    updatedAt: "2026-12-27T11:31:00.000Z",
                  },
                },
              ],
              nowIso: "2026-12-27T11:31:00.000Z",
            }),
          );
          expect(fbSnap2).not.toBeNull();
          const fbPlan2 = consolidateDreamCandidates(
            fbSnap2!,
            parseDreamCandidates(fbSnap2!, [
              {
                index: 0,
                headline: "preference|high|auto|user",
                note: "Prefer chamomile tea",
                reason: "I prefer chamomile tea.",
                update: "- Prefer chamomile tea",
                idea: "",
              },
            ]),
            "2026-12-27T11:31:00.000Z",
          );
          const oversizedRes = yield* Effect.promise(() =>
            commitDreamingPlan({
              stateDir: fbDir,
              binding: fbBinding,
              snapshot: fbSnap2!,
              plan: fbPlan2,
              startedAt: "2026-12-27T11:31:00.000Z",
              nowIso: "2026-12-27T11:31:00.000Z",
              nowDate: nowIso.slice(0, 10),
              simulateCrashAfterStage: async () => {
                await NodeFSP.writeFile(fbMemPath, "x".repeat(17_000), { mode: 0o600 });
              },
            }),
          );
          expect(oversizedRes.summary.outcome).toBe("conflict_queued");

          // (d) P1 #2, #4, #5: rollback_unless_committed preserves Forget; partial Dreaming rollback
          //     restores superseded claim to active; pre-tx import version ID is preserved!
          const recDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-r16-rec-" });
          const recHome = assistantHome(recDir, "personal");
          const recBinding = { ...(yield* Effect.promise(recHome.initialize)), launched: true };
          yield* Effect.promise(() => recHome.storeBinding(recBinding));
          const recStore = memoryVersionStore(recDir);
          const recMemPath = NodePath.join(recHome.directory(recBinding), "MEMORY.md");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(recMemPath, "- Original import\n", { mode: 0o600 }),
          );
          const recInit = yield* Effect.promise(() => recStore.recover(recBinding, nowIso));
          const origImportVerId = recInit.versions[0]!.versionId;
          const claimAId = NodeCrypto.randomUUID();
          const claimBId = NodeCrypto.randomUUID();
          const claimA = {
            claimId: claimAId,
            kind: "preference" as const,
            salience: "high" as const,
            confidence: 0.9 as const,
            speaker: "user" as const,
            text: "Original claim A",
            memoryLine: "- Original claim A",
            evidenceHandles: [{ sourceKind: "memory" as const, observedAt: nowIso }],
            status: "active" as const,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          yield* Effect.promise(() =>
            recStore.writeClaims({ version: 1, bindingId: recBinding.id, claims: [claimA] }),
          );
          const recDisk0 = yield* Effect.promise(() => recStore.readDiskMemory(recBinding));
          // Partial Dreaming tx supersedes A -> B, crashes after writing claims.json, then v2.16 Pause
          const partialCrashed = yield* Effect.promise(() =>
            recStore
              .commitDreamingTransaction({
                binding: recBinding,
                expectedBaseRevision: recDisk0.revision,
                rollForwardOnCrash: true,
                nowIso,
                memoryUpdate: {
                  content: "- Original import\n- Replacement claim B",
                  summary: "Supersede A with B",
                  nowIso,
                },
                claimsStore: {
                  version: 1,
                  bindingId: recBinding.id,
                  claims: [
                    {
                      ...claimA,
                      claimId: claimBId,
                      text: "Replacement claim B",
                      memoryLine: "- Replacement claim B",
                    },
                    { ...claimA, status: "superseded" as const },
                  ],
                },
                buildNextManifest: (m) => m,
                simulateCrashAfterStage: async () => {
                  await recStore.writeClaims({
                    version: 1,
                    bindingId: recBinding.id,
                    claims: [
                      {
                        ...claimA,
                        claimId: claimBId,
                        text: "Replacement claim B",
                        memoryLine: "- Replacement claim B",
                      },
                      { ...claimA, status: "superseded" as const },
                    ],
                  });
                  throw new Error("SIMULATED_PARTIAL_PUBLISH");
                },
              })
              .then(
                () => false,
                () => true,
              ),
          );
          expect(partialCrashed).toBe(true);
          yield* Effect.promise(() =>
            recStore.writeManifest({
              ...recInit,
              memoryPaused: true,
              pausedRanges: [{ from: nowIso, until: null }],
            }),
          );
          yield* Effect.promise(() => recStore.recoverPendingOnly(recBinding));
          const afterPartialRec = yield* Effect.promise(() => recStore.readClaims(recBinding.id));
          expect(afterPartialRec.claims.some((c) => c.claimId === claimBId)).toBe(false);
          expect(afterPartialRec.claims.find((c) => c.claimId === claimAId)?.status).toBe("active");
          const recManifestNow = yield* Effect.promise(() =>
            recStore.readManifestOrDefault(recBinding.id),
          );
          expect(recManifestNow.versions.some((v) => v.versionId === origImportVerId)).toBe(true);

          // (e) P1 #7 & #8: Multiline concurrent_edit exclusion + 230-char forgotten quote excluded after pruning
          const longQuote =
            "Prefer quiet morning coffee routines at home before checking work messages and keep afternoon espresso off the schedule so sleep quality stays consistent throughout the entire travel week " +
            "segment-tail-230";
          expect(longQuote.length).toBeGreaterThan(200);
          expect(longQuote.length).toBeLessThanOrEqual(240);
          const qDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-r16-quote-" });
          const qHome = assistantHome(qDir, "personal");
          const qBinding = { ...(yield* Effect.promise(qHome.initialize)), launched: true };
          yield* Effect.promise(() => qHome.storeBinding(qBinding));
          const qStore = memoryVersionStore(qDir);
          const qClaimId = NodeCrypto.randomUUID();
          const qAnchor = yield* Effect.promise(() =>
            appendDailyMemoryEntry({
              stateDir: qDir,
              binding: qBinding,
              threadId: qBinding.threadId,
              observedAt: nowIso,
              speaker: "user",
              kind: "preference",
              text: "Morning routine preference",
              quote: longQuote,
              handleKey: "note:long-quote:1",
              claimId: qClaimId,
            }),
          );
          yield* Effect.promise(() =>
            qStore.writeClaims({
              version: 1,
              bindingId: qBinding.id,
              claims: [
                {
                  claimId: qClaimId,
                  kind: "preference",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Morning routine preference",
                  quote: longQuote,
                  evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                  status: "active",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          const qPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir: qDir,
              binding: qBinding,
              threadId: qBinding.threadId,
              query: "segment-tail-230",
              nowIso,
            }),
          );
          expect(qPlan.plan.targets.length).toBeGreaterThanOrEqual(1);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir: qDir,
              binding: qBinding,
              storedPlan: qPlan,
              targetIds: qPlan.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            qStore.writeClaims({ version: 1, bindingId: qBinding.id, claims: [] }),
          );
          const qSearch = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir: qDir,
              binding: qBinding,
              threadId: qBinding.threadId,
              query: "segment-tail-230",
              kinds: ["daily_note"],
            }),
          );
          expect(qSearch.results).toHaveLength(0);
          const qGet = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir: qDir,
              binding: qBinding,
              threadId: qBinding.threadId,
              ref: `daily_note:${qBinding.threadId}:${qAnchor.sourcePath.replace(/^memory\//u, "")}:${qAnchor.entryId}`,
            }),
          );
          expect(qGet.found).toBe(false);

          // 10. Round 17 Backend + Round 18 UI/UX regressions:
          //     (a) UI R18 P1-1: forgetting a 250-char MEMORY.md line MUST NOT delete an unselected
          //         200-char or 240-char prefix-sharing MEMORY.md line!
          const pfxDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r17-pfx-" });
          const pfxBinding = {
            ...binding,
            id: NodeCrypto.randomUUID(),
            threadId: ThreadId.make(NodeCrypto.randomUUID()),
          };
          const pfxHome = assistantHome(pfxDir, "personal").directory(pfxBinding);
          yield* Effect.promise(() => NodeFSP.mkdir(pfxHome, { recursive: true, mode: 0o700 }));
          const shared200 = `Shared prefix ${"a".repeat(186)}`;
          expect(shared200.length).toBe(200);
          const shared240 = `${shared200}${"b".repeat(40)}`;
          expect(shared240.length).toBe(240);
          const long255 = `${shared240} tail-target-255`;
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(pfxHome, "MEMORY.md"),
              `- ${shared200}\n- ${shared240}\n- ${long255}\n`,
              { mode: 0o600 },
            ),
          );
          const pfxPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir: pfxDir,
              binding: pfxBinding,
              threadId: pfxBinding.threadId,
              query: "tail-target-255",
              nowIso,
            }),
          );
          expect(pfxPlan.plan.targets).toHaveLength(1);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir: pfxDir,
              binding: pfxBinding,
              storedPlan: pfxPlan,
              targetIds: [pfxPlan.plan.targets[0]!.targetId],
              nowIso,
            }),
          );
          const pfxAfterDisk = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(pfxHome, "MEMORY.md"), "utf8"),
          );
          expect(pfxAfterDisk).toContain(`- ${shared200}`);
          expect(pfxAfterDisk).toContain(`- ${shared240}`);
          expect(pfxAfterDisk).not.toContain("tail-target-255");

          //     (b) R17 #6 & UI R18 P1-2: mixed Forget (MEMORY.md + private journal) rolls back
          //         MEMORY.md + manifest epoch + version snapshot atomically on stale journal error!
          const mixDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r17-mix-" });
          const mixBinding = {
            ...binding,
            id: NodeCrypto.randomUUID(),
            threadId: ThreadId.make(NodeCrypto.randomUUID()),
          };
          const mixHome = assistantHome(mixDir, "personal").directory(mixBinding);
          yield* Effect.promise(() => NodeFSP.mkdir(mixHome, { recursive: true, mode: 0o700 }));
          const mixInitialMem = "- Keep atomic mixline alpha\n- Other intact line\n";
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(mixHome, "MEMORY.md"), mixInitialMem, { mode: 0o600 }),
          );
          const mixConvFile = conversationFile(mixDir, mixBinding, mixBinding.threadId);
          const mixBaseConv = yield* Effect.promise(() => mixConvFile.read());
          yield* Effect.promise(() =>
            mixConvFile.write({
              ...mixBaseConv,
              sequence: 1,
              notes: [
                {
                  id: sha256Hex("mix-note-1"),
                  summary: "Keep atomic mixline alpha",
                  source: {
                    kind: "message",
                    threadId: mixBinding.threadId,
                    messageId: "m1",
                  },
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          const mixStore = memoryVersionStore(mixDir);
          const mixPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir: mixDir,
              binding: mixBinding,
              threadId: mixBinding.threadId,
              query: "atomic mixline alpha",
              nowIso,
            }),
          );
          expect(mixPlan.plan.targets.length).toBeGreaterThanOrEqual(2);
          const mixErr = yield* Effect.tryPromise({
            try: () =>
              executeForgetSweep({
                stateDir: mixDir,
                binding: mixBinding,
                storedPlan: mixPlan,
                targetIds: mixPlan.plan.targets.map((t) => t.targetId),
                nowIso,
                removeJournalTargets: async () => {
                  throw new Error("Journal changed concurrently during forget.");
                },
              }),
            catch: (cause) => String(cause),
          }).pipe(Effect.flip);
          expect(mixErr).toContain("Journal changed concurrently");
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(mixHome, "MEMORY.md"), "utf8"),
            ),
          ).toBe(mixInitialMem);
          const mixManifestAfter = yield* Effect.promise(() =>
            mixStore.readManifestOrDefault(mixBinding.id),
          );
          expect(mixManifestAfter.exclusionEpoch ?? 0).toBe(0);
          expect(
            (yield* Effect.promise(() => mixStore.readExclusions(mixBinding.id))).exclusions,
          ).toHaveLength(0);

          //     (c) R17 #9 / UI R18 P1-2 & P3: fresh & legacy editorial privacy + zero benign false positives
          for (const phrase of [
            "MY daughter has severe eczema",
            "My daughter gets hives from peanuts",
            "I have high blood pressure",
            "王芳上周换肾了",
            "王芳肝硬化",
            "我爸爸有肾病",
          ]) {
            expect(sanitizeSavedExcerptForEditorial(phrase)).toBeNull();
          }
          expect(sanitizeSavedExcerptForEditorial("手机支架选购指南")).toBe("手机支架选购指南");
          const r18BenignGuidance = buildFeedGuidanceBlock({
            feedBriefText: undefined,
            briefing: {
              focus: "",
              read: [],
              feedback: [],
              signals: [
                {
                  itemId: "1".repeat(64),
                  kind: "irrelevant",
                  sourceKind: "news",
                  reason: "topic",
                  terms: ["live", "music"],
                  updatedAt: nowIso,
                },
                {
                  itemId: "2".repeat(64),
                  kind: "irrelevant",
                  sourceKind: "news",
                  reason: "topic",
                  terms: ["building", "garden"],
                  updatedAt: nowIso,
                },
                {
                  itemId: "3".repeat(64),
                  kind: "irrelevant",
                  sourceKind: "news",
                  reason: "topic",
                  terms: ["aunt", "alice", "eczema"],
                  updatedAt: nowIso,
                },
              ],
            },
            savedExcerpts: ["手机支架选购指南"],
            tasteSignals: null,
          });
          expect(r18BenignGuidance).toContain("live");
          expect(r18BenignGuidance).toContain("music");
          expect(r18BenignGuidance).toContain("building");
          expect(r18BenignGuidance).toContain("garden");
          expect(r18BenignGuidance).toContain("手机支架选购指南");
          expect(r18BenignGuidance).not.toContain("eczema");
          expect(r18BenignGuidance).not.toContain("aunt");

          //     (d) R17 #10: international accented city names (Zürich, São Paulo, Montréal) cannot auto-reverse
          const intlSnap = {
            jobId: NodeCrypto.randomUUID(),
            bindingId: binding.id,
            baseRevision: sha256Hex(""),
            exclusionEpoch: 0,
            currentMemory: "",
            policyVersion: 1 as const,
            cursorAt: null,
            cursorSeq: 0,
            cursorLastId: null,
            nextCursorAt: nowIso,
            nextCursorSeq: 2,
            nextCursorLastId: "message:intl2",
            activeClaims: [],
            exclusions: { contentHashes: new Set<string>(), sourceHandleHashes: new Set<string>() },
            rejectedFingerprints: new Set<string>(),
            signals: [
              {
                index: 1,
                signalId: "message:intl1",
                seqMs: Date.parse(nowIso),
                observedAt: nowIso,
                evidenceHandle: {
                  sourceKind: "message" as const,
                  threadId: binding.threadId,
                  messageId: MessageId.make("intl1"),
                  observedAt: nowIso,
                },
                userText: "I flew from Zürich to Montréal yesterday.",
              },
              {
                index: 2,
                signalId: "message:intl2",
                seqMs: Date.parse(nowIso) + 1000,
                observedAt: nowIso,
                evidenceHandle: {
                  sourceKind: "message" as const,
                  threadId: binding.threadId,
                  messageId: MessageId.make("intl2"),
                  observedAt: nowIso,
                },
                userText: "I moved from São Paulo to Lisbon last month.",
              },
            ],
          };
          const parsedIntlReversed = parseDreamCandidates(intlSnap, [
            {
              index: 1,
              note: "I flew to Zürich yesterday.",
              headline: "fact|high|0.9|user",
              update: "",
              idea: "",
              reason: "",
            },
            {
              index: 2,
              note: "I moved to São Paulo last month.",
              headline: "fact|high|0.9|user",
              update: "",
              idea: "",
              reason: "",
            },
          ]);
          expect(parsedIntlReversed).toHaveLength(2);
          for (const c of parsedIntlReversed) {
            expect(c.requiresHumanReview).toBe(true);
          }

          //     (e) R17 #2 & #7: Forget removes indirectly excluded multiline conflicts on disk,
          //         and rollback recovery does not resurrect differently worded forgotten bullets.
          const indDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r17-ind-" });
          const indBinding = {
            ...binding,
            id: NodeCrypto.randomUUID(),
            threadId: ThreadId.make(NodeCrypto.randomUUID()),
          };
          const indHome = assistantHome(indDir, "personal").directory(indBinding);
          yield* Effect.promise(() => NodeFSP.mkdir(indHome, { recursive: true, mode: 0o700 }));
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(indHome, "MEMORY.md"),
              "- Keep line one\n- Secret line two to forget\n",
              { mode: 0o600 },
            ),
          );
          const indStore = memoryVersionStore(indDir);
          const indManifest0 = yield* Effect.promise(() =>
            indStore.readManifestOrDefault(indBinding.id),
          );
          const indConflictId = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            indStore.writeManifest({
              ...indManifest0,
              pendingConflicts: [
                {
                  conflictId: indConflictId,
                  reason: "concurrent_edit",
                  createdAt: nowIso,
                  baseRevision: sha256Hex("- Keep line one\n- Secret line two to forget\n"),
                  currentText: "- Keep line one\n- Secret line two to forget",
                  candidateText: "- Keep line one\n- Secret line two to forget\n- New line three",
                  summary: "Concurrent edit",
                  observedAt: nowIso,
                  evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                  sourceFingerprint: sha256Hex("ind-conflict-fp"),
                  candidateMemoryContent:
                    "- Keep line one\n- Secret line two to forget\n- New line three",
                },
              ],
            }),
          );
          const indPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir: indDir,
              binding: indBinding,
              threadId: indBinding.threadId,
              query: "Secret line two to forget",
              nowIso,
            }),
          );
          const memOnlyTargets = indPlan.plan.targets.filter(
            (t) => t.locationKind === "memory_line",
          );
          expect(memOnlyTargets.length).toBeGreaterThanOrEqual(1);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir: indDir,
              binding: indBinding,
              storedPlan: indPlan,
              targetIds: memOnlyTargets.map((t) => t.targetId),
              nowIso,
            }),
          );
          const indManifestAfter = yield* Effect.promise(() =>
            indStore.readManifestOrDefault(indBinding.id),
          );
          expect(indManifestAfter.pendingConflicts).toHaveLength(0);

          //     (f) UI R18 P2-2: rollback rejects stale expectedVersionRevision (historical-only Forget)
          const rbDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r18-rb-" });
          const rbBinding = {
            ...binding,
            id: NodeCrypto.randomUUID(),
            threadId: ThreadId.make(NodeCrypto.randomUUID()),
          };
          const rbHome = assistantHome(rbDir, "personal").directory(rbBinding);
          yield* Effect.promise(() => NodeFSP.mkdir(rbHome, { recursive: true, mode: 0o700 }));
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(rbHome, "MEMORY.md"), "- Initial v1\n", {
              mode: 0o600,
            }),
          );
          const rbStore = memoryVersionStore(rbDir);
          const rbDisk0 = yield* Effect.promise(() => rbStore.readDiskMemory(rbBinding));
          const v1Commit = yield* Effect.promise(() =>
            rbStore.commitMemoryWrite({
              binding: rbBinding,
              baseRevision: rbDisk0.revision,
              content: "- Old historical line",
              actor: "user",
              summary: "v1",
              nowIso,
            }),
          );
          const v2Commit = yield* Effect.promise(() =>
            rbStore.commitMemoryWrite({
              binding: rbBinding,
              baseRevision: v1Commit.revision,
              content: "- Current intact line",
              actor: "user",
              summary: "v2",
              nowIso,
            }),
          );
          const staleRb = yield* Effect.promise(() =>
            rbStore.rollbackMemoryVersion({
              binding: rbBinding,
              versionId: v1Commit.versionId!,
              baseRevision: v2Commit.revision,
              expectedVersionRevision: "f".repeat(64),
              nowIso,
            }),
          );
          expect(staleRb.conflict).toBe(true);
          expect(
            (yield* Effect.promise(() => rbStore.readDiskMemory(rbBinding))).content,
          ).toContain("- Current intact line");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "Round 18 Backend + Round 19 UI server regressions: quoted/400-char/CRLF Forget preservation, atomic journal rollback, privacy recovery, summary redaction, editorial filters, and side-chat invalidation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const nowIso = "2026-12-27T12:00:00.000Z";

          // 1. R18 P1-4 / UI R19 P1-1 + P3: Quoted Markdown line, >400-char sibling, and CRLF + trailing-whitespace byte preservation
          {
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r18-forget-exact-" });
            const home = assistantHome(dir, "personal");
            const binding = yield* Effect.promise(() => home.initialize());
            const store = memoryVersionStore(dir);
            const prefix400 = "- " + "a".repeat(398);
            const long440 = prefix400 + " trailing-extra-forty-chars-0123456789ab";
            const initialMem =
              ['- Album title: "Jazz"   ', "- Jazz   ", long440, prefix400].join("\r\n") + "\r\n";
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(home.directory(binding), "MEMORY.md"), initialMem, {
                mode: 0o600,
              }),
            );
            // Seed an initial version snapshot so historical scrub is also exercised!
            const d0 = yield* Effect.promise(() => store.readDiskMemory(binding));
            yield* Effect.promise(() => store.reconcileWithDisk(binding, nowIso));
            expect(d0.content).toBe(initialMem);

            // Forget ONLY `- Album title: "Jazz"` and the 440-char line
            const plan1 = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir: dir,
                binding,
                threadId: binding.threadId,
                query: "Album title",
                nowIso,
              }),
            );
            const albumTarget = plan1.plan.targets.find((t) => t.label.startsWith("MEMORY.md:"));
            expect(albumTarget).toBeDefined();
            yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir: dir,
                binding,
                storedPlan: plan1,
                targetIds: [albumTarget!.targetId],
                nowIso,
              }),
            );
            const afterAlbum = yield* Effect.promise(() => store.readDiskMemory(binding));
            // Exact CRLF and trailing spaces on `- Jazz   ` preserved!
            expect(afterAlbum.content).toBe(
              ["- Jazz   ", long440, prefix400].join("\r\n") + "\r\n",
            );
            // Retained history still keeps `- Jazz` and readStandingIdentityFile is NOT read-only!
            const excl1 = buildExclusionLookup(
              yield* Effect.promise(() => store.readExclusions(binding.id)),
            );
            const standing1 = yield* Effect.promise(() =>
              readStandingIdentityFile({
                stateDir: dir,
                binding,
                fileName: "MEMORY.md",
                exclusions: excl1,
              }),
            );
            expect(standing1.content).toContain("- Jazz");
            expect(standing1.readOnly).not.toBe(true);

            // Now forget ONLY the 440-char line; 400-char prefix sibling MUST survive intact!
            const plan2 = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir: dir,
                binding,
                threadId: binding.threadId,
                query: "trailing-extra-forty-chars",
                nowIso,
              }),
            );
            const longTarget = plan2.plan.targets.find((t) => t.label.startsWith("MEMORY.md:"));
            expect(longTarget).toBeDefined();
            yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir: dir,
                binding,
                storedPlan: plan2,
                targetIds: [longTarget!.targetId],
                nowIso,
              }),
            );
            const afterLong = yield* Effect.promise(() => store.readDiskMemory(binding));
            expect(afterLong.content).toBe(["- Jazz   ", prefix400].join("\r\n") + "\r\n");
            const excl2 = buildExclusionLookup(
              yield* Effect.promise(() => store.readExclusions(binding.id)),
            );
            const standing2 = yield* Effect.promise(() =>
              readStandingIdentityFile({
                stateDir: dir,
                binding,
                fileName: "MEMORY.md",
                exclusions: excl2,
              }),
            );
            expect(standing2.content).toContain(prefix400);
            expect(standing2.readOnly).not.toBe(true);
          }

          // 2. R18 P1-5 & UI R19 P1-3: Editorial privacy filters (ZH stents, EN singular rash, legacy addresses, benign preserved)
          {
            expect(sanitizeSavedExcerptForEditorial("王芳冠脉里放了两枚支架")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("王芳上周装了两个支架")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("I have a rash")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("买了个手机支架")).toBe("买了个手机支架");
            const legacyGuidance = buildFeedGuidanceBlock({
              briefing: {
                focus: "",
                read: [],
                feedback: [],
                updatedAt: nowIso,
                signals: [
                  {
                    itemId: "sig-legacy-addr",
                    kind: "irrelevant",
                    sourceKind: "message",
                    reason: "conversation",
                    terms: ["alice", "lives", "maple", "plaza"],
                    updatedAt: nowIso,
                  },
                  {
                    itemId: "sig-legacy-live",
                    kind: "irrelevant",
                    sourceKind: "message",
                    reason: "conversation",
                    terms: ["live", "music"],
                    updatedAt: nowIso,
                  },
                  {
                    itemId: "sig-legacy-build",
                    kind: "irrelevant",
                    sourceKind: "message",
                    reason: "conversation",
                    terms: ["building", "garden"],
                    updatedAt: nowIso,
                  },
                ],
              },
            });
            expect(legacyGuidance).not.toBeNull();
            expect(legacyGuidance!).not.toContain("alice");
            expect(legacyGuidance!).not.toContain("plaza");
            expect(legacyGuidance!).toContain("live");
            expect(legacyGuidance!).toContain("building");
          }

          // 3. R18 P2-4: Version summary secret redaction on write AND read
          {
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r18-sum-redact-" });
            const home = assistantHome(dir, "personal");
            const binding = yield* Effect.promise(() => home.initialize());
            const store = memoryVersionStore(dir);
            const d0 = yield* Effect.promise(() => store.readDiskMemory(binding));
            const secretTok = `sk-${"A".repeat(32)}`;
            const committed = yield* Effect.promise(() =>
              store.commitMemoryWrite({
                binding,
                baseRevision: d0.revision,
                content: "- Prefers green tea",
                actor: "user",
                summary: `Saved note with token ${secretTok}`,
                nowIso,
              }),
            );
            expect(committed.conflict).toBe(false);
            expect(committed.manifest.versions[0]!.summary).not.toContain(secretTok);
            const ver = yield* Effect.promise(() =>
              store.readVersion(binding.id, committed.versionId!),
            );
            expect(ver).not.toBeNull();
            expect(ver!.summary).not.toContain(secretTok);
          }

          // 4. UI R19 P2-2: Side-chat Forget advances ONLY that side chat's isolated indicator
          {
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r19-side-epoch-" });
            const home = assistantHome(dir, "personal");
            const binding = yield* Effect.promise(() => home.initialize());
            const store = memoryVersionStore(dir);
            const sideA = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}${NodeCrypto.randomUUID()}`);
            const sideB = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}${NodeCrypto.randomUUID()}`);
            const wsStore = assistantWorkspaceStore(dir);
            const ws = yield* Effect.promise(() => wsStore.read(binding));
            yield* Effect.promise(() =>
              wsStore.write(binding, {
                ...ws,
                chats: [
                  {
                    threadId: sideA,
                    title: "Side A",
                    spaceId: null,
                    archived: false,
                    updatedAt: nowIso,
                  },
                  {
                    threadId: sideB,
                    title: "Side B",
                    spaceId: null,
                    archived: false,
                    updatedAt: nowIso,
                  },
                ],
              }),
            );
            const convA = conversationFile(dir, binding, sideA);
            const convABase = yield* Effect.promise(() => convA.read());
            yield* Effect.promise(() =>
              convA.write({
                ...convABase,
                sequence: 1,
                notes: [
                  {
                    id: sha256Hex("side-a-note-1"),
                    summary: "SideA private secret note",
                    source: { kind: "message", threadId: sideA, messageId: MessageId.make("m1") },
                    updatedAt: nowIso,
                  },
                ],
              }),
            );
            expect(
              yield* Effect.promise(() => store.readSideExclusionIndicator(binding.id, sideA)),
            ).toBe(0);
            const planSide = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir: dir,
                binding,
                threadId: sideA,
                query: "SideA private secret note",
                nowIso,
              }),
            );
            expect(planSide.plan.targets.length).toBeGreaterThanOrEqual(1);
            yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir: dir,
                binding,
                storedPlan: planSide,
                targetIds: planSide.plan.targets.map((t) => t.targetId),
                nowIso,
              }),
            );
            expect(
              yield* Effect.promise(() => store.readSideExclusionIndicator(binding.id, sideA)),
            ).toBe(1);
            expect(
              yield* Effect.promise(() => store.readSideExclusionIndicator(binding.id, sideB)),
            ).toBe(0);
          }

          // 5. R18 P1-1 & P2-1: Memory-only tx recovery persists linked forgotten-claim hashes
          //    and cleans up discarded external conflict payloads on privacy rollback
          {
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r18-recovery-" });
            const home = assistantHome(dir, "personal");
            const binding = yield* Effect.promise(() => home.initialize());
            const store = memoryVersionStore(dir);
            const secretClaimId = NodeCrypto.randomUUID();
            const diffLine = "- Prefers quiet Kyoto ryokans";
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(home.directory(binding), "MEMORY.md"),
                `${diffLine}\n- Keep normal line\n`,
                { mode: 0o600 },
              ),
            );
            const d0 = yield* Effect.promise(() => store.readDiskMemory(binding));
            const c1 = yield* Effect.promise(() =>
              store.commitMemoryWrite({
                binding,
                baseRevision: d0.revision,
                content: `${diffLine}\n- Keep normal line`,
                actor: "user",
                summary: "seed",
                nowIso,
              }),
            );
            yield* Effect.promise(() =>
              store.writeClaims({
                version: 1,
                bindingId: binding.id,
                claims: [
                  {
                    claimId: secretClaimId,
                    kind: "preference",
                    salience: "high",
                    confidence: 0.9,
                    speaker: "user",
                    text: "Likes peaceful Japanese inns",
                    memoryLine: diffLine,
                    evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                    status: "active",
                    createdAt: nowIso,
                    updatedAt: nowIso,
                  },
                ],
              }),
            );
            // Simulate v2.16.0 forgetting only by claim text hash (not diffLine hash) while a memory-only tx is pending
            const memStateDir = NodePath.join(dir, "pavra", "memory-state", binding.id);
            const conflictsDir = NodePath.join(memStateDir, "conflicts");
            yield* Effect.promise(() =>
              NodeFSP.mkdir(conflictsDir, { recursive: true, mode: 0o700 }),
            );
            const orphanCid = NodeCrypto.randomUUID();
            const orphanPath = NodePath.join(conflictsDir, `${orphanCid}.json`);
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                orphanPath,
                JSON.stringify({
                  version: 1,
                  conflictId: orphanCid,
                  currentText: diffLine,
                  candidateText: "Discarded plaintext conflict",
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            const prevManifest = yield* Effect.promise(() =>
              store.readManifestOrDefault(binding.id),
            );
            yield* Effect.promise(() =>
              store.writeExclusions({
                version: 1,
                bindingId: binding.id,
                exclusions: [
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${binding.id}`,
                    contentHash: fingerprintMemoryContent("Likes peaceful Japanese inns"),
                    createdAt: nowIso,
                  },
                ],
              }),
            );
            const txId = NodeCrypto.randomUUID();
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(memStateDir, `rollback-${txId}.memory.bak`),
                `${diffLine}\n- Keep normal line`,
                { mode: 0o600 },
              ),
            );
            const pendingManifest = {
              ...prevManifest,
              currentRevision: sha256Hex(`${diffLine}\n- Keep normal line\n- Pending`),
              pendingConflicts: [
                {
                  conflictId: orphanCid,
                  reason: "contradiction" as const,
                  createdAt: nowIso,
                  baseRevision: c1.revision,
                  currentText: diffLine,
                  candidateText: "Discarded plaintext conflict",
                  summary: "Pending",
                  observedAt: nowIso,
                  evidenceHandles: [{ sourceKind: "memory" as const, observedAt: nowIso }],
                  sourceFingerprint: sha256Hex("orphan-fp"),
                  payloadExternal: true as const,
                },
              ],
            };
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(memStateDir, "pending-tx-v2.json"),
                JSON.stringify({
                  version: 2,
                  txId,
                  bindingId: binding.id,
                  expectedBaseRevision: c1.revision,
                  policy: "rollback_unless_committed",
                  nowIso,
                  memoryContent: `${diffLine}\n- Keep normal line\n- Pending`,
                  rollback: { memory: { state: "file", backupPart: "memory" } },
                  externalConflictPayloads: [
                    {
                      version: 1,
                      conflictId: orphanCid,
                      currentText: diffLine,
                      candidateText: "Discarded plaintext conflict",
                    },
                  ],
                  manifest: pendingManifest,
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() => store.recoverPendingOnly(binding));
            // Orphan conflict payload file MUST be deleted!
            const orphanExists = yield* Effect.promise(() =>
              NodeFSP.lstat(orphanPath)
                .then(() => true)
                .catch(() => false),
            );
            expect(orphanExists).toBe(false);
            // Persisted exclusions MUST now contain diffLine's hash so historical rollback cannot resurrect it!
            const exclAfterRec = yield* Effect.promise(() => store.readExclusions(binding.id));
            expect(
              exclAfterRec.exclusions.some(
                (e) => e.contentHash === fingerprintMemoryContent(diffLine),
              ),
            ).toBe(true);
          }

          // 6. R19 Backend + R20 UI regressions: parenthesized siblings, strict final-line CRLF,
          //    240-char secret summary redaction bound, editorial stents/consumer/address precision,
          //    main-chat Forget bumping affected side epoch, and intervening-commit roll-forward guard
          {
            // (a) Parenthesized siblings & unterminated final-line CRLF byte preservation
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r19-paren-crlf-" });
            const home = assistantHome(dir, "personal");
            const binding = yield* Effect.promise(() => home.initialize());
            const store = memoryVersionStore(dir);
            const rawCrlf = "- (Planet) Mercury   \r\n- (水果) 苹果\r\n- Mercury\r\n- 苹果";
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(home.directory(binding), "MEMORY.md"), rawCrlf, {
                mode: 0o600,
              }),
            );
            yield* Effect.promise(() => store.reconcileWithDisk(binding, nowIso));
            const planParen = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir: dir,
                binding,
                threadId: binding.threadId,
                query: "Mercury",
                nowIso,
              }),
            );
            const exactMercury = planParen.plan.targets.find((t) => t.excerpt === "- Mercury");
            expect(exactMercury).toBeDefined();
            yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir: dir,
                binding,
                storedPlan: planParen,
                targetIds: [exactMercury!.targetId],
                nowIso,
              }),
            );
            const planApple = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir: dir,
                binding,
                threadId: binding.threadId,
                query: "苹果",
                nowIso,
              }),
            );
            const exactApple = planApple.plan.targets.find((t) => t.excerpt === "- 苹果");
            expect(exactApple).toBeDefined();
            yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir: dir,
                binding,
                storedPlan: planApple,
                targetIds: [exactApple!.targetId],
                nowIso,
              }),
            );
            // Deleting unterminated final line `- 苹果` preserves `- (水果) 苹果\r\n` terminator!
            const afterBoth = yield* Effect.promise(() => store.readDiskMemory(binding));
            expect(afterBoth.content).toBe("- (Planet) Mercury   \r\n- (水果) 苹果\r\n");
            const exclNow = buildExclusionLookup(
              yield* Effect.promise(() => store.readExclusions(binding.id)),
            );
            const standing = yield* Effect.promise(() =>
              readStandingIdentityFile({
                stateDir: dir,
                binding,
                fileName: "MEMORY.md",
                exclusions: exclNow,
              }),
            );
            expect(standing.readOnly).not.toBe(true);
            // Real Dreaming reflection format IS still excluded!
            const reflFiltered = filterExcludedMemoryLines("- (fact/user) Mercury\r\n", exclNow);
            expect(reflFiltered.removedCount).toBe(1);
            // Historical version scrubbing ALSO preserves exact CRLF + trailing spaces!
            const manifestHist = yield* Effect.promise(() =>
              store.readManifestOrDefault(binding.id),
            );
            const origVer = yield* Effect.promise(() =>
              store.readVersion(
                binding.id,
                manifestHist.versions[manifestHist.versions.length - 1]!.versionId,
              ),
            );
            expect(origVer?.content).toBe("- (Planet) Mercury   \r\n- (水果) 苹果\r\n");

            // (b) Editorial precision: ZH stents + spacing + EN Plaza blocked; consumer 手机支架 kept
            expect(sanitizeSavedExcerptForEditorial("王芳装了个支架")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("王芳做了个支架")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("王芳放了枚支架")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("王芳上周植入了药物洗脱支架")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("王芳刚植入了一枚药物支架")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("王芳上周装了 2 个支架")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("Alice moved to 123 Maple Plaza")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("装了手机支架")).toBe("装了手机支架");
            expect(sanitizeSavedExcerptForEditorial("装了 2 个手机支架")).toBe("装了 2 个手机支架");
            const legacyConsumer = buildFeedGuidanceBlock({
              briefing: {
                focus: "",
                read: [],
                feedback: [],
                updatedAt: nowIso,
                signals: [
                  {
                    itemId: "sig-phone-stand",
                    kind: "irrelevant",
                    sourceKind: "message",
                    reason: "conversation",
                    terms: ["装了", "了手", "手机", "机支", "支架"],
                    updatedAt: nowIso,
                  },
                ],
              },
            });
            expect(legacyConsumer).not.toBeNull();
            expect(legacyConsumer!).toContain("手机");

            // (c) 240-char legacy summary expanding after secret redaction stays <= 240 chars
            const dSum = yield* Effect.promise(() => store.readDiskMemory(binding));
            const long240Summary = `${"x".repeat(228)}password=abc`;
            expect(long240Summary.length).toBe(240);
            const cSum = yield* Effect.promise(() =>
              store.commitMemoryWrite({
                binding,
                baseRevision: dSum.revision,
                content: "- Keep summary check\n",
                actor: "user",
                summary: long240Summary,
                nowIso,
              }),
            );
            expect(cSum.conflict).toBe(false);
            expect(cSum.manifest.versions[0]!.summary.length).toBeLessThanOrEqual(240);
            expect(cSum.manifest.versions[0]!.summary).not.toContain("password=abc");

            // (d) Main-chat Forget targeting Side A note bumps ONLY Side A epoch (0 -> 1)
            const sideA = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}${NodeCrypto.randomUUID()}`);
            const sideB = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}${NodeCrypto.randomUUID()}`);
            const wsStore = assistantWorkspaceStore(dir);
            const ws0 = yield* Effect.promise(() => wsStore.read(binding));
            yield* Effect.promise(() =>
              wsStore.write(binding, {
                ...ws0,
                chats: [
                  {
                    threadId: sideA,
                    title: "Side A",
                    spaceId: null,
                    archived: false,
                    updatedAt: nowIso,
                  },
                  {
                    threadId: sideB,
                    title: "Side B",
                    spaceId: null,
                    archived: false,
                    updatedAt: nowIso,
                  },
                ],
              }),
            );
            const convA = conversationFile(dir, binding, sideA);
            const convABase = yield* Effect.promise(() => convA.read());
            yield* Effect.promise(() =>
              convA.write({
                ...convABase,
                sequence: 1,
                notes: [
                  {
                    id: sha256Hex("main-forget-side-a-note"),
                    summary: "Main-targeted SideA note secret",
                    source: { kind: "message", threadId: sideA, messageId: MessageId.make("ms1") },
                    updatedAt: nowIso,
                  },
                ],
              }),
            );
            const mainPlan = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir: dir,
                binding,
                threadId: binding.threadId,
                query: "Main-targeted SideA note secret",
                nowIso,
              }),
            );
            expect(mainPlan.plan.targets.length).toBeGreaterThanOrEqual(1);
            yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir: dir,
                binding,
                storedPlan: mainPlan,
                targetIds: mainPlan.plan.targets.map((t) => t.targetId),
                nowIso,
              }),
            );
            expect(
              yield* Effect.promise(() => store.readSideExclusionIndicator(binding.id, sideA)),
            ).toBe(1);
            expect(
              yield* Effect.promise(() => store.readSideExclusionIndicator(binding.id, sideB)),
            ).toBe(0);
          }

          // Round 20 Backend + Round 21 UI/UX regression coverage:
          {
            const r20Now = "2026-12-27T12:00:00.000Z";

            // (1) P1-1 + P1-4: Committed-marker recovery discovers linked hashes, scrubs live
            // MEMORY.md, claim-meta, historical snapshots, and legacy "Prior note: ..." summaries!
            const r20Dir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r20-committed-" });
            const r20HomeMgr = assistantHome(r20Dir, "personal");
            const r20Binding = yield* Effect.promise(() => r20HomeMgr.initialize());
            const r20Store = memoryVersionStore(r20Dir);
            const r20Home = r20HomeMgr.directory(r20Binding);
            const r20MemPath = NodePath.join(r20Home, "MEMORY.md");
            const r20MemDir = memoryStatePaths(r20Dir, r20Binding.id).dir;

            const linkedClaimId = NodeCrypto.randomUUID();
            const linkedClaimText = "Likes secluded quiet lodgings";
            const linkedMemoryLine = "- Books quiet hillside ryokans";
            const initialMem = `${linkedMemoryLine}\n- Prefers pour-over coffee\n`;
            yield* Effect.promise(() => NodeFSP.writeFile(r20MemPath, initialMem, { mode: 0o600 }));
            const initialRev = sha256Hex(initialMem);
            const commitRes = yield* Effect.promise(() =>
              r20Store.commitDreamingTransaction({
                binding: r20Binding,
                expectedBaseRevision: initialRev,
                nowIso: r20Now,
                memoryUpdate: {
                  content: `${linkedMemoryLine}\n- Prefers pour-over coffee\n- Reads design books\n`,
                  summary: `Prior note: ${linkedClaimText}`,
                  nowIso: r20Now,
                  actor: "dreaming",
                },
                claimsStore: {
                  version: 1,
                  bindingId: r20Binding.id,
                  claims: [
                    {
                      claimId: linkedClaimId,
                      kind: "preference",
                      salience: "high",
                      confidence: 0.9 as const,
                      speaker: "user",
                      text: linkedClaimText,
                      memoryLine: linkedMemoryLine,
                      evidenceHandles: [
                        {
                          sourceKind: "message",
                          threadId: r20Binding.threadId,
                          messageId: MessageId.make("m-r20-1"),
                          observedAt: r20Now,
                        },
                      ],
                      status: "active",
                      createdAt: r20Now,
                      updatedAt: r20Now,
                    },
                  ],
                },
                buildNextManifest: (base) => ({
                  ...base,
                  dreaming: { ...base.dreaming, cursorSeq: 5, lastRunAt: r20Now },
                }),
              }),
            );
            expect(commitRes.conflict).toBe(false);
            // Re-plant a surviving pending-tx-v2.json marker matching the committed manifest, then
            // simulate a v2.16.0 Forget that only persisted claim.text hash (NOT memoryLine hash!).
            const committedManifestRaw = yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(r20MemDir, "manifest.json"), "utf8"),
            );
            const committedManifest = JSON.parse(committedManifestRaw);
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(r20MemDir, "pending-tx-v2.json"),
                JSON.stringify({
                  version: 2,
                  txId: NodeCrypto.randomUUID(),
                  bindingId: r20Binding.id,
                  expectedBaseRevision: initialRev,
                  policy: "rollback_unless_committed",
                  manifestHash: sha256Hex(committedManifestRaw),
                  nowIso: r20Now,
                  versionId: committedManifest.activeVersionId,
                  manifest: committedManifest,
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(r20MemDir, "exclusions.json"),
                JSON.stringify({
                  version: 1,
                  bindingId: r20Binding.id,
                  exclusions: [
                    {
                      id: NodeCrypto.randomUUID(),
                      scopeKey: `binding:${r20Binding.id}`,
                      contentHash: fingerprintMemoryContent(linkedClaimText),
                      createdAt: r20Now,
                    },
                  ],
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() => r20Store.recoverPendingOnly(r20Binding));
            const memAfterCommittedRec = yield* Effect.promise(() =>
              r20Store.readDiskMemory(r20Binding),
            );
            expect(memAfterCommittedRec.content).not.toContain("hillside ryokans");
            expect(memAfterCommittedRec.content).toContain("Prefers pour-over coffee");
            const exclAfterCommittedRec = yield* Effect.promise(() =>
              r20Store.readExclusions(r20Binding.id),
            );
            expect(
              exclAfterCommittedRec.exclusions.some(
                (e) => e.contentHash === fingerprintMemoryContent(linkedMemoryLine),
              ),
            ).toBe(true);
            const manifestAfterCommittedRec = yield* Effect.promise(() =>
              r20Store.readManifestOrDefault(r20Binding.id),
            );
            expect(manifestAfterCommittedRec.versions[0]!.summary).toBe(
              "Memory snapshot (redacted after forget)",
            );
            const verAfterCommittedRec = yield* Effect.promise(() =>
              r20Store.readVersion(r20Binding.id, manifestAfterCommittedRec.versions[0]!.versionId),
            );
            expect(verAfterCommittedRec?.content).not.toContain("hillside ryokans");

            // (2) P1-2: Pre-publication recovery scrubs forgotten live MEMORY.md even when disk
            // revision stayed at expectedBaseRevision!
            const prePubDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r20-prepub-" });
            const prePubHomeMgr = assistantHome(prePubDir, "personal");
            const prePubBinding = yield* Effect.promise(() => prePubHomeMgr.initialize());
            const prePubStore = memoryVersionStore(prePubDir);
            const prePubHome = prePubHomeMgr.directory(prePubBinding);
            const prePubMemPath = NodePath.join(prePubHome, "MEMORY.md");
            const prePubMemDir = memoryStatePaths(prePubDir, prePubBinding.id).dir;
            const prePubClaimId = NodeCrypto.randomUUID();
            const prePubBaseText = "- Lives near hidden cedar cove\n- Enjoys espresso\n";
            yield* Effect.promise(() =>
              NodeFSP.writeFile(prePubMemPath, prePubBaseText, { mode: 0o600 }),
            );
            const prePubBaseRev = sha256Hex(prePubBaseText);
            const prePubManifest = yield* Effect.promise(() =>
              prePubStore.reconcileWithDisk(prePubBinding, r20Now),
            );
            yield* Effect.promise(() =>
              prePubStore.writeClaims({
                version: 1,
                bindingId: prePubBinding.id,
                claims: [
                  {
                    claimId: prePubClaimId,
                    kind: "fact",
                    salience: "high",
                    confidence: 0.9 as const,
                    speaker: "user",
                    text: "Cedar cove residence",
                    memoryLine: "- Lives near hidden cedar cove",
                    evidenceHandles: [
                      {
                        sourceKind: "message",
                        threadId: prePubBinding.threadId,
                        messageId: MessageId.make("m-prepub-1"),
                        observedAt: r20Now,
                      },
                    ],
                    status: "active",
                    createdAt: r20Now,
                    updatedAt: r20Now,
                  },
                ],
              }),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(prePubMemDir, "pending-tx-v2.json"),
                JSON.stringify({
                  version: 2,
                  txId: NodeCrypto.randomUUID(),
                  bindingId: prePubBinding.id,
                  expectedBaseRevision: prePubBaseRev,
                  policy: "rollback_unless_committed",
                  nowIso: r20Now,
                  manifest: { ...prePubManifest, currentRevision: "a".repeat(64) },
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(prePubMemDir, "exclusions.json"),
                JSON.stringify({
                  version: 1,
                  bindingId: prePubBinding.id,
                  exclusions: [
                    {
                      id: NodeCrypto.randomUUID(),
                      scopeKey: `binding:${prePubBinding.id}`,
                      contentHash: fingerprintMemoryContent("Cedar cove residence"),
                      createdAt: r20Now,
                    },
                  ],
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() => prePubStore.recover(prePubBinding, r20Now));
            const prePubAfter = yield* Effect.promise(() =>
              prePubStore.readDiskMemory(prePubBinding),
            );
            expect(prePubAfter.content).not.toContain("hidden cedar cove");
            expect(prePubAfter.content).toContain("Enjoys espresso");

            // (3) P1-3: At 16,384 protected handle tombstones, a retained `•` bullet fails closed
            // instead of silently evicting the newly discovered linked exclusion hash!
            const capDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r20-cap-" });
            const capHomeMgr = assistantHome(capDir, "personal");
            const capBinding = yield* Effect.promise(() => capHomeMgr.initialize());
            const capStore = memoryVersionStore(capDir);
            const capHome = capHomeMgr.directory(capBinding);
            const capMemDir = memoryStatePaths(capDir, capBinding.id).dir;
            const capBulletMem = "• Secret bullet line\n- Ordinary note\n";
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(capHome, "MEMORY.md"), capBulletMem, { mode: 0o600 }),
            );
            yield* Effect.promise(() => capStore.reconcileWithDisk(capBinding, r20Now));
            const maxHandleExclusions = Array.from({ length: 16_384 }, (_, idx) => ({
              id: `00000000-0000-4000-8000-${String(idx).padStart(12, "0")}`,
              scopeKey: `binding:${capBinding.id}`,
              sourceHandleHash: fingerprintSourceHandle(`message:cap:${idx}`),
              createdAt: r20Now,
            }));
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(capMemDir, "exclusions.json"),
                JSON.stringify({
                  version: 1,
                  bindingId: capBinding.id,
                  exclusions: maxHandleExclusions,
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            const capBulletHash = fingerprintMemoryContent("Secret bullet line");
            const capErr = yield* Effect.promise(() =>
              capStore
                .validateExclusionsCapacity({
                  version: 1,
                  bindingId: capBinding.id,
                  exclusions: [
                    {
                      id: NodeCrypto.randomUUID(),
                      scopeKey: `binding:${capBinding.id}`,
                      contentHash: capBulletHash,
                      normalizedV2: true,
                      createdAt: r20Now,
                    },
                    ...maxHandleExclusions,
                  ],
                })
                .then(
                  () => null,
                  (err) => err as Error,
                ),
            );
            expect(capErr).not.toBeNull();
            expect(capErr?.message).toMatch(/limit reached/iu);

            // (4) P1-5: Rollback preserves independent v2.16.0 supersession ("Prefers tea" stays
            // superseded when "Prefers coffee" superseded it after staging!)
            const supDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r20-sup-" });
            const supHomeMgr = assistantHome(supDir, "personal");
            const supBinding = yield* Effect.promise(() => supHomeMgr.initialize());
            const supStore = memoryVersionStore(supDir);
            const supHome = supHomeMgr.directory(supBinding);
            const supMemDir = memoryStatePaths(supDir, supBinding.id).dir;
            const supTxId = NodeCrypto.randomUUID();
            const teaId = NodeCrypto.randomUUID();
            const coffeeId = NodeCrypto.randomUUID();
            const txReplacementId = NodeCrypto.randomUUID();
            const t1 = "2026-12-27T10:00:00.000Z";
            const t2 = "2026-12-27T10:05:00.000Z";
            const t3 = "2026-12-27T10:10:00.000Z";
            const teaActive: PavraMemoryClaim = {
              claimId: teaId,
              kind: "preference",
              salience: "high",
              confidence: 0.9 as const,
              speaker: "user",
              text: "Prefers tea",
              evidenceHandles: [
                {
                  sourceKind: "message",
                  threadId: supBinding.threadId,
                  messageId: MessageId.make("m-tea"),
                  observedAt: t1,
                },
              ],
              status: "active",
              createdAt: t1,
              updatedAt: t1,
            };
            const coffeeActive: PavraMemoryClaim = {
              claimId: coffeeId,
              kind: "preference",
              salience: "high",
              confidence: 0.9 as const,
              speaker: "user",
              text: "Prefers coffee",
              evidenceHandles: [
                {
                  sourceKind: "message",
                  threadId: supBinding.threadId,
                  messageId: MessageId.make("m-coffee"),
                  observedAt: t3,
                },
              ],
              status: "active",
              supersedesClaimId: teaId,
              createdAt: t3,
              updatedAt: t3,
            };
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(supHome, "MEMORY.md"), "- Prefers coffee\n", {
                mode: 0o600,
              }),
            );
            const supManifest0 = yield* Effect.promise(() =>
              supStore.reconcileWithDisk(supBinding, t3),
            );
            yield* Effect.promise(() =>
              supStore.writeClaims({
                version: 1,
                bindingId: supBinding.id,
                claims: [coffeeActive, { ...teaActive, status: "superseded", updatedAt: t3 }],
              }),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(supMemDir, `rollback-${supTxId}.claims.bak`),
                JSON.stringify({ version: 1, bindingId: supBinding.id, claims: [teaActive] }) +
                  "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(supMemDir, "pending-tx-v2.json"),
                JSON.stringify({
                  version: 2,
                  txId: supTxId,
                  bindingId: supBinding.id,
                  expectedBaseRevision: "b".repeat(64),
                  policy: "rollback_unless_committed",
                  nowIso: t2,
                  claimsStore: {
                    version: 1,
                    bindingId: supBinding.id,
                    claims: [
                      {
                        ...coffeeActive,
                        claimId: txReplacementId,
                        text: "Prefers matcha",
                        updatedAt: t2,
                      },
                      { ...teaActive, status: "superseded", updatedAt: t2 },
                    ],
                  },
                  rollback: { claims: { state: "file", backupPart: "claims" } },
                  manifest: {
                    ...supManifest0,
                    dreaming: { ...supManifest0.dreaming, cursorSeq: 12, lastRunAt: t2 },
                  },
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() => supStore.recoverPendingOnly(supBinding));
            const supClaimsAfter = yield* Effect.promise(() => supStore.readClaims(supBinding.id));
            expect(supClaimsAfter.claims.find((c) => c.claimId === teaId)?.status).toBe(
              "superseded",
            );
            expect(supClaimsAfter.claims.find((c) => c.claimId === coffeeId)?.status).toBe(
              "active",
            );

            // (5) P1-6 & UI P1: Editorial privacy blocks directional Plaza, legacy Square/Crescent/
            // Trail/Row tokens, and Chinese stent variants while keeping consumer stands eligible!
            expect(sanitizeSavedExcerptForEditorial("Alice moved to 123 W Maple Plaza")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("王芳植入了两枚进口支架")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("王芳植入了 2 枚 药物洗脱 支架")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("王芳接受了支架置入术")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("王芳刚植入了一枚药物洗脱 支架")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("装了手机支架")).toBe("装了手机支架");
            expect(sanitizeSavedExcerptForEditorial("装了 2 个手机支架")).toBe("装了 2 个手机支架");
            for (const suffix of ["square", "crescent", "trail", "row"]) {
              const legacyAddr = buildFeedGuidanceBlock({
                briefing: {
                  focus: "",
                  read: [],
                  feedback: [],
                  updatedAt: r20Now,
                  signals: [
                    {
                      itemId: `sig-addr-${suffix}`,
                      kind: "irrelevant",
                      sourceKind: "message",
                      reason: "conversation",
                      terms: ["alice", "moved", "maple", suffix],
                      updatedAt: r20Now,
                    },
                  ],
                },
              });
              expect(legacyAddr).toBeNull();
            }

            // (6) P2-2: Interrupted historical scrubbing leaving detail/manifest drift is healed
            // on recoverPendingOnly so rollback using manifest's advertised revision succeeds!
            const driftDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r20-drift-" });
            const driftHomeMgr = assistantHome(driftDir, "personal");
            const driftBinding = yield* Effect.promise(() => driftHomeMgr.initialize());
            const driftStore = memoryVersionStore(driftDir);
            const driftHome = driftHomeMgr.directory(driftBinding);
            const driftMemDir = memoryStatePaths(driftDir, driftBinding.id).dir;
            const driftMemPath = NodePath.join(driftHome, "MEMORY.md");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(driftMemPath, "- Keep\n- Secret line to remove soon!\n", {
                mode: 0o600,
              }),
            );
            const driftM0 = yield* Effect.promise(() =>
              driftStore.reconcileWithDisk(driftBinding, r20Now),
            );
            const v0Id = driftM0.versions[0]!.versionId;
            const v0Path = NodePath.join(driftMemDir, "versions", `${v0Id}.json`);
            const v0Json = JSON.parse(
              yield* Effect.promise(() => NodeFSP.readFile(v0Path, "utf8")),
            );
            const scrubbed6 = "- Keep";
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                v0Path,
                JSON.stringify({
                  ...v0Json,
                  content: scrubbed6,
                  revision: sha256Hex(scrubbed6),
                  lineCount: 1,
                  charCount: scrubbed6.length,
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() => driftStore.recoverPendingOnly(driftBinding));
            const healedManifest = yield* Effect.promise(() =>
              driftStore.readManifestOrDefault(driftBinding.id),
            );
            expect(healedManifest.versions[0]!.revision).toBe(sha256Hex(scrubbed6));
            expect(healedManifest.versions[0]!.charCount).toBe(6);

            // (7) P3: filterExpiredClaimLines preserves CRLF and CR line endings verbatim when 0
            // expired lines are removed!
            const mixedLineEndings = "- (Planet) Mercury\r\n- Keep CR\r- Plain LF";
            const expZero = filterExpiredClaimLines(
              mixedLineEndings,
              [
                {
                  claimId: NodeCrypto.randomUUID(),
                  kind: "fact",
                  salience: "low",
                  confidence: 0.9 as const,
                  speaker: "user",
                  text: "Mercury",
                  evidenceHandles: [
                    {
                      sourceKind: "message",
                      threadId: r20Binding.threadId,
                      messageId: MessageId.make("m-exp-0"),
                      observedAt: r20Now,
                    },
                  ],
                  status: "expired",
                  createdAt: r20Now,
                  updatedAt: r20Now,
                },
              ],
              Date.parse(r20Now),
            );
            expect(expZero.removedCount).toBe(0);
            expect(expZero.content).toBe(mixedLineEndings);

            // (8) Round 21 Backend regressions:
            //   - P1-7 / UI R22 P1 / P3: editorial DES/mm/full-width/hyphenated house number + benign consumer stands
            expect(sanitizeSavedExcerptForEditorial("王芳植入了2枚进口DES支架")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("王芳植入了两枚 DES 支架")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("王芳植入了 2.5mm 支架")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("王芳植入了２枚进口支架")).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("王芳植入了 ２ 枚进口支架")).toBeNull();
            expect(
              sanitizeSavedExcerptForEditorial("Alice moved to 123-B W Maple Plaza"),
            ).toBeNull();
            expect(sanitizeSavedExcerptForEditorial("安放手机支架")).toBe("安放手机支架");
            expect(sanitizeSavedExcerptForEditorial("安装了厨房置物支架")).toBe(
              "安装了厨房置物支架",
            );

            //   - P1-1 & P1-6: Reverse-link (memoryLine forgotten after v2.16.0 stripped memoryLine
            //     from claims.json) WITHOUT a pending marker persists claim textHash + claim:<id>
            //     handle and removes the claim + its pending conflicts!
            const revDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r21-revlink-" });
            const revHomeMgr = assistantHome(revDir, "personal");
            const revBinding = yield* Effect.promise(() => revHomeMgr.initialize());
            const revStore = memoryVersionStore(revDir);
            const revHome = revHomeMgr.directory(revBinding);
            const revMemDir = memoryStatePaths(revDir, revBinding.id).dir;
            const revClaimId = NodeCrypto.randomUUID();
            const revBullet = "- Stays at pinewood mountain lodge";
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(revHome, "MEMORY.md"), `${revBullet}\n- Keep tea\n`, {
                mode: 0o600,
              }),
            );
            const revM0 = yield* Effect.promise(() =>
              revStore.reconcileWithDisk(revBinding, r20Now),
            );
            // Write claim WITH memoryLine first (which creates claim-meta.json), then rewrite
            // claims.json WITHOUT memoryLine (simulating v2.16.0 Dreaming)!
            const revClaimBase: PavraMemoryClaim = {
              claimId: revClaimId,
              kind: "preference",
              salience: "high",
              confidence: 0.9 as const,
              speaker: "user",
              text: "Loves secluded pinewood retreats",
              quote: "I always book pinewood retreats",
              memoryLine: revBullet,
              evidenceHandles: [
                {
                  sourceKind: "message",
                  threadId: revBinding.threadId,
                  messageId: MessageId.make("m-rev-1"),
                  observedAt: r20Now,
                },
              ],
              status: "active",
              createdAt: r20Now,
              updatedAt: r20Now,
            };
            yield* Effect.promise(() =>
              revStore.writeClaims({
                version: 1,
                bindingId: revBinding.id,
                claims: [revClaimBase],
              }),
            );
            const { memoryLine: _droppedMemLine, ...v216ClaimNoMemLine } = revClaimBase;
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(revMemDir, "claims.json"),
                JSON.stringify({
                  version: 1,
                  bindingId: revBinding.id,
                  claims: [v216ClaimNoMemLine],
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            // Also seed a retained concurrent_edit conflict containing the forgotten bullet!
            const revConflictId = NodeCrypto.randomUUID();
            yield* Effect.promise(() =>
              NodeFSP.mkdir(NodePath.join(revMemDir, "conflicts"), {
                recursive: true,
                mode: 0o700,
              }),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(revMemDir, "conflicts", `${revConflictId}.json`),
                JSON.stringify({
                  version: 1,
                  conflictId: revConflictId,
                  currentText: revBullet,
                  candidateText: `${revBullet}\n- Keep tea`,
                  candidateMemoryContent: `${revBullet}\n- Keep tea`,
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(revMemDir, "manifest.json"),
                JSON.stringify({
                  ...revM0,
                  pendingConflicts: [
                    {
                      conflictId: revConflictId,
                      reason: "concurrent_edit",
                      createdAt: r20Now,
                      baseRevision: revM0.currentRevision,
                      currentText: "",
                      candidateText: "",
                      summary: "Concurrent edit",
                      observedAt: r20Now,
                      evidenceHandles: [],
                      sourceFingerprint: sha256Hex("rev-cfp"),
                      payloadExternal: true,
                    },
                  ],
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            // Legacy Forget only excluded the bullet line (no pending marker!)
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(revMemDir, "exclusions.json"),
                JSON.stringify({
                  version: 1,
                  bindingId: revBinding.id,
                  exclusions: [
                    {
                      id: NodeCrypto.randomUUID(),
                      scopeKey: `binding:${revBinding.id}`,
                      contentHash: fingerprintMemoryContent(revBullet),
                      createdAt: r20Now,
                    },
                  ],
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() => revStore.recover(revBinding, r20Now));
            const revClaimsAfter = yield* Effect.promise(() => revStore.readClaims(revBinding.id));
            expect(revClaimsAfter.claims).toHaveLength(0);
            const revExclAfter = yield* Effect.promise(() =>
              revStore.readExclusions(revBinding.id),
            );
            expect(
              revExclAfter.exclusions.some(
                (e) =>
                  e.contentHash === fingerprintMemoryContent("Loves secluded pinewood retreats"),
              ),
            ).toBe(true);
            const revManifestAfter = yield* Effect.promise(() =>
              revStore.readManifestOrDefault(revBinding.id),
            );
            expect(revManifestAfter.pendingConflicts).toHaveLength(0);
            const revConflictExists = yield* Effect.promise(() =>
              NodeFSP.lstat(NodePath.join(revMemDir, "conflicts", `${revConflictId}.json`))
                .then(() => true)
                .catch(() => false),
            );
            expect(revConflictExists).toBe(false);

            //   - P2-1: Equal-timestamp independent supersession keeps tea superseded on rollback!
            const eqDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r21-eqts-" });
            const eqHomeMgr = assistantHome(eqDir, "personal");
            const eqBinding = yield* Effect.promise(() => eqHomeMgr.initialize());
            const eqStore = memoryVersionStore(eqDir);
            const eqHome = eqHomeMgr.directory(eqBinding);
            const eqMemDir = memoryStatePaths(eqDir, eqBinding.id).dir;
            const eqTxId = NodeCrypto.randomUUID();
            const eqTeaId = NodeCrypto.randomUUID();
            const eqCoffeeId = NodeCrypto.randomUUID();
            const eqTxAddId = NodeCrypto.randomUUID();
            const eqTea: PavraMemoryClaim = {
              claimId: eqTeaId,
              kind: "preference",
              salience: "high",
              confidence: 0.9 as const,
              speaker: "user",
              text: "Prefers oolong tea",
              evidenceHandles: [
                {
                  sourceKind: "message",
                  threadId: eqBinding.threadId,
                  messageId: MessageId.make("m-eq-tea"),
                  observedAt: t1,
                },
              ],
              status: "active",
              createdAt: t1,
              updatedAt: t1,
            };
            const eqCoffee: PavraMemoryClaim = {
              claimId: eqCoffeeId,
              kind: "preference",
              salience: "high",
              confidence: 0.9 as const,
              speaker: "user",
              text: "Prefers black coffee",
              evidenceHandles: [
                {
                  sourceKind: "message",
                  threadId: eqBinding.threadId,
                  messageId: MessageId.make("m-eq-coffee"),
                  observedAt: t2,
                },
              ],
              status: "active",
              supersedesClaimId: eqTeaId,
              createdAt: t2,
              updatedAt: t2,
            };
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(eqHome, "MEMORY.md"), "- Prefers black coffee\n", {
                mode: 0o600,
              }),
            );
            const eqM0 = yield* Effect.promise(() => eqStore.reconcileWithDisk(eqBinding, t2));
            yield* Effect.promise(() =>
              eqStore.writeClaims({
                version: 1,
                bindingId: eqBinding.id,
                claims: [eqCoffee, { ...eqTea, status: "superseded", updatedAt: t2 }],
              }),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(eqMemDir, `rollback-${eqTxId}.claims.bak`),
                JSON.stringify({ version: 1, bindingId: eqBinding.id, claims: [eqTea] }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(eqMemDir, "pending-tx-v2.json"),
                JSON.stringify({
                  version: 2,
                  txId: eqTxId,
                  bindingId: eqBinding.id,
                  expectedBaseRevision: "c".repeat(64),
                  policy: "rollback_unless_committed",
                  nowIso: t2,
                  claimsStore: {
                    version: 1,
                    bindingId: eqBinding.id,
                    claims: [
                      { ...eqCoffee, claimId: eqTxAddId, text: "Prefers chai", updatedAt: t2 },
                      { ...eqTea, status: "superseded", updatedAt: t2 },
                    ],
                  },
                  rollback: { claims: { state: "file", backupPart: "claims" } },
                  manifest: eqM0,
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() => eqStore.recoverPendingOnly(eqBinding));
            const eqClaimsAfter = yield* Effect.promise(() => eqStore.readClaims(eqBinding.id));
            expect(eqClaimsAfter.claims.find((c) => c.claimId === eqTeaId)?.status).toBe(
              "superseded",
            );
            expect(eqClaimsAfter.claims.find((c) => c.claimId === eqCoffeeId)?.status).toBe(
              "active",
            );

            //   - P1-5 & P2-3: Interrupted scrub detail with redacted summary + active revision drift
            //     never un-redacts summary and updates currentRevision without duplicate import!
            const sumDriftDir = yield* fs.makeTempDirectoryScoped({
              prefix: "pavra-r21-sumdrift-",
            });
            const sumDriftHomeMgr = assistantHome(sumDriftDir, "personal");
            const sumDriftBinding = yield* Effect.promise(() => sumDriftHomeMgr.initialize());
            const sumDriftStore = memoryVersionStore(sumDriftDir);
            const sumDriftHome = sumDriftHomeMgr.directory(sumDriftBinding);
            const sumDriftMemDir = memoryStatePaths(sumDriftDir, sumDriftBinding.id).dir;
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(sumDriftHome, "MEMORY.md"),
                "- Keep\n- Secret fern\n",
                {
                  mode: 0o600,
                },
              ),
            );
            const sdM0 = yield* Effect.promise(() =>
              sumDriftStore.reconcileWithDisk(sumDriftBinding, r20Now),
            );
            const sdV0 = sdM0.versions[0]!;
            const sdV0Path = NodePath.join(sumDriftMemDir, "versions", `${sdV0.versionId}.json`);
            const sdClean = "- Keep\n";
            // Simulate detail + live MEMORY.md already scrubbed, while manifest still has old
            // summary "Saved Secret fern route for weekends" and old currentRevision!
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(sumDriftHome, "MEMORY.md"), sdClean, { mode: 0o600 }),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                sdV0Path,
                JSON.stringify({
                  ...sdV0,
                  revision: sha256Hex(sdClean),
                  summary: "Memory snapshot (redacted after forget)",
                  content: sdClean,
                  lineCount: 1,
                  charCount: sdClean.length,
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(sumDriftMemDir, "manifest.json"),
                JSON.stringify({
                  ...sdM0,
                  versions: [{ ...sdV0, summary: "Saved Secret fern route for weekends" }],
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(sumDriftMemDir, "exclusions.json"),
                JSON.stringify({
                  version: 1,
                  bindingId: sumDriftBinding.id,
                  exclusions: [
                    {
                      id: NodeCrypto.randomUUID(),
                      scopeKey: `binding:${sumDriftBinding.id}`,
                      contentHash: fingerprintMemoryContent("- Secret fern"),
                      createdAt: r20Now,
                    },
                  ],
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            const sdHealed = yield* Effect.promise(() =>
              sumDriftStore.recover(sumDriftBinding, r20Now),
            );
            expect(sdHealed.versions).toHaveLength(1);
            expect(sdHealed.currentRevision).toBe(sha256Hex(sdClean));
            expect(sdHealed.versions[0]!.summary).toBe("Memory snapshot (redacted after forget)");

            // (9) Round 22 Backend regressions (P1-1..P1-6, P2-1..P2-2):
            //   - P1-5 & P1-6: Parenthesized Chinese stents, multi-occurrence stent clauses, and
            //     unordered v2.16.0 legacy signals blocked while consumer stands remain eligible.
            for (const sensitive of [
              "王芳心脏植入了（DES）支架",
              "王芳植入了心脏（DES）支架",
              "王芳上周植入了两枚冠脉（DES）支架",
              "王芳植入了两枚药物洗脱（DES）支架",
              "王芳装了两个支架后换了手机支架",
            ]) {
              expect(sanitizeSavedExcerptForEditorial(sensitive)).toBeNull();
            }
            for (const legacyTerms of [
              ["des", "支架", "王芳", "芳植", "植入"],
              ["2.5mm", "支架", "王芳", "芳植", "植入", "入了"],
            ]) {
              expect(
                buildFeedGuidanceBlock({
                  briefing: {
                    focus: "",
                    read: [],
                    feedback: [],
                    updatedAt: r20Now,
                    signals: [
                      {
                        itemId: `sig-r22-${legacyTerms[0]}`,
                        kind: "irrelevant",
                        sourceKind: "message",
                        reason: "conversation",
                        terms: legacyTerms,
                        updatedAt: r20Now,
                      },
                    ],
                  },
                }),
              ).toBeNull();
            }

            //   - P1-1: Claim-only Forget scrubs Pavra-owned live MEMORY.md & keeps currentRevision aligned!
            const p11Dir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r22-p11-" });
            const p11Mgr = assistantHome(p11Dir, "personal");
            const p11Bind = yield* Effect.promise(() => p11Mgr.initialize());
            const p11Store = memoryVersionStore(p11Dir);
            const p11Home = p11Mgr.directory(p11Bind);
            const p11Bullet = "- Books pinewood mountain retreats";
            const p11ClaimId = NodeCrypto.randomUUID();
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(p11Home, "MEMORY.md"),
                `${p11Bullet}\n- Keeps matcha whisk\n`,
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() => p11Store.reconcileWithDisk(p11Bind, r20Now));
            yield* Effect.promise(() =>
              p11Store.writeClaims({
                version: 1,
                bindingId: p11Bind.id,
                claims: [
                  {
                    claimId: p11ClaimId,
                    kind: "preference",
                    salience: "high",
                    confidence: 0.9 as const,
                    speaker: "user",
                    text: "Prefers quiet forest lodges",
                    memoryLine: p11Bullet,
                    evidenceHandles: [
                      {
                        sourceKind: "message",
                        threadId: p11Bind.threadId,
                        messageId: MessageId.make("m-p11"),
                        observedAt: r20Now,
                      },
                    ],
                    status: "active",
                    createdAt: r20Now,
                    updatedAt: r20Now,
                  },
                ],
              }),
            );
            const p11Plan = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir: p11Dir,
                binding: p11Bind,
                threadId: p11Bind.threadId,
                query: "forest",
                nowIso: r20Now,
              }),
            );
            expect(p11Plan.plan.targets.every((t) => t.locationKind === "claim")).toBe(true);
            yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir: p11Dir,
                binding: p11Bind,
                storedPlan: p11Plan,
                targetIds: p11Plan.plan.targets.map((t) => t.targetId),
                nowIso: r20Now,
              }),
            );
            const p11DiskAfter = yield* Effect.promise(() => p11Store.readDiskMemory(p11Bind));
            const p11ManifestAfter = yield* Effect.promise(() =>
              p11Store.readManifestOrDefault(p11Bind.id),
            );
            expect(p11DiskAfter.content).not.toContain("pinewood mountain retreats");
            expect(p11DiskAfter.content).toContain("Keeps matcha whisk");
            expect(p11ManifestAfter.currentRevision).toBe(p11DiskAfter.revision);

            //   - P1-2: Dreaming correction persists memoryLine on the superseding claim!
            const p12Dir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r22-p12-" });
            const p12Mgr = assistantHome(p12Dir, "personal");
            const p12Bind = yield* Effect.promise(() => p12Mgr.initialize());
            const p12Store = memoryVersionStore(p12Dir);
            const p12Home = p12Mgr.directory(p12Bind);
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(p12Home, "MEMORY.md"),
                "- Prefers coffee for breakfast\n",
                {
                  mode: 0o600,
                },
              ),
            );
            yield* Effect.promise(() => p12Store.reconcileWithDisk(p12Bind, r20Now));
            const obsCoffeeId = NodeCrypto.randomUUID();
            yield* Effect.promise(() =>
              p12Store.writeClaims({
                version: 1,
                bindingId: p12Bind.id,
                claims: [
                  {
                    claimId: obsCoffeeId,
                    kind: "preference",
                    salience: "medium",
                    confidence: 0.7 as const,
                    speaker: "observed",
                    text: "Prefers coffee for breakfast",
                    memoryLine: "- Prefers coffee for breakfast",
                    evidenceHandles: [
                      {
                        sourceKind: "message",
                        threadId: p12Bind.threadId,
                        messageId: MessageId.make("m-p12-old"),
                        observedAt: t1,
                      },
                    ],
                    status: "active",
                    createdAt: t1,
                    updatedAt: t1,
                  },
                ],
              }),
            );
            const p12Snap = yield* Effect.promise(() =>
              buildDreamingSnapshot({
                stateDir: p12Dir,
                binding: p12Bind,
                mainThreadId: p12Bind.threadId,
                exchanges: [
                  {
                    request: {
                      threadId: p12Bind.threadId,
                      messageId: "m-p12-new",
                      text: "Actually I prefer jasmine tea for breakfast, please serve jasmine tea with breakfast instead of coffee.",
                      updatedAt: r20Now,
                    },
                    answer: {
                      threadId: p12Bind.threadId,
                      messageId: "a-p12-new",
                      text: "Got it, I will serve jasmine tea with breakfast.",
                      updatedAt: r20Now,
                    },
                  },
                ],
                nowIso: r20Now,
              }),
            );
            expect(p12Snap).not.toBeNull();
            const p12Candidates = parseDreamCandidates(p12Snap!, [
              {
                index: 0,
                note: "I prefer jasmine tea for breakfast",
                headline: "correction|high|0.9|user",
                update: "Serve jasmine tea with breakfast",
                idea: "supersedes:coffee",
                reason: "prefer jasmine tea for breakfast",
              },
            ]);
            const p12Plan = consolidateDreamCandidates(p12Snap!, p12Candidates, r20Now);
            expect(p12Plan.newClaims.length).toBeGreaterThanOrEqual(1);
            yield* Effect.promise(() =>
              commitDreamingPlan({
                stateDir: p12Dir,
                binding: p12Bind,
                snapshot: p12Snap!,
                plan: p12Plan,
                startedAt: r20Now,
                nowIso: r20Now,
                nowDate: "2026-12-27",
              }),
            );
            const p12Claims = yield* Effect.promise(() => p12Store.readClaims(p12Bind.id));
            const p12NewClaim = p12Claims.claims.find(
              (c) => c.status === "active" && c.text.includes("jasmine tea"),
            );
            expect(p12NewClaim?.memoryLine).toBe("- Serve jasmine tea with breakfast");

            //   - P1-3: Already-full 16,384 legacy exclusions store recovers via overflow sidecar
            //     without bricking main memory while preserving all 16,384 original tombstones!
            const p13Dir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r22-p13-" });
            const p13Mgr = assistantHome(p13Dir, "personal");
            const p13Bind = yield* Effect.promise(() => p13Mgr.initialize());
            const p13Store = memoryVersionStore(p13Dir);
            const p13Home = p13Mgr.directory(p13Bind);
            const p13MemDir = memoryStatePaths(p13Dir, p13Bind.id).dir;
            const p13Bullet = "- Books cedar ridge cabin";
            const p13ClaimId = NodeCrypto.randomUUID();
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(p13Home, "MEMORY.md"), `${p13Bullet}\n- Keep oak\n`, {
                mode: 0o600,
              }),
            );
            yield* Effect.promise(() => p13Store.reconcileWithDisk(p13Bind, r20Now));
            yield* Effect.promise(() =>
              p13Store.writeClaims({
                version: 1,
                bindingId: p13Bind.id,
                claims: [
                  {
                    claimId: p13ClaimId,
                    kind: "preference",
                    salience: "high",
                    confidence: 0.9 as const,
                    speaker: "user",
                    text: "Loves cedar ridge retreats",
                    quote: "Book cedar ridge every fall",
                    memoryLine: p13Bullet,
                    evidenceHandles: [
                      {
                        sourceKind: "message",
                        threadId: p13Bind.threadId,
                        messageId: MessageId.make("m-p13"),
                        observedAt: r20Now,
                      },
                    ],
                    status: "active",
                    createdAt: r20Now,
                    updatedAt: r20Now,
                  },
                ],
              }),
            );
            const fullLegacyExcl = [
              {
                id: "00000000-0000-4000-8000-000000000001",
                scopeKey: `binding:${p13Bind.id}`,
                contentHash: fingerprintMemoryContent(p13Bullet),
                createdAt: r20Now,
              },
              ...Array.from({ length: 16_383 }, (_, idx) => ({
                id: `00000000-0000-4000-8000-${String(idx + 2).padStart(12, "0")}`,
                scopeKey: `binding:${p13Bind.id}`,
                sourceHandleHash: fingerprintSourceHandle(`message:full:${idx}`),
                createdAt: r20Now,
              })),
            ];
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(p13MemDir, "exclusions.json"),
                JSON.stringify({
                  version: 1,
                  bindingId: p13Bind.id,
                  exclusions: fullLegacyExcl,
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            // Must succeed twice in a row, scrub claim & bullet, preserve 16,384 primary entries!
            yield* Effect.promise(() => p13Store.recoverPendingOnly(p13Bind));
            yield* Effect.promise(() => p13Store.recoverPendingOnly(p13Bind));
            const p13Primary = JSON.parse(
              yield* Effect.promise(() =>
                NodeFSP.readFile(NodePath.join(p13MemDir, "exclusions.json"), "utf8"),
              ),
            );
            expect(p13Primary.exclusions).toHaveLength(16_384);
            expect(
              (yield* Effect.promise(() => p13Store.readClaims(p13Bind.id))).claims,
            ).toHaveLength(0);
            const p13AllExcl = yield* Effect.promise(() => p13Store.readExclusions(p13Bind.id));
            expect(
              p13AllExcl.exclusions.some(
                (e) => e.contentHash === fingerprintMemoryContent("Loves cedar ridge retreats"),
              ),
            ).toBe(true);

            //   - P2-1 & P2-2: Corrupted main historical version does NOT block side-chat Forget,
            //     and orphaned conflicts/<id>.json files are pruned on recoverPendingOnly!
            const p21Dir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r22-p21-" });
            const p21Mgr = assistantHome(p21Dir, "personal");
            const p21Bind = yield* Effect.promise(() => p21Mgr.initialize());
            const p21Store = memoryVersionStore(p21Dir);
            const p21Home = p21Mgr.directory(p21Bind);
            const p21MemDir = memoryStatePaths(p21Dir, p21Bind.id).dir;
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(p21Home, "MEMORY.md"), "- Main note\n", {
                mode: 0o600,
              }),
            );
            const p21M0 = yield* Effect.promise(() => p21Store.reconcileWithDisk(p21Bind, r20Now));
            // Seed an orphaned external conflict payload and verify recoverPendingOnly deletes it!
            const orphanCid = NodeCrypto.randomUUID();
            yield* Effect.promise(() =>
              NodeFSP.mkdir(NodePath.join(p21MemDir, "conflicts"), {
                recursive: true,
                mode: 0o700,
              }),
            );
            const orphanPath = NodePath.join(p21MemDir, "conflicts", `${orphanCid}.json`);
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                orphanPath,
                JSON.stringify({
                  version: 1,
                  conflictId: orphanCid,
                  currentText: "- Orphan forgotten text",
                  candidateText: "- Orphan candidate",
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() => p21Store.recoverPendingOnly(p21Bind));
            expect(
              yield* Effect.promise(() =>
                NodeFSP.lstat(orphanPath)
                  .then(() => true)
                  .catch(() => false),
              ),
            ).toBe(false);
            // Now corrupt main historical version file and verify side-chat Forget still succeeds!
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(p21MemDir, "versions", `${p21M0.versions[0]!.versionId}.json`),
                "{not-valid-json",
                { mode: 0o600 },
              ),
            );
            const sideTid21 = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}${NodeCrypto.randomUUID()}`);
            const p21SideDailyDir = yield* Effect.promise(() =>
              sideChatDailyMemoryDir(p21Dir, p21Bind, sideTid21, true),
            );
            const p21SideDaily = NodePath.join(p21SideDailyDir, "2026-12-27.md");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(p21SideDaily, "- [10:00:00] (fact) Side-chat ephemeral note\n", {
                mode: 0o600,
              }),
            );
            const sidePlan21 = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir: p21Dir,
                binding: p21Bind,
                threadId: sideTid21,
                query: "ephemeral",
                nowIso: r20Now,
              }),
            );
            expect(sidePlan21.plan.targets.length).toBeGreaterThanOrEqual(1);
            const sideSweep21 = yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir: p21Dir,
                binding: p21Bind,
                storedPlan: sidePlan21,
                targetIds: sidePlan21.plan.targets.map((t) => t.targetId),
                nowIso: r20Now,
              }),
            );
            expect(sideSweep21.removedHomeNotes).toBe(1);

            // (10) Round 23 Backend + Round 24 UI server regressions:
            //   - Editorial: parenthesized commas/colons, lenticular brackets 【DES】, post-stent
            //     `已植入` / `(DES)植入`, English `coronary DES implants`, and actual v2.16.0 legacy
            //     tokenizations blocked while consumer stands stay eligible.
            for (const sensitive of [
              "王芳植入了（DES，2.5mm）支架",
              "王芳植入了（直径：2.5mm）支架",
              "王芳的支架已植入",
              "王芳支架（DES）植入",
              "王芳植入了心脏（DES，2.5mm）支架",
              "王芳上周植入了两枚冠脉（DES，直径2.5mm）支架",
              "王芳植入了心脏【DES】支架",
              "Wang Fang received two coronary DES implants",
            ]) {
              expect(sanitizeSavedExcerptForEditorial(sensitive)).toBeNull();
            }
            for (const legacyTerms of [
              ["2.5mm", "王芳", "支架"],
              ["王芳", "枚支", "支架"],
              ["手机", "机支", "支架", "王芳", "芳做", "做了", "了支"],
            ]) {
              expect(
                buildFeedGuidanceBlock({
                  briefing: {
                    focus: "",
                    read: [],
                    feedback: [],
                    updatedAt: r20Now,
                    signals: [
                      {
                        itemId: `sig-r23-${legacyTerms[0]}`,
                        kind: "irrelevant",
                        sourceKind: "message",
                        reason: "conversation",
                        terms: legacyTerms,
                        updatedAt: r20Now,
                      },
                    ],
                  },
                }),
              ).toBeNull();
            }
            expect(sanitizeSavedExcerptForEditorial("安放手机支架")).toBe("安放手机支架");
            expect(sanitizeSavedExcerptForEditorial("安装了厨房置物支架")).toBe(
              "安装了厨房置物支架",
            );

            //   - P1-1: Full 16,384 handle store rejects confirming Forget for an external MEMORY line
            //     instead of silently discarding the new exclusion hash!
            const p23CapDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r23-cap-" });
            const p23CapMgr = assistantHome(p23CapDir, "personal");
            const p23CapBind = yield* Effect.promise(() => p23CapMgr.initialize());
            const p23CapStore = memoryVersionStore(p23CapDir);
            const p23CapHome = p23CapMgr.directory(p23CapBind);
            const p23CapMemDir = memoryStatePaths(p23CapDir, p23CapBind.id).dir;
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(p23CapHome, "MEMORY.md"), "- Keep daisy\n", {
                mode: 0o600,
              }),
            );
            yield* Effect.promise(() => p23CapStore.reconcileWithDisk(p23CapBind, r20Now));
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(p23CapMemDir, "exclusions.json"),
                JSON.stringify({
                  version: 1,
                  bindingId: p23CapBind.id,
                  exclusions: Array.from({ length: 16_384 }, (_, idx) => ({
                    id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
                    scopeKey: `binding:${p23CapBind.id}`,
                    sourceHandleHash: fingerprintSourceHandle(`message:r23:${idx}`),
                    createdAt: r20Now,
                  })),
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            // Externally append a line with NO retained snapshot, then preview + confirm Forget!
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(p23CapHome, "MEMORY.md"),
                "- Keep daisy\n- Private violets only\n",
                { mode: 0o600 },
              ),
            );
            const violetPlan = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir: p23CapDir,
                binding: p23CapBind,
                threadId: p23CapBind.threadId,
                query: "violets",
                nowIso: r20Now,
              }),
            );
            expect(violetPlan.plan.targets.length).toBeGreaterThanOrEqual(1);
            const violetErr = yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir: p23CapDir,
                binding: p23CapBind,
                storedPlan: violetPlan,
                targetIds: violetPlan.plan.targets.map((t) => t.targetId),
                nowIso: r20Now,
              }).then(
                () => null,
                (err) => err as Error,
              ),
            );
            expect(violetErr).not.toBeNull();
            expect(violetErr?.message).toMatch(/limit reached/iu);

            //   - P1-2 + P1-3 + P3-1: Word-span summary redaction after v2.16.0 Forget deleted claim
            //     plaintext, orphan version pruning + readVersion unretained rejection, and inline
            //     conflict pruning of obsolete same-ID external payload!
            const p23SumDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r23-sum-" });
            const p23SumMgr = assistantHome(p23SumDir, "personal");
            const p23SumBind = yield* Effect.promise(() => p23SumMgr.initialize());
            const p23SumStore = memoryVersionStore(p23SumDir);
            const p23SumHome = p23SumMgr.directory(p23SumBind);
            const p23SumMemDir = memoryStatePaths(p23SumDir, p23SumBind.id).dir;
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(p23SumHome, "MEMORY.md"), "- Keep base\n", {
                mode: 0o600,
              }),
            );
            const p23M0 = yield* Effect.promise(() =>
              p23SumStore.reconcileWithDisk(p23SumBind, r20Now),
            );
            yield* Effect.promise(() =>
              p23SumStore.commitMemoryWrite({
                binding: p23SumBind,
                baseRevision: p23M0.currentRevision,
                content: "- Keep base\n- Books pinewood mountain retreats\n",
                actor: "user",
                summary: "Saved Prefers quiet forest lodges for holidays",
                nowIso: r20Now,
              }),
            );
            // Plant an unretained orphan version snapshot AND an inline conflict with stale external file
            const orphanVid = NodeCrypto.randomUUID();
            const orphanVerPath = NodePath.join(p23SumMemDir, "versions", `${orphanVid}.json`);
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                orphanVerPath,
                JSON.stringify({
                  versionId: orphanVid,
                  revision: sha256Hex("- Orphan secret"),
                  createdAt: r20Now,
                  actor: "user",
                  summary: "Orphan secret summary",
                  lineCount: 1,
                  charCount: 15,
                  content: "- Orphan secret",
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            // readVersion MUST reject unretained version ID even before recovery prunes it!
            expect(
              yield* Effect.promise(() => p23SumStore.readVersion(p23SumBind.id, orphanVid)),
            ).toBeNull();
            // Simulate v2.16.0 Forget excluding ONLY the claim text hash (claim plaintext gone!)
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(p23SumMemDir, "exclusions.json"),
                JSON.stringify({
                  version: 1,
                  bindingId: p23SumBind.id,
                  exclusions: [
                    {
                      id: NodeCrypto.randomUUID(),
                      scopeKey: `binding:${p23SumBind.id}`,
                      contentHash: fingerprintMemoryContent("Prefers quiet forest lodges"),
                      createdAt: r20Now,
                    },
                  ],
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() => p23SumStore.recoverPendingOnly(p23SumBind));
            const p23Healed = yield* Effect.promise(() =>
              p23SumStore.readManifestOrDefault(p23SumBind.id),
            );
            expect(p23Healed.versions[0]!.summary).toBe("Memory snapshot (redacted after forget)");
            // Orphan version file was physically pruned!
            expect(
              yield* Effect.promise(() =>
                NodeFSP.lstat(orphanVerPath)
                  .then(() => true)
                  .catch(() => false),
              ),
            ).toBe(false);

            //   - P2-1: Side-chat Forget succeeds even when main `versions` dir has wrong mode 0755!
            yield* Effect.promise(() =>
              NodeFSP.chmod(NodePath.join(p23SumMemDir, "versions"), 0o755),
            );
            const sideTid23 = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}${NodeCrypto.randomUUID()}`);
            const p23SideDailyDir = yield* Effect.promise(() =>
              sideChatDailyMemoryDir(p23SumDir, p23SumBind, sideTid23, true),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(p23SideDailyDir, "2026-12-27.md"),
                "- [10:00:00] (fact) Isolated side note under bad versions mode\n",
                { mode: 0o600 },
              ),
            );
            const sidePlan23 = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir: p23SumDir,
                binding: p23SumBind,
                threadId: sideTid23,
                query: "Isolated side note",
                nowIso: r20Now,
              }),
            );
            const sideSweep23 = yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir: p23SumDir,
                binding: p23SumBind,
                storedPlan: sidePlan23,
                targetIds: sidePlan23.plan.targets.map((t) => t.targetId),
                nowIso: r20Now,
              }),
            );
            expect(sideSweep23.removedHomeNotes).toBe(1);
          }

          // (11) Round 24 Backend + Round 25 UI-Server regressions:
          //   - P1-5, P1-6, P2-1 + UI-R25 P1: Medical stent punctuation/removal/restenosis/English
          //     implants, legacy split measurement tokenization, and benign consumer stand preservation!
          const r20Now = "2026-12-27T11:30:00.000Z";
          {
            const blockedR24 = [
              "王芳的支架（DES，2.5mm）：已植入",
              "王芳的支架（DES）已取出",
              "Wang Fang received a retinal implant",
              "王芳的支架，已植入",
              "王芳的支架（DES，2.5mm），昨天已植入。",
              "王芳的支架（DES，直径2.5mm）：昨天已植入",
              "王芳的支架（DES，2.5mm）发生了再狭窄",
            ];
            for (const text of blockedR24) {
              expect(sanitizeSavedExcerptForEditorial(text)).toBeNull();
              const g =
                buildFeedGuidanceBlock({
                  savedExcerpts: [text],
                }) ?? "";
              expect(g).not.toContain("王芳");
              expect(g).not.toContain("retinal");
              expect(g).not.toContain("再狭窄");
            }
            // Legacy split measurement tokens ("手机支架" + "王芳2.5毫米支架") MUST be blocked,
            // while benign consumer stands ("厨房置物支架", "安装厨房置物支架") MUST stay eligible!
            const legacySplitGuidance =
              buildFeedGuidanceBlock({
                briefing: {
                  focus: "",
                  read: [],
                  feedback: [],
                  signals: [
                    {
                      itemId: "r24-split-mm",
                      kind: "irrelevant",
                      sourceKind: "message",
                      reason: "topic",
                      terms: ["2.5", "王芳", "手机", "机支", "支架", "毫米", "米支"],
                      updatedAt: r20Now,
                    },
                    {
                      itemId: "r24-kitchen-1",
                      kind: "irrelevant",
                      sourceKind: "message",
                      reason: "topic",
                      terms: ["厨房", "房置", "置物", "物支", "支架"],
                      updatedAt: r20Now,
                    },
                    {
                      itemId: "r24-kitchen-2",
                      kind: "irrelevant",
                      sourceKind: "message",
                      reason: "topic",
                      terms: ["安装", "装厨", "厨房", "房置", "置物", "物支", "支架"],
                      updatedAt: r20Now,
                    },
                  ],
                },
              }) ?? "";
            expect(legacySplitGuidance).not.toContain("王芳");
            expect(legacySplitGuidance).not.toContain("毫米");
            expect(legacySplitGuidance).toContain("厨房");
            expect(legacySplitGuidance).toContain("置物");
          }

          //   - P1-1 + P1-2: Durable summary redaction survives stale-detail retry, trailing-period
          //     English claims, and tail Chinese spans in 60+ char summaries!
          {
            const p24Dir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r24-sum-" });
            const p24Mgr = assistantHome(p24Dir, "personal");
            const p24Bind = yield* Effect.promise(() => p24Mgr.initialize());
            const p24Store = memoryVersionStore(p24Dir);
            const p24Home = p24Mgr.directory(p24Bind);
            const p24Paths = memoryStatePaths(p24Dir, p24Bind.id);
            yield* Effect.promise(() =>
              NodeFSP.writeFile(NodePath.join(p24Home, "MEMORY.md"), "- Base\n", { mode: 0o600 }),
            );
            const m0 = yield* Effect.promise(() => p24Store.reconcileWithDisk(p24Bind, r20Now));
            const c1 = yield* Effect.promise(() =>
              p24Store.commitMemoryWrite({
                binding: p24Bind,
                baseRevision: m0.currentRevision,
                content: "- Base\n- Period note\n",
                actor: "user",
                summary: "Saved Prefers quiet forest lodges. For later",
                nowIso: r20Now,
              }),
            );
            const longZhSummary =
              "这是一条用于测试历史版本摘要末尾长中文跨度匹配的较长摘要记录信息内容并且包含每周三去康复中心";
            const c2 = yield* Effect.promise(() =>
              p24Store.commitMemoryWrite({
                binding: p24Bind,
                baseRevision: c1.manifest.currentRevision,
                content: "- Base\n- Period note\n- Tail zh note\n",
                actor: "user",
                summary: longZhSummary,
                nowIso: r20Now,
              }),
            );
            const c3 = yield* Effect.promise(() =>
              p24Store.commitMemoryWrite({
                binding: p24Bind,
                baseRevision: c2.manifest.currentRevision,
                content: "- Base\n- Period note\n- Tail zh note\n- Interruption test\n",
                actor: "user",
                summary: "Memory snapshot (redacted after forget)",
                nowIso: r20Now,
              }),
            );
            // Simulate interrupted Phase 2a: manifest has REDACTED summary on c3, while its detail
            // file on disk STILL holds an unredacted legacy summary!
            const c3DetailPath = p24Paths.versionFile(c3.versionId!);
            const c3DetailRaw = JSON.parse(
              yield* Effect.promise(() => NodeFSP.readFile(c3DetailPath, "utf8")),
            ) as Record<string, unknown>;
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                c3DetailPath,
                JSON.stringify({
                  ...c3DetailRaw,
                  summary: "Stale unredacted detail summary that must never return",
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            // Write exclusions for both trailing-period English claim and tail Chinese span
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                p24Paths.exclusionsFile,
                JSON.stringify({
                  version: 1,
                  bindingId: p24Bind.id,
                  exclusions: [
                    {
                      id: NodeCrypto.randomUUID(),
                      scopeKey: `binding:${p24Bind.id}`,
                      contentHash: fingerprintMemoryContent("Prefers quiet forest lodges."),
                      createdAt: r20Now,
                    },
                    {
                      id: NodeCrypto.randomUUID(),
                      scopeKey: `binding:${p24Bind.id}`,
                      contentHash: fingerprintMemoryContent("每周三去康复中心"),
                      createdAt: r20Now,
                    },
                  ],
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            yield* Effect.promise(() => p24Store.recoverPendingOnly(p24Bind));
            const healed = yield* Effect.promise(() => p24Store.readManifestOrDefault(p24Bind.id));
            for (const vid of [c1.versionId!, c2.versionId!, c3.versionId!]) {
              const summaryRow = healed.versions.find((v) => v.versionId === vid);
              expect(summaryRow?.summary).toBe("Memory snapshot (redacted after forget)");
              const detailRow = yield* Effect.promise(() => p24Store.readVersion(p24Bind.id, vid));
              expect(detailRow?.summary).toBe("Memory snapshot (redacted after forget)");
            }
          }

          //   - P1-3 + P1-4: Side-chat compaction at 16,383 handles rejects without dropping new
          //     contentHash, AND side epoch write near 4 MiB byte cap rejects cleanly without
          //     corrupting side-exclusions.json!
          {
            const p24SideDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r24-sidecap-" });
            const p24SideMgr = assistantHome(p24SideDir, "personal");
            const p24SideBind = yield* Effect.promise(() => p24SideMgr.initialize());
            const p24SideStore = memoryVersionStore(p24SideDir);
            const p24SidePaths = memoryStatePaths(p24SideDir, p24SideBind.id);
            const sideTid24 = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}${NodeCrypto.randomUUID()}`);
            yield* Effect.promise(() =>
              NodeFSP.mkdir(p24SidePaths.dir, { recursive: true, mode: 0o700 }),
            );
            const sideHandles = Array.from({ length: 16_383 }, (_, idx) => ({
              id: NodeCrypto.randomUUID(),
              scopeKey: `thread:${sideTid24}`,
              sourceHandleHash: sha256Hex(`side-handle-${idx}`),
              createdAt: r20Now,
            }));
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                p24SidePaths.sideExclusionsFile,
                JSON.stringify({
                  version: 1,
                  bindingId: p24SideBind.id,
                  sideEpochs: [{ threadId: sideTid24, epoch: 1 }],
                  exclusions: sideHandles,
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            const dailyDir24 = yield* Effect.promise(() =>
              sideChatDailyMemoryDir(p24SideDir, p24SideBind, sideTid24, true),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(dailyDir24, "2026-12-27.md"),
                "- [10:00:00] (fact) Side full capacity daily note\n",
                { mode: 0o600 },
              ),
            );
            const plan24Cap = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir: p24SideDir,
                binding: p24SideBind,
                threadId: sideTid24,
                query: "Side full capacity",
                nowIso: r20Now,
              }),
            );
            const capErr = yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir: p24SideDir,
                binding: p24SideBind,
                storedPlan: plan24Cap,
                targetIds: plan24Cap.plan.targets.map((t) => t.targetId),
                nowIso: r20Now,
              }).then(
                () => null,
                (err) => err as Error,
              ),
            );
            expect(capErr).not.toBeNull();
            expect(capErr?.message).toMatch(/limit reached/iu);

            // P1-4: Near 4 MiB byte cap, forgetting in a second side chat rejects cleanly before
            // mutating the daily note and leaves side-exclusions.json 100% readable!
            const sideTid24B = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}${NodeCrypto.randomUUID()}`);
            const byteFillEntries = [
              ...Array.from({ length: 7_632 }, (_, idx) => ({
                id: NodeCrypto.randomUUID(),
                scopeKey: `thread:${sideTid24}`,
                contentHash: sha256Hex(`side-norm-${idx}`),
                normalizedV2: true as const,
                createdAt: r20Now,
              })),
              ...Array.from({ length: 8_750 }, (_, idx) => ({
                id: NodeCrypto.randomUUID(),
                scopeKey: `thread:${sideTid24}`,
                sourceHandleHash: sha256Hex(`side-byte-h-${idx}`),
                createdAt: r20Now,
              })),
            ];
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                p24SidePaths.sideExclusionsFile,
                JSON.stringify({
                  version: 1,
                  bindingId: p24SideBind.id,
                  sideEpochs: [{ threadId: sideTid24, epoch: 1 }],
                  exclusions: byteFillEntries,
                }) + "\n",
                { mode: 0o600 },
              ),
            );
            const dailyDir24B = yield* Effect.promise(() =>
              sideChatDailyMemoryDir(p24SideDir, p24SideBind, sideTid24B, true),
            );
            const dailyFile24B = NodePath.join(dailyDir24B, "2026-12-27.md");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(dailyFile24B, "- [10:00:00] (fact) Byte cap side note\n", {
                mode: 0o600,
              }),
            );
            const plan24Byte = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir: p24SideDir,
                binding: p24SideBind,
                threadId: sideTid24B,
                query: "Byte cap side note",
                nowIso: r20Now,
              }),
            );
            const byteErr = yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir: p24SideDir,
                binding: p24SideBind,
                storedPlan: plan24Byte,
                targetIds: plan24Byte.plan.targets.map((t) => t.targetId),
                nowIso: r20Now,
              }).then(
                () => null,
                (err) => err as Error,
              ),
            );
            expect(byteErr).not.toBeNull();
            expect(byteErr?.message).toMatch(/maximum safe size/iu);
            // Store remains completely readable and recoverPendingOnly succeeds!
            const sideReadAfter = yield* Effect.promise(() =>
              p24SideStore.readSideExclusions(p24SideBind.id),
            );
            expect(sideReadAfter.exclusions.length).toBe(byteFillEntries.length);
            yield* Effect.promise(() => p24SideStore.recoverPendingOnly(p24SideBind));
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Round 25 UI P2-5: natural claim expiry wakes already-open idle subscribe() stream on tick",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const expDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r25-exp-wake-" });
          const expMgr = assistantHome(expDir, "personal");
          const expBind = {
            ...(yield* Effect.promise(() => expMgr.initialize())),
            launched: true,
          };
          yield* Effect.promise(() => expMgr.storeBinding(expBind));
          const expStore = memoryVersionStore(expDir);
          const t0 = Date.parse("2026-12-27T12:00:00.000Z");
          yield* TestClock.setTime(t0);
          const tempClaimId = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            expStore.writeClaims({
              version: 1,
              bindingId: expBind.id,
              claims: [
                {
                  claimId: tempClaimId,
                  kind: "fact",
                  salience: "medium",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Short-lived hotel booking",
                  evidenceHandles: [
                    { sourceKind: "memory", observedAt: "2026-12-27T12:00:00.000Z" },
                  ],
                  status: "active",
                  validUntil: "2026-12-27T12:00:01.000Z",
                  createdAt: "2026-12-27T12:00:00.000Z",
                  updatedAt: "2026-12-27T12:00:00.000Z",
                },
              ],
            }),
          );
          const expLayer = Layer.effect(
            PavraMemoryService.PavraMemoryService,
            PavraMemoryService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir: expDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: null,
                resolve: () => Effect.succeed(expBind),
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: expBind,
                    projectId: expBind.projectId,
                    archived: false,
                    threadId: tid,
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getTimelinePage: () =>
                  Effect.succeed({ items: [], hasMore: false, hasEarlier: false }),
                getThreadShell: (tid: ThreadId) =>
                  Effect.succeed({
                    id: tid,
                    archivedAt: null,
                    deletedAt: null,
                    activeRunId: null,
                    latestRunCompletedAt: null,
                    latestUserMessageAt: null,
                  }),
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () => Effect.succeed(null),
              } as unknown as JournalWriter.JournalWriter["Service"]),
            ),
          );
          yield* Effect.gen(function* () {
            const memSvc = yield* PavraMemoryService.PavraMemoryService;
            const q = yield* Queue.unbounded<string>();
            yield* Effect.forkScoped(
              memSvc
                .subscribe(expBind.threadId)
                .pipe(
                  Stream.runForEach((snap) =>
                    Queue.offer(
                      q,
                      snap.claims.find((c) => c.claimId === tempClaimId)?.status ?? "missing",
                    ).pipe(Effect.asVoid),
                  ),
                ),
            );
            const firstStatus = yield* Queue.take(q);
            expect(firstStatus).toBe("active");
            yield* TestClock.adjust("2 minutes");
            yield* memSvc.tick;
            const nextStatus = yield* Queue.take(q);
            expect(nextStatus).toBe("expired");
          }).pipe(Effect.provide(expLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Round 25 Backend + Round 26 UI-Server regressions: immediate readVersion redaction, 34-word/70-char/Markdown summary scrubbing, cross-chat side compaction fail-closed, pre-workspace epoch check, medical/benign editorial filters, and slot-201 claim-meta expiry wakeup",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const r25Now = "2026-12-27T12:00:00.000Z";

          // 1. Medical disclosures & benign consumer stands (B-R25 P1-4, P1-5, P2-7 + UI-R26 P1)
          const blockedR25 = [
            "王芳2.5毫米支架",
            "王芳的DES支架",
            "王芳的支架内狭窄",
            "王芳的支架已移除",
            "王芳的支架——昨天已植入",
            "王芳的支架内发生狭窄",
            "王芳昨天植入了人工耳蜗",
          ];
          for (const text of blockedR25) {
            expect(sanitizeSavedExcerptForEditorial(text)).toBeNull();
          }
          const eligibleR25 = [
            "车载手机支架防脱落",
            "厨房置物支架松动脱落",
            "手机支架（2.5mm）",
            "厨房置物支架",
            "安装厨房置物支架",
          ];
          for (const text of eligibleR25) {
            expect(sanitizeSavedExcerptForEditorial(text)).not.toBeNull();
          }
          const legacyR25Guidance =
            buildFeedGuidanceBlock({
              briefing: {
                focus: "",
                read: [],
                feedback: [],
                signals: [
                  {
                    itemId: "r25-int-mm",
                    kind: "irrelevant",
                    sourceKind: "message",
                    reason: "topic",
                    terms: ["mm", "手机", "机支", "支架", "王芳"],
                    updatedAt: r25Now,
                  },
                  {
                    itemId: "r25-zhuang",
                    kind: "irrelevant",
                    sourceKind: "message",
                    reason: "topic",
                    terms: ["手机", "机支", "支架", "王芳", "芳需", "需装", "装支"],
                    updatedAt: r25Now,
                  },
                  {
                    itemId: "r25-kitchen-ok",
                    kind: "irrelevant",
                    sourceKind: "message",
                    reason: "topic",
                    terms: ["安装", "装厨", "厨房", "房置", "置物", "物支", "支架"],
                    updatedAt: r25Now,
                  },
                ],
              },
            }) ?? "";
          expect(legacyR25Guidance).not.toContain("王芳");
          expect(legacyR25Guidance).not.toContain("装支");
          expect(legacyR25Guidance).toContain("厨房");

          // 2. B-R25 P1-1 & P1-2: readVersion immediately honors manifest redaction sentinel,
          //    34-word English claim, 70-char Chinese claim, and Markdown-wrapped claim!
          const dir25 = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r25-sum-" });
          const mgr25 = assistantHome(dir25, "personal");
          const bind25 = yield* Effect.promise(() => mgr25.initialize());
          const store25 = memoryVersionStore(dir25);
          const home25 = mgr25.directory(bind25);
          const paths25 = memoryStatePaths(dir25, bind25.id);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(home25, "MEMORY.md"), "- Base\n", { mode: 0o600 }),
          );
          const m0 = yield* Effect.promise(() => store25.reconcileWithDisk(bind25, r25Now));
          const claim34Words =
            "a b c d e f g h i j k l m n o p q r s t u v w x y z aa bb cc dd ee ff gg hh";
          const claim70Zh =
            "每周三晚上固定前往城东社区康复中心进行四十五分钟肩颈理疗并且记录详细的物理治疗恢复进度与医生给出的居家拉伸建议清单内容";
          const v1 = yield* Effect.promise(() =>
            store25.commitMemoryWrite({
              binding: bind25,
              baseRevision: m0.currentRevision,
              content: "- Base\n- V1\n",
              actor: "user",
              summary: `Saved ${claim34Words} end`,
              nowIso: r25Now,
            }),
          );
          const v2 = yield* Effect.promise(() =>
            store25.commitMemoryWrite({
              binding: bind25,
              baseRevision: v1.manifest.currentRevision,
              content: "- Base\n- V2\n",
              actor: "user",
              summary: `摘要：${claim70Zh}结束`,
              nowIso: r25Now,
            }),
          );
          const v3 = yield* Effect.promise(() =>
            store25.commitMemoryWrite({
              binding: bind25,
              baseRevision: v2.manifest.currentRevision,
              content: "- Base\n- V3\n",
              actor: "user",
              summary: "Saved **Prefers quiet forest lodges.** For later",
              nowIso: r25Now,
            }),
          );
          // Test P1-1: manifest has REDACTED sentinel while detail file on disk is still unredacted
          const v3DetailPath = paths25.versionFile(v3.versionId!);
          const curMan = yield* Effect.promise(() => store25.readManifestOrDefault(bind25.id));
          yield* Effect.promise(() =>
            store25.writeManifest({
              ...curMan,
              versions: curMan.versions.map((v) =>
                v.versionId === v3.versionId
                  ? { ...v, summary: "Memory snapshot (redacted after forget)" }
                  : v,
              ),
            }),
          );
          const v3ReadImmediate = yield* Effect.promise(() =>
            store25.readVersion(bind25.id, v3.versionId!),
          );
          expect(v3ReadImmediate?.summary).toBe("Memory snapshot (redacted after forget)");
          // Restore v3 manifest summary to test Markdown matching + 34-word + 70-char matching
          yield* Effect.promise(() => store25.writeManifest(curMan));
          expect(yield* Effect.promise(() => NodeFSP.readFile(v3DetailPath, "utf8"))).toContain(
            "**Prefers quiet forest lodges.**",
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              paths25.exclusionsFile,
              JSON.stringify({
                version: 1,
                bindingId: bind25.id,
                exclusions: [
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${bind25.id}`,
                    contentHash: fingerprintMemoryContent(claim34Words),
                    createdAt: r25Now,
                  },
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${bind25.id}`,
                    contentHash: fingerprintMemoryContent(claim70Zh),
                    createdAt: r25Now,
                  },
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${bind25.id}`,
                    contentHash: fingerprintMemoryContent("Prefers quiet forest lodges."),
                    createdAt: r25Now,
                  },
                ],
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          // Even BEFORE recovery, readVersion redacts all three summaries!
          for (const vid of [v1.versionId!, v2.versionId!, v3.versionId!]) {
            const detail = yield* Effect.promise(() => store25.readVersion(bind25.id, vid));
            expect(detail?.summary).toBe("Memory snapshot (redacted after forget)");
          }
          yield* Effect.promise(() => store25.recoverPendingOnly(bind25));
          const healed25 = yield* Effect.promise(() => store25.readManifestOrDefault(bind25.id));
          for (const vid of [v1.versionId!, v2.versionId!, v3.versionId!]) {
            expect(healed25.versions.find((v) => v.versionId === vid)?.summary).toBe(
              "Memory snapshot (redacted after forget)",
            );
          }

          // 3. B-R25 P1-3 & P2-6: Cross-chat side compaction NEVER evicts side A content hashes,
          //    AND rejected side-chat Forget at byte cap leaves workspace order & revision untouched!
          const sideDir25 = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r25-side-" });
          const sideMgr25 = assistantHome(sideDir25, "personal");
          const sideBind25 = yield* Effect.promise(() => sideMgr25.initialize());
          const sideStore25 = memoryVersionStore(sideDir25);
          const sidePaths25 = memoryStatePaths(sideDir25, sideBind25.id);
          const sideA = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}${NodeCrypto.randomUUID()}`);
          const sideB = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}${NodeCrypto.randomUUID()}`);
          yield* Effect.promise(() =>
            NodeFSP.mkdir(sidePaths25.dir, { recursive: true, mode: 0o700 }),
          );
          const wsStore25 = assistantWorkspaceStore(sideDir25);
          const ws0 = yield* Effect.promise(() => wsStore25.read(sideBind25));
          yield* Effect.promise(() =>
            wsStore25.write(sideBind25, {
              ...ws0,
              revision: 1,
              results: [
                {
                  id: taskKey("message", sideB, "m-r25-1", ""),
                  threadId: sideB,
                  source: {
                    kind: "message",
                    threadId: sideB,
                    messageId: "m-r25-1",
                    itemId: TurnItemId.make("i-r25-1"),
                  },
                  kind: "message",
                  title: "First result",
                  preview: "First kept summary",
                  goalId: null,
                  updatedAt: r25Now,
                },
                {
                  id: taskKey("message", sideB, "m-r25-2", ""),
                  threadId: sideB,
                  source: {
                    kind: "message",
                    threadId: sideB,
                    messageId: "m-r25-2",
                    itemId: TurnItemId.make("i-r25-2"),
                  },
                  kind: "message",
                  title: "Second result",
                  preview: "Second target summary",
                  goalId: null,
                  updatedAt: r25Now,
                },
              ],
            }),
          );
          // Seed 10,382 handles + 6,001 content hashes in side A (= 16,383)
          const sideAFull = [
            ...Array.from({ length: 10_382 }, (_, i) => ({
              id: NodeCrypto.randomUUID(),
              scopeKey: `thread:${sideA}`,
              sourceHandleHash: sha256Hex(`sideA-h-${i}`),
              createdAt: r25Now,
            })),
            ...Array.from({ length: 6_001 }, (_, i) => ({
              id: NodeCrypto.randomUUID(),
              scopeKey: `thread:${sideA}`,
              contentHash: sha256Hex(`sideA-c-${i}`),
              normalizedV2: true as const,
              createdAt: r25Now,
            })),
          ];
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              sidePaths25.sideExclusionsFile,
              JSON.stringify({
                version: 1,
                bindingId: sideBind25.id,
                sideEpochs: [{ threadId: sideA, epoch: 1 }],
                exclusions: sideAFull,
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          const planB = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir: sideDir25,
              binding: sideBind25,
              threadId: sideB,
              query: "Second target summary",
              nowIso: r25Now,
            }),
          );
          const errB = yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir: sideDir25,
              binding: sideBind25,
              storedPlan: planB,
              targetIds: planB.plan.targets.map((t) => t.targetId),
              nowIso: r25Now,
            }).then(
              () => null,
              (err) => err as Error,
            ),
          );
          expect(errB).not.toBeNull();
          expect(errB?.message).toMatch(/limit reached/iu);
          // Side A's 6,001 content hashes are ALL intact AND workspace stayed at revision 1 [First, Second]!
          const sideAfterA = yield* Effect.promise(() =>
            sideStore25.readSideExclusions(sideBind25.id),
          );
          expect(sideAfterA.exclusions.length).toBe(16_383);
          const wsAfter = yield* Effect.promise(() => wsStore25.read(sideBind25));
          expect(wsAfter.revision).toBe(1);
          expect((wsAfter.results ?? []).map((r) => r.title)).toEqual([
            "First result",
            "Second result",
          ]);

          // 4. Rolled-off timed claim at slot 201 retained ONLY in claim-meta.json
          //    wakes idle subscriber on tick after TestClock crosses its validUntil!
          const metaDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r25-meta201-" });
          const metaMgr = assistantHome(metaDir, "personal");
          const metaBind = {
            ...(yield* Effect.promise(() => metaMgr.initialize())),
            launched: true,
          };
          yield* Effect.promise(() => metaMgr.storeBinding(metaBind));
          const metaStore = memoryVersionStore(metaDir);
          const metaHome = metaMgr.directory(metaBind);
          const t0 = Date.parse("2026-12-27T12:00:00.000Z");
          yield* TestClock.setTime(t0);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(metaHome, "MEMORY.md"),
              "- Stable keep line\n- Slot 201 temporary trip\n",
              { mode: 0o600 },
            ),
          );
          const claims201: PavraMemoryClaim[] = [
            ...Array.from({ length: 200 }, (_, i) => ({
              claimId: NodeCrypto.randomUUID(),
              kind: "fact" as const,
              salience: "low" as const,
              confidence: 0.9 as const,
              speaker: "user" as const,
              text: `Filler active claim ${i}`,
              evidenceHandles: [{ sourceKind: "memory" as const, observedAt: r25Now }],
              status: "active" as const,
              createdAt: r25Now,
              updatedAt: r25Now,
            })),
            {
              claimId: NodeCrypto.randomUUID(),
              kind: "fact" as const,
              salience: "medium" as const,
              confidence: 0.9 as const,
              speaker: "user" as const,
              text: "Slot 201 temporary trip",
              memoryLine: "- Slot 201 temporary trip",
              evidenceHandles: [{ sourceKind: "memory" as const, observedAt: r25Now }],
              status: "active" as const,
              validUntil: "2026-12-27T12:00:01.000Z",
              createdAt: r25Now,
              updatedAt: r25Now,
            },
          ];
          yield* Effect.promise(() =>
            metaStore.writeClaims({
              version: 1,
              bindingId: metaBind.id,
              claims: claims201,
            }),
          );
          const metaLayer = Layer.effect(
            PavraMemoryService.PavraMemoryService,
            PavraMemoryService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir: metaDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: null,
                resolve: () => Effect.succeed(metaBind),
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: metaBind,
                    projectId: metaBind.projectId,
                    archived: false,
                    threadId: tid,
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getTimelinePage: () =>
                  Effect.succeed({ items: [], hasMore: false, hasEarlier: false }),
                getThreadShell: (tid: ThreadId) =>
                  Effect.succeed({
                    id: tid,
                    archivedAt: null,
                    deletedAt: null,
                    activeRunId: null,
                    latestRunCompletedAt: null,
                    latestUserMessageAt: null,
                  }),
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () => Effect.succeed(null),
              } as unknown as JournalWriter.JournalWriter["Service"]),
            ),
          );
          yield* Effect.gen(function* () {
            const memSvc = yield* PavraMemoryService.PavraMemoryService;
            const q = yield* Queue.unbounded<string>();
            yield* Effect.forkScoped(
              memSvc
                .subscribe(metaBind.threadId)
                .pipe(
                  Stream.runForEach((snap) => Queue.offer(q, snap.content).pipe(Effect.asVoid)),
                ),
            );
            const before = yield* Queue.take(q);
            expect(before).toContain("Slot 201 temporary trip");
            yield* TestClock.adjust("2 minutes");
            yield* memSvc.tick;
            const after = yield* Queue.take(q);
            expect(after).not.toContain("Slot 201 temporary trip");
            expect(after).toContain("Stable keep line");
          }).pipe(Effect.provide(metaLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Round 26 regressions: inline Markdown/legacy bullet summaries, clinical stent adjacency & stenosis, benign 植入/设置入口, library-only slot-201 wakeup, and corrupt claim-meta fail-closed",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const nowIso = "2026-12-27T12:00:00.000Z";

          // 1. Single-token Markdown, internal emphasis, link-wrapped text, and legacy bullet
          //    hashes are scrubbed in version summaries & recovery without leaking forgotten text.
          const sumDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r26-sum-" });
          const sumMgr = assistantHome(sumDir, "personal");
          const sumBind = {
            ...(yield* Effect.promise(() => sumMgr.initialize())),
            launched: true,
          };
          yield* Effect.promise(() => sumMgr.storeBinding(sumBind));
          const sumStore = memoryVersionStore(sumDir);
          const sumHome = sumMgr.directory(sumBind);
          const sumPaths = memoryStatePaths(sumDir, sumBind.id);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(sumHome, "MEMORY.md"), "- Base\n", { mode: 0o600 }),
          );
          const sumM0 = yield* Effect.promise(() => sumStore.reconcileWithDisk(sumBind, nowIso));
          const v1 = yield* Effect.promise(() =>
            sumStore.commitMemoryWrite({
              binding: sumBind,
              baseRevision: sumM0.currentRevision,
              content: "- Stable memory entry\n",
              actor: "user",
              summary: "**Sertraline**",
              nowIso,
            }),
          );
          const v2 = yield* Effect.promise(() =>
            sumStore.commitMemoryWrite({
              binding: sumBind,
              baseRevision: v1.manifest.currentRevision,
              content: "- Stable memory entry\n- Extra note\n",
              actor: "user",
              summary: "Saved **Prefers** quiet *forest* lodges",
              nowIso,
            }),
          );
          const v3 = yield* Effect.promise(() =>
            sumStore.commitMemoryWrite({
              binding: sumBind,
              baseRevision: v2.manifest.currentRevision,
              content: "- Stable memory entry\n- Extra note\n- Third note\n",
              actor: "user",
              summary: "Saved Lake apartment code for later",
              nowIso,
            }),
          );
          expect(v1.versionId).toBeDefined();
          expect(v2.versionId).toBeDefined();
          expect(v3.versionId).toBeDefined();
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              sumPaths.exclusionsFile,
              JSON.stringify({
                version: 1,
                bindingId: sumBind.id,
                exclusions: [
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${sumBind.id}`,
                    contentHash: fingerprintMemoryContent("Sertraline"),
                    normalizedV2: true,
                    createdAt: nowIso,
                  },
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${sumBind.id}`,
                    contentHash: fingerprintMemoryContent("Prefers quiet forest lodges"),
                    normalizedV2: true,
                    createdAt: nowIso,
                  },
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${sumBind.id}`,
                    // Legacy pre-v2.17 hash recorded from a bulleted line without normalizedV2.
                    contentHash: sha256Hex("pavra-memory-content:• lake apartment code"),
                    createdAt: nowIso,
                  },
                ],
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          const readV1 = yield* Effect.promise(() =>
            sumStore.readVersion(sumBind.id, v1.versionId!),
          );
          const readV2 = yield* Effect.promise(() =>
            sumStore.readVersion(sumBind.id, v2.versionId!),
          );
          const readV3 = yield* Effect.promise(() =>
            sumStore.readVersion(sumBind.id, v3.versionId!),
          );
          expect(readV1?.summary).toBe("Memory snapshot (redacted after forget)");
          expect(readV2?.summary).toBe("Memory snapshot (redacted after forget)");
          expect(readV3?.summary).toBe("Memory snapshot (redacted after forget)");

          // 2. Chinese clinical stent adjacency, stenosis phrasing, colon DES, legacy signals,
          //    and benign 设置入口 / 植入广告 / consumer phone stands.
          const blockedExcerpts = [
            "手机收到王芳的支架（2.5mm）已移位的消息",
            "手机备忘：王芳支架（2.5mm）",
            "王芳的支架内发生了狭窄",
            "王芳的支架内出现了狭窄",
            "王芳的支架内有狭窄",
            "王芳的支架内严重狭窄",
            "王芳的支架内重度狭窄",
            "王芳的支架内再次狭窄",
            "王芳的支架内约50%狭窄",
            "王芳的支架出现了狭窄",
            "王芳的支架：DES",
            "王芳的支架是DES",
          ];
          for (const sample of blockedExcerpts) {
            expect(sanitizeSavedExcerptForEditorial(sample)).toBeNull();
          }
          const eligibleExcerpts = [
            "Android 设置入口在哪里",
            "视频里植入了广告",
            "脚本植入问题排查",
            "车载手机支架防脱落评测",
            "厨房置物支架松动脱落怎么固定",
            "铝合金手机支架（2.5mm）推荐",
          ];
          for (const sample of eligibleExcerpts) {
            expect(sanitizeSavedExcerptForEditorial(sample)).not.toBeNull();
          }
          const legacyGuidance =
            buildFeedGuidanceBlock({
              briefing: {
                focus: "",
                read: [],
                feedback: [],
                signals: [
                  {
                    itemId: "card-r26-legacy-stent",
                    kind: "irrelevant",
                    sourceKind: "message",
                    reason: "topic",
                    terms: ["手机", "王芳", "芳支", "支架", "架移", "移位"],
                    updatedAt: nowIso,
                  },
                ],
              },
            }) ?? "";
          expect(legacyGuidance).not.toContain("支架");
          expect(legacyGuidance).not.toContain("移位");

          // 3. Slot-201 claim referenced ONLY in custom.md (MEMORY.md unchanged!) wakes idle
          //    subscribe() stream via expiredMetaCount when TestClock crosses validUntil.
          const lib201Dir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r26-lib201-" });
          const lib201Mgr = assistantHome(lib201Dir, "personal");
          const lib201Bind = {
            ...(yield* Effect.promise(() => lib201Mgr.initialize())),
            launched: true,
          };
          yield* Effect.promise(() => lib201Mgr.storeBinding(lib201Bind));
          const lib201Store = memoryVersionStore(lib201Dir);
          const lib201Home = lib201Mgr.directory(lib201Bind);
          const slot201Id = NodeCrypto.randomUUID();
          const t0 = Date.parse("2026-12-27T12:00:00.000Z");
          yield* TestClock.setTime(t0);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(lib201Home, "MEMORY.md"), "- Stable keep line\n", {
              mode: 0o600,
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(lib201Home, "custom.md"),
              `- Packing note\n- Temp note <!-- claim:${slot201Id} -->\n`,
              { mode: 0o600 },
            ),
          );
          const claims201Lib: PavraMemoryClaim[] = [
            ...Array.from({ length: 200 }, (_, i) => ({
              claimId: NodeCrypto.randomUUID(),
              kind: "fact" as const,
              salience: "low" as const,
              confidence: 0.9 as const,
              speaker: "user" as const,
              text: `Filler claim ${i}`,
              evidenceHandles: [{ sourceKind: "memory" as const, observedAt: nowIso }],
              status: "active" as const,
              createdAt: nowIso,
              updatedAt: nowIso,
            })),
            {
              claimId: slot201Id,
              kind: "fact" as const,
              salience: "medium" as const,
              confidence: 0.9 as const,
              speaker: "user" as const,
              text: "Library-only timed claim",
              evidenceHandles: [{ sourceKind: "memory" as const, observedAt: nowIso }],
              status: "active" as const,
              validUntil: "2026-12-27T12:00:05.000Z",
              createdAt: nowIso,
              updatedAt: nowIso,
            },
          ];
          yield* Effect.promise(() =>
            lib201Store.writeClaims({
              version: 1,
              bindingId: lib201Bind.id,
              claims: claims201Lib,
            }),
          );
          const lib201Layer = Layer.effect(
            PavraMemoryService.PavraMemoryService,
            PavraMemoryService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir: lib201Dir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: null,
                resolve: () => Effect.succeed(lib201Bind),
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: lib201Bind,
                    projectId: lib201Bind.projectId,
                    archived: false,
                    threadId: tid,
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getTimelinePage: () =>
                  Effect.succeed({ items: [], hasMore: false, hasEarlier: false }),
                getThreadShell: (tid: ThreadId) =>
                  Effect.succeed({
                    id: tid,
                    archivedAt: null,
                    deletedAt: null,
                    activeRunId: null,
                    latestRunCompletedAt: null,
                    latestUserMessageAt: null,
                  }),
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () => Effect.succeed(null),
              } as unknown as JournalWriter.JournalWriter["Service"]),
            ),
          );
          yield* Effect.gen(function* () {
            const memSvc = yield* PavraMemoryService.PavraMemoryService;
            const q = yield* Queue.unbounded<number>();
            yield* Effect.forkScoped(
              memSvc
                .subscribe(lib201Bind.threadId)
                .pipe(
                  Stream.runForEach((snap) =>
                    Queue.offer(q, snap.expiredMetaCount ?? 0).pipe(Effect.asVoid),
                  ),
                ),
            );
            expect(yield* Queue.take(q)).toBe(0);
            yield* TestClock.adjust("2 minutes");
            yield* memSvc.tick;
            expect(yield* Queue.take(q)).toBe(1);
          }).pipe(Effect.provide(lib201Layer));

          // 4. Corrupt claim-meta.json causes writeAssistantLibraryFile to fail closed instead
          //    of overwriting a Library file referencing an expired claim.
          const lib201Paths = memoryStatePaths(lib201Dir, lib201Bind.id);
          const customBefore = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(lib201Home, "custom.md"), "utf8"),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(lib201Paths.claimMetaFile, "{corrupt json", { mode: 0o600 }),
          );
          const writeErr = yield* Effect.promise(() =>
            writeAssistantLibraryFile({
              stateDir: lib201Dir,
              binding: lib201Bind,
              path: "custom.md",
              baseRevision: sha256Hex(customBefore),
              content: "- Overwritten draft\n",
              exclusions: buildExclusionLookup(
                { version: 1, bindingId: lib201Bind.id, exclusions: [] },
                lib201Bind.threadId,
              ),
              nowMs: t0 + 120_000,
            }).then(
              () => null,
              (err) => err as Error,
            ),
          );
          expect(writeErr).not.toBeNull();
          const customAfter = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(lib201Home, "custom.md"), "utf8"),
          );
          expect(customAfter).toBe(customBefore);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Round 27 regressions: punctuation-adjacent summaries, parenthesized stent & reproductive implants, 支架内置 benign, bare claim Forget, Library-only meta compaction, and CJK recovery perf",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const nowIso = "2026-12-27T12:00:00.000Z";

          // 1. Punctuation-adjacent & reference-link version summaries scrubbed against v2.16.0 hashes.
          const sumDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r27-sum-" });
          const sumMgr = assistantHome(sumDir, "personal");
          const sumBind = {
            ...(yield* Effect.promise(() => sumMgr.initialize())),
            launched: true,
          };
          yield* Effect.promise(() => sumMgr.storeBinding(sumBind));
          const sumStore = memoryVersionStore(sumDir);
          const sumHome = sumMgr.directory(sumBind);
          const sumPaths = memoryStatePaths(sumDir, sumBind.id);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(sumHome, "MEMORY.md"), "- Base\n", { mode: 0o600 }),
          );
          let curRev = (yield* Effect.promise(() => sumStore.reconcileWithDisk(sumBind, nowIso)))
            .currentRevision;
          const summaries = [
            "Saved **Sertraline**—daily",
            "Saved **Sertraline**:50mg daily",
            "Saved [Sertraline][1] for later",
            "Saved Lake apartment code—keep safe",
          ];
          const versionIds: string[] = [];
          for (let i = 0; i < summaries.length; i += 1) {
            const committed = yield* Effect.promise(() =>
              sumStore.commitMemoryWrite({
                binding: sumBind,
                baseRevision: curRev,
                content: `- Base\n- Line ${i}\n`,
                actor: "user",
                summary: summaries[i]!,
                nowIso,
              }),
            );
            curRev = committed.manifest.currentRevision;
            versionIds.push(committed.versionId!);
          }
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              sumPaths.exclusionsFile,
              JSON.stringify({
                version: 1,
                bindingId: sumBind.id,
                exclusions: [
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${sumBind.id}`,
                    contentHash: sha256Hex("pavra-memory-content:sertraline"),
                    createdAt: nowIso,
                  },
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${sumBind.id}`,
                    contentHash: sha256Hex("pavra-memory-content:• lake apartment code"),
                    createdAt: nowIso,
                  },
                ],
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          for (const vid of versionIds) {
            const detail = yield* Effect.promise(() => sumStore.readVersion(sumBind.id, vid));
            expect(detail?.summary).toBe("Memory snapshot (redacted after forget)");
          }

          // 2. Parenthesized clinical stent types, reproductive/medical implants, and benign 支架内置/内侧.
          const blockedR27 = [
            "王芳的支架（DES）",
            "王芳支架【DES】",
            "王芳的支架（药物洗脱）",
            "王芳植入了人工晶状体",
            "王芳植入了避孕环",
            "王芳植入了两枚胚胎",
            "王芳昨天置入了宫内节育器",
            "王芳昨天植入了避孕棒",
            "王芳昨天做了皮下避孕植入",
          ];
          for (const sample of blockedR27) {
            expect(sanitizeSavedExcerptForEditorial(sample)).toBeNull();
          }
          const eligibleR27 = [
            "手机支架内置无线充电",
            "厨房置物支架内侧怎么清洁",
            "Android 设置入口在哪里",
            "视频里植入了广告",
            "脚本植入",
            "车载手机支架防脱落",
            "厨房置物支架松动脱落",
          ];
          for (const sample of eligibleR27) {
            expect(sanitizeSavedExcerptForEditorial(sample)).not.toBeNull();
          }

          // 3. Bare `claim:<uuid>` Library note stays hidden & read-only after Forget by claimId.
          const bareDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r27-bare-" });
          const bareMgr = assistantHome(bareDir, "personal");
          const bareBind = {
            ...(yield* Effect.promise(() => bareMgr.initialize())),
            launched: true,
          };
          yield* Effect.promise(() => bareMgr.storeBinding(bareBind));
          const bareStore = memoryVersionStore(bareDir);
          const bareHome = bareMgr.directory(bareBind);
          const bareClaimId = NodeCrypto.randomUUID();
          const pastIso = "2026-12-26T12:00:00.000Z";
          yield* Effect.promise(() =>
            bareStore.writeClaims({
              version: 1,
              bindingId: bareBind.id,
              claims: [
                {
                  claimId: bareClaimId,
                  kind: "fact",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Lake apartment code",
                  evidenceHandles: [{ sourceKind: "memory", observedAt: pastIso }],
                  status: "active",
                  validUntil: pastIso,
                  createdAt: pastIso,
                  updatedAt: pastIso,
                },
              ],
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(bareHome, "custom-bare.md"),
              `- Keep line\n- Lake apartment code claim:${bareClaimId}\n`,
              { mode: 0o600 },
            ),
          );
          const barePlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir: bareDir,
              binding: bareBind,
              threadId: bareBind.threadId,
              claimId: bareClaimId,
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir: bareDir,
              binding: bareBind,
              storedPlan: barePlan,
              targetIds: barePlan.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          yield* Effect.promise(() => bareStore.recoverPendingOnly(bareBind));
          const bareExcl = buildExclusionLookup(
            yield* Effect.promise(() => bareStore.readExclusions(bareBind.id)),
            bareBind.threadId,
          );
          const bareRead = yield* Effect.promise(() =>
            readAssistantLibraryFile({
              stateDir: bareDir,
              binding: bareBind,
              path: "custom-bare.md",
              exclusions: bareExcl,
              nowMs: Date.parse(nowIso),
            }),
          );
          expect(bareRead.content).not.toContain("Lake apartment code");
          expect(bareRead.readOnly).toBe(true);

          // 4. Claim-meta compaction at 16,384 cap preserves Library-only expired claim metadata.
          const compDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r27-comp-" });
          const compMgr = assistantHome(compDir, "personal");
          const compBind = {
            ...(yield* Effect.promise(() => compMgr.initialize())),
            launched: true,
          };
          yield* Effect.promise(() => compMgr.storeBinding(compBind));
          const compStore = memoryVersionStore(compDir);
          const compHome = compMgr.directory(compBind);
          const compPaths = memoryStatePaths(compDir, compBind.id);
          yield* Effect.promise(() =>
            compStore.writeClaims({
              version: 1,
              bindingId: compBind.id,
              claims: [],
            }),
          );
          const oldestClaimId = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(compHome, "notes"), { recursive: true, mode: 0o700 }),
          );
          const packingContent = `- Tent\n- Secret gate <!-- claim:${oldestClaimId} -->\n`;
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(compHome, "notes", "packing.md"), packingContent, {
              mode: 0o600,
            }),
          );
          const metaEntries16k = [
            {
              claimId: oldestClaimId,
              validUntil: pastIso,
              expired: true,
              textHash: sha256Hex("pavra-memory-content:secret gate"),
            },
            ...Array.from({ length: 16_383 }, () => ({
              claimId: NodeCrypto.randomUUID(),
              validUntil: pastIso,
              expired: true,
            })),
          ];
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              compPaths.claimMetaFile,
              JSON.stringify({
                version: 1,
                bindingId: compBind.id,
                entries: metaEntries16k,
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          // Add one new timed claim to trigger compaction past 16,384 entries.
          yield* Effect.promise(() =>
            compStore.writeClaims({
              version: 1,
              bindingId: compBind.id,
              claims: [
                {
                  claimId: NodeCrypto.randomUUID(),
                  kind: "fact",
                  salience: "medium",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Trigger compaction timed claim",
                  evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                  status: "active",
                  validUntil: "2027-01-01T00:00:00.000Z",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          const compExcl = buildExclusionLookup(
            { version: 1, bindingId: compBind.id, exclusions: [] },
            compBind.threadId,
          );
          const packingRead = yield* Effect.promise(() =>
            readAssistantLibraryFile({
              stateDir: compDir,
              binding: compBind,
              path: "notes/packing.md",
              exclusions: compExcl,
              nowMs: Date.parse(nowIso),
            }),
          );
          expect(packingRead.content).not.toContain("Secret gate");
          expect(packingRead.readOnly).toBe(true);
          const compWriteErr = yield* Effect.promise(() =>
            writeAssistantLibraryFile({
              stateDir: compDir,
              binding: compBind,
              path: "notes/packing.md",
              baseRevision: sha256Hex(packingContent),
              content: "- Overwritten\n",
              exclusions: compExcl,
              nowMs: Date.parse(nowIso),
            }).then(
              () => null,
              (err) => err as Error,
            ),
          );
          expect(compWriteErr).not.toBeNull();

          // 5. Six distinct 170-char Han summaries + 1 unrelated v2.16.0 exclusion recover quickly
          //    without repeated synchronous stalls.
          const perfDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r27-perf-" });
          const perfMgr = assistantHome(perfDir, "personal");
          const perfBind = {
            ...(yield* Effect.promise(() => perfMgr.initialize())),
            launched: true,
          };
          yield* Effect.promise(() => perfMgr.storeBinding(perfBind));
          const perfStore = memoryVersionStore(perfDir);
          const perfHome = perfMgr.directory(perfBind);
          const perfPaths = memoryStatePaths(perfDir, perfBind.id);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(perfHome, "MEMORY.md"), "- Base\n", { mode: 0o600 }),
          );
          let perfRev = (yield* Effect.promise(() => perfStore.reconcileWithDisk(perfBind, nowIso)))
            .currentRevision;
          const hanBlocks = [
            "春季杭州西湖徒步路线规划包含清晨苏堤漫步午后龙井问茶以及傍晚雷峰塔观景安排",
            "夏季青岛海滨骑行攻略涵盖八大关建筑摄影栈桥日落记录与海鲜市场采购时间表说明",
            "秋季京都岚山红叶观赏行程整理含渡月桥早起打卡竹林小径散步与怀石料理预约备忘",
            "冬季札幌雪祭旅行清单记录大通公园冰雕展览时间小樽运河夜景路线以及温泉旅馆信息",
            "周末居家手冲咖啡实验笔记对比埃塞俄比亚耶加雪菲与哥伦比亚瑰夏的水温研磨参数表",
            "日常木工工作室工具维护手册说明刨刀磨砺角度木蜡油涂装间隔以及干燥通风保存要求",
          ];
          for (let i = 0; i < hanBlocks.length; i += 1) {
            const summary170 = hanBlocks[i]!.repeat(5).slice(0, 170);
            const c = yield* Effect.promise(() =>
              perfStore.commitMemoryWrite({
                binding: perfBind,
                baseRevision: perfRev,
                content: `- Base\n- Han ${i}\n`,
                actor: "user",
                summary: summary170,
                nowIso,
              }),
            );
            perfRev = c.manifest.currentRevision;
          }
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              perfPaths.exclusionsFile,
              JSON.stringify({
                version: 1,
                bindingId: perfBind.id,
                exclusions: [
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${perfBind.id}`,
                    contentHash: sha256Hex("pavra-memory-content:unrelated legacy phrase"),
                    createdAt: nowIso,
                  },
                ],
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() => perfStore.recoverPendingOnly(perfBind));
          yield* Effect.promise(() => perfStore.recoverPendingOnly(perfBind));
          const perfMan = yield* Effect.promise(() => perfStore.readManifestRaw(perfBind.id));
          expect(perfMan?.versions.length).toBeGreaterThanOrEqual(6);
          expect(
            perfMan?.versions.every((v) => v.summary !== "Memory snapshot (redacted after forget)"),
          ).toBe(true);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Round 28 regressions: numbered CJK/NFKC/internal-punct summaries, expired Library retrieval & GET, claim Forget of notes/ uppercase UUID, clinical stent/reproductive/filter editorial rules, and nested compaction protection",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const nowIso = "2026-12-27T12:00:00.000Z";
          const pastIso = "2026-12-26T12:00:00.000Z";

          // 1. Numbered CJK (`1) 舍曲林`, `1) 湖边公寓门禁码`), NFKC (`体检Ａ区`), and internal
          //    punctuation (`Seattle, WA`, `O'Brien address`) summaries are all scrubbed.
          const sumDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r28-sum-" });
          const sumMgr = assistantHome(sumDir, "personal");
          const sumBind = {
            ...(yield* Effect.promise(() => sumMgr.initialize())),
            launched: true,
          };
          yield* Effect.promise(() => sumMgr.storeBinding(sumBind));
          const sumStore = memoryVersionStore(sumDir);
          const sumHome = sumMgr.directory(sumBind);
          const sumPaths = memoryStatePaths(sumDir, sumBind.id);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(sumHome, "MEMORY.md"), "- Base\n", { mode: 0o600 }),
          );
          let curRev = (yield* Effect.promise(() => sumStore.reconcileWithDisk(sumBind, nowIso)))
            .currentRevision;
          const summaries = [
            "已记录舍曲林用量",
            "今天提到湖边公寓门禁码需要保密",
            "提醒去体检Ａ区复查",
            "Moved to Seattle, WA—updated",
            "Saved [O'Brien address][1]—keep safe",
          ];
          const vids: string[] = [];
          for (let i = 0; i < summaries.length; i += 1) {
            const c = yield* Effect.promise(() =>
              sumStore.commitMemoryWrite({
                binding: sumBind,
                baseRevision: curRev,
                content: `- Base\n- V${i}\n`,
                actor: "user",
                summary: summaries[i]!,
                nowIso,
              }),
            );
            curRev = c.manifest.currentRevision;
            vids.push(c.versionId!);
          }
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              sumPaths.exclusionsFile,
              JSON.stringify({
                version: 1,
                bindingId: sumBind.id,
                exclusions: [
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${sumBind.id}`,
                    contentHash: sha256Hex("pavra-memory-content:1) 舍曲林"),
                    createdAt: nowIso,
                  },
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${sumBind.id}`,
                    contentHash: sha256Hex("pavra-memory-content:1) 湖边公寓门禁码"),
                    createdAt: nowIso,
                  },
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${sumBind.id}`,
                    contentHash: sha256Hex("pavra-memory-content:体检a区"),
                    createdAt: nowIso,
                  },
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${sumBind.id}`,
                    contentHash: sha256Hex("pavra-memory-content:seattle, wa"),
                    createdAt: nowIso,
                  },
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${sumBind.id}`,
                    contentHash: sha256Hex("pavra-memory-content:o'brien address"),
                    createdAt: nowIso,
                  },
                ],
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          for (const vid of vids) {
            const detail = yield* Effect.promise(() => sumStore.readVersion(sumBind.id, vid));
            expect(detail?.summary).toBe("Memory snapshot (redacted after forget)");
          }

          // 2. Expired Library claim rolled out of claims.json (retained only in claim-meta.json)
          //    is excluded from direct GET, lexical search, and embedding reindex payloads!
          const retDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r28-ret-" });
          const retMgr = assistantHome(retDir, "personal");
          const retBind = {
            ...(yield* Effect.promise(() => retMgr.initialize())),
            launched: true,
          };
          yield* Effect.promise(() => retMgr.storeBinding(retBind));
          const retStore = memoryVersionStore(retDir);
          const retHome = retMgr.directory(retBind);
          const rolledClaimId = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(retHome, "notes"), { recursive: true, mode: 0o700 }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(retHome, "notes", "packing.md"),
              `- Sleeping bag\n- Secret gate 9182 <!-- claim:${rolledClaimId} -->\n`,
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            retStore.writeClaims({
              version: 1,
              bindingId: retBind.id,
              claims: [
                ...Array.from({ length: 200 }, (_, i) => ({
                  claimId: NodeCrypto.randomUUID(),
                  kind: "fact" as const,
                  salience: "low" as const,
                  confidence: 0.9 as const,
                  speaker: "user" as const,
                  text: `Active filler ${i}`,
                  evidenceHandles: [{ sourceKind: "memory" as const, observedAt: nowIso }],
                  status: "active" as const,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                })),
                {
                  claimId: rolledClaimId,
                  kind: "fact" as const,
                  salience: "high" as const,
                  confidence: 0.9 as const,
                  speaker: "user" as const,
                  text: "Secret gate 9182",
                  evidenceHandles: [{ sourceKind: "memory" as const, observedAt: pastIso }],
                  status: "active" as const,
                  validUntil: pastIso,
                  createdAt: pastIso,
                  updatedAt: pastIso,
                },
              ],
            }),
          );
          const gotNote = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir: retDir,
              binding: retBind,
              threadId: retBind.threadId,
              ref: "home_note:packing.md",
              nowMs: Date.parse(nowIso),
            }),
          );
          expect(gotNote.found).toBe(true);
          expect(gotNote.content).toContain("Sleeping bag");
          expect(gotNote.content).not.toContain("Secret gate 9182");
          const lexRes = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir: retDir,
              binding: retBind,
              threadId: retBind.threadId,
              query: "Secret gate 9182",
              nowMs: Date.parse(nowIso),
            }),
          );
          expect(lexRes.results.some((h) => h.excerpt.includes("Secret gate 9182"))).toBe(false);
          yield* Effect.promise(() =>
            retStore.writeRetrievalConfig({
              version: 1,
              bindingId: retBind.id,
              embedding: {
                enabled: true,
                baseUrl: "http://127.0.0.1:8081/v1",
                model: "bge-m3",
              },
              rerank: { enabled: false, baseUrl: "", model: "" },
              degradedToLexical: false,
            }),
          );
          const embeddedPayloads: string[] = [];
          const mockEmbedFetch: RetrievalFetch = async (_url, init) => {
            const bodyStr = typeof init?.body === "string" ? init.body : "";
            embeddedPayloads.push(bodyStr);
            const parsed = JSON.parse(bodyStr || "{}") as { input?: string[] };
            const count = parsed.input?.length ?? 1;
            return new Response(
              JSON.stringify({
                data: Array.from({ length: count }, (_, idx) => ({
                  index: idx,
                  embedding: [0.1, 0.2, 0.3, 0.4],
                })),
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          };
          yield* Effect.promise(() =>
            reindexScopedMemory({
              stateDir: retDir,
              binding: retBind,
              threadId: retBind.threadId,
              nowMs: Date.parse(nowIso),
              fetchImpl: mockEmbedFetch,
            }),
          );
          expect(embeddedPayloads.join("\n")).toContain("Sleeping bag");
          expect(embeddedPayloads.join("\n")).not.toContain("Secret gate 9182");

          // 3. Forget by uppercase claim UUID removes claim-linked line in notes/packing.md on disk
          //    AND excludes bare uppercase UUID reference in custom-bare.md!
          const fgDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r28-fg-" });
          const fgMgr = assistantHome(fgDir, "personal");
          const fgBind = {
            ...(yield* Effect.promise(() => fgMgr.initialize())),
            launched: true,
          };
          yield* Effect.promise(() => fgMgr.storeBinding(fgBind));
          const fgStore = memoryVersionStore(fgDir);
          const fgHome = fgMgr.directory(fgBind);
          const upperUuid = "ABCDEF01-1234-4567-89AB-123456789ABC";
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(fgHome, "notes"), { recursive: true, mode: 0o700 }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(fgHome, "notes", "packing.md"),
              `- Tent\n- Lake apartment entry code 7421 claim:${upperUuid}\n`,
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(fgHome, "custom-bare.md"),
              `- Keep line\n- Secret entry claim:${upperUuid}\n`,
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            fgStore.writeClaims({
              version: 1,
              bindingId: fgBind.id,
              claims: [
                {
                  claimId: upperUuid,
                  kind: "fact",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Lake apartment code",
                  evidenceHandles: [{ sourceKind: "memory", observedAt: pastIso }],
                  status: "active",
                  validUntil: pastIso,
                  createdAt: pastIso,
                  updatedAt: pastIso,
                },
              ],
            }),
          );
          const fgPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir: fgDir,
              binding: fgBind,
              threadId: fgBind.threadId,
              claimId: upperUuid,
              nowIso,
            }),
          );
          expect(fgPlan.plan.targets.some((t) => t.label.includes("notes/packing.md"))).toBe(true);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir: fgDir,
              binding: fgBind,
              storedPlan: fgPlan,
              targetIds: fgPlan.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          const packingDiskAfter = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(fgHome, "notes", "packing.md"), "utf8"),
          );
          expect(packingDiskAfter).not.toContain("7421");
          expect(packingDiskAfter).toContain("Tent");
          const fgExcl = buildExclusionLookup(
            yield* Effect.promise(() => fgStore.readExclusions(fgBind.id)),
            fgBind.threadId,
          );
          const bareUpperRead = yield* Effect.promise(() =>
            readAssistantLibraryFile({
              stateDir: fgDir,
              binding: fgBind,
              path: "custom-bare.md",
              exclusions: fgExcl,
              nowMs: Date.parse(nowIso),
            }),
          );
          expect(bareUpperRead.content).not.toContain("Secret entry");
          expect(bareUpperRead.readOnly).toBe(true);

          // 4. Bracketed/labeled stents, stent intimal/embolism, reproductive disclosures,
          //    and benign 过滤器 / 支架内置 / 走上环路.
          const blockedR28 = [
            "王芳的支架[DES]",
            "王芳的支架是（DES）",
            "王芳的支架型号（药物洗脱）",
            "王芳的支架类型（药物洗脱）",
            "王芳的支架内膜增厚",
            "王芳的支架内发生了栓塞",
            "王芳昨天取环了",
            "王芳昨天在医院上了环",
            "Alice's IUD was removed",
            "Alice's embryo was implanted yesterday",
          ];
          for (const sample of blockedR28) {
            expect(sanitizeSavedExcerptForEditorial(sample)).toBeNull();
          }
          const eligibleR28 = [
            "空气净化器过滤器如何清洗",
            "调整 Android 通知过滤器",
            "手机支架内置无线充电",
            "厨房置物支架内侧怎么清洁",
            "早高峰走上环路容易堵车",
          ];
          for (const sample of eligibleR28) {
            expect(sanitizeSavedExcerptForEditorial(sample)).not.toBeNull();
          }

          // 5. Compaction at 16,384 cap with protected claims placed LAST protects nested
          //    memory/readme.txt, memory/travel/packing.md, and dreams/custom.txt!
          const nestDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r28-nest-" });
          const nestMgr = assistantHome(nestDir, "personal");
          const nestBind = {
            ...(yield* Effect.promise(() => nestMgr.initialize())),
            launched: true,
          };
          yield* Effect.promise(() => nestMgr.storeBinding(nestBind));
          const nestStore = memoryVersionStore(nestDir);
          const nestHome = nestMgr.directory(nestBind);
          const nestPaths = memoryStatePaths(nestDir, nestBind.id);
          yield* Effect.promise(() =>
            nestStore.writeClaims({ version: 1, bindingId: nestBind.id, claims: [] }),
          );
          const idMemTxt = NodeCrypto.randomUUID();
          const idMemNested = NodeCrypto.randomUUID();
          const idDreamsTxt = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(nestHome, "memory", "travel"), {
              recursive: true,
              mode: 0o700,
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(nestHome, "dreams"), { recursive: true, mode: 0o700 }),
          );
          const memTxtBody = `- Keep\n- Secret mem txt <!-- claim:${idMemTxt} -->\n`;
          const memNestedBody = `- Keep\n- Secret nested <!-- claim:${idMemNested} -->\n`;
          const dreamsTxtBody = `- Keep\n- Secret dream txt <!-- claim:${idDreamsTxt} -->\n`;
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(nestHome, "memory", "readme.txt"), memTxtBody, {
              mode: 0o600,
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(nestHome, "memory", "travel", "packing.md"),
              memNestedBody,
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(nestHome, "dreams", "custom.txt"), dreamsTxtBody, {
              mode: 0o600,
            }),
          );
          // Place all 3 referenced claims LAST among 16,384 metadata entries so unbacked eviction
          // would drop them if the recursive Library scan missed them!
          const meta16kLast = [
            ...Array.from({ length: 16_381 }, () => ({
              claimId: NodeCrypto.randomUUID(),
              validUntil: pastIso,
              expired: true,
            })),
            { claimId: idMemTxt, validUntil: pastIso, expired: true },
            { claimId: idMemNested, validUntil: pastIso, expired: true },
            { claimId: idDreamsTxt, validUntil: pastIso, expired: true },
          ];
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              nestPaths.claimMetaFile,
              JSON.stringify({ version: 1, bindingId: nestBind.id, entries: meta16kLast }) + "\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            nestStore.writeClaims({
              version: 1,
              bindingId: nestBind.id,
              claims: [
                {
                  claimId: NodeCrypto.randomUUID(),
                  kind: "fact",
                  salience: "medium",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Trigger compaction claim",
                  evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                  status: "active",
                  validUntil: "2027-01-01T00:00:00.000Z",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          const nestExcl = buildExclusionLookup(
            { version: 1, bindingId: nestBind.id, exclusions: [] },
            nestBind.threadId,
          );
          for (const [rel, secret] of [
            ["memory/readme.txt", "Secret mem txt"],
            ["memory/travel/packing.md", "Secret nested"],
            ["dreams/custom.txt", "Secret dream txt"],
          ] as const) {
            const readRes = yield* Effect.promise(() =>
              readAssistantLibraryFile({
                stateDir: nestDir,
                binding: nestBind,
                path: rel,
                exclusions: nestExcl,
                nowMs: Date.parse(nowIso),
              }),
            );
            expect(readRes.content).not.toContain(secret);
            expect(readRes.readOnly).toBe(true);
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Round 29 Backend + Round 30 UI server regressions: multi-claim note Forget isolation, uppercase slot-201 claim-meta Forget, turnContext/daily/live-revalidation expiry, long legacy CJK/English summaries, and editorial privacy/benign boundaries",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const nowIso = "2026-12-27T12:00:00.000Z";
          const nowMs = Date.parse(nowIso);
          const pastIso = "2020-01-01T00:00:00.000Z";
          const futureIso = "2028-01-01T00:00:00.000Z";
          const launchHome = async (dir: string) => {
            const mgr = assistantHome(dir, "personal");
            const b = { ...(await mgr.initialize()), launched: true };
            await mgr.storeBinding(b);
            return b;
          };

          // 1. Multi-claim note Forget isolation: forgetting A retains unrelated claim B.
          const dir1 = yield* fs.makeTempDirectoryScoped();
          const bind1 = yield* Effect.promise(() => launchHome(dir1));
          const store1 = memoryVersionStore(dir1);
          const home1 = assistantHome(dir1, "personal").directory(bind1);
          const claimAId = NodeCrypto.randomUUID();
          const claimBId = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            store1.writeClaims({
              version: 1,
              bindingId: bind1.id,
              claims: [
                {
                  claimId: claimAId,
                  kind: "preference",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Prefers oolong tea in mornings",
                  evidenceHandles: [{ sourceKind: "memory", noteId: "ev-a", observedAt: nowIso }],
                  status: "active",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
                {
                  claimId: claimBId,
                  kind: "preference",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Uses ergonomic split keyboard",
                  evidenceHandles: [{ sourceKind: "memory", noteId: "ev-b", observedAt: nowIso }],
                  status: "active",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(home1, "notes"), { recursive: true, mode: 0o700 }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(home1, "notes", "combined.md"),
              `- Keep unrelated bullet\n- Shared reference <!-- claim:${claimAId} | claim:${claimBId} -->\n`,
              { mode: 0o600 },
            ),
          );
          const planA = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir: dir1,
              binding: bind1,
              threadId: bind1.threadId,
              claimId: claimAId.toUpperCase(),
              nowIso,
            }),
          );
          expect(planA.targets.some((t) => t.sourceHandle === `claim:${claimAId}`)).toBe(true);
          expect(planA.targets.some((t) => t.sourceHandle === `claim:${claimBId}`)).toBe(false);
          expect(planA.targets.some((t) => t.locationKind === "home_note")).toBe(true);
          const receiptA = yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir: dir1,
              binding: bind1,
              storedPlan: planA,
              targetIds: planA.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          expect(receiptA.removedClaims).toBe(1);
          const claimsAfterA = yield* Effect.promise(() => store1.readClaims(bind1.id));
          expect(claimsAfterA.claims.map((c) => c.claimId)).toEqual([claimBId]);

          // 2. Uppercase rolled-off claim at position 201 forgotten via linked note scrubs MEMORY.md & metadata.
          const dir2 = yield* fs.makeTempDirectoryScoped();
          const bind2 = yield* Effect.promise(() => launchHome(dir2));
          const store2 = memoryVersionStore(dir2);
          const home2 = assistantHome(dir2, "personal").directory(bind2);
          const upperRolledId = NodeCrypto.randomUUID().toUpperCase();
          const initRev2 = (yield* Effect.promise(() => store2.readDiskMemory(bind2))).revision;
          yield* Effect.promise(() =>
            store2.commitMemoryWrite({
              binding: bind2,
              baseRevision: initRev2,
              content: "- Keep baseline\n- Distinct upper rolled secret line\n",
              actor: "user",
              summary: "seed upper rolled",
              nowIso,
            }),
          );
          const filler200: PavraMemoryClaim[] = Array.from({ length: 200 }, (_, i) => ({
            claimId: NodeCrypto.randomUUID(),
            kind: "fact",
            salience: "low",
            confidence: 0.5,
            speaker: "user",
            text: `Filler active claim ${i}`,
            evidenceHandles: [{ sourceKind: "memory", noteId: `f-${i}`, observedAt: nowIso }],
            status: "active",
            createdAt: nowIso,
            updatedAt: nowIso,
          }));
          yield* Effect.promise(() =>
            store2.writeClaims({
              version: 1,
              bindingId: bind2.id,
              claims: [
                ...filler200,
                {
                  claimId: upperRolledId,
                  kind: "fact",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Upper rolled secret text",
                  memoryLine: "- Distinct upper rolled secret line",
                  validUntil: futureIso,
                  evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                  status: "active",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(home2, "notes"), { recursive: true, mode: 0o700 }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(home2, "notes", "linked.md"),
              `- Safe line\n- Linked upper note entry <!-- claim:${upperRolledId} -->\n`,
              { mode: 0o600 },
            ),
          );
          const planUpper = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir: dir2,
              binding: bind2,
              threadId: bind2.threadId,
              query: "Linked upper note entry",
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir: dir2,
              binding: bind2,
              storedPlan: planUpper,
              targetIds: planUpper.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          yield* Effect.promise(() => store2.recoverPendingOnly(bind2));
          const diskAfterUpper = yield* Effect.promise(() => store2.readDiskMemory(bind2));
          expect(diskAfterUpper.content).not.toContain("Distinct upper rolled secret line");
          const metaAfterUpper = yield* Effect.promise(() => store2.readClaimMetaEntries(bind2.id));
          expect(
            metaAfterUpper.some((e) => e.claimId.toLowerCase() === upperRolledId.toLowerCase()),
          ).toBe(false);

          // 3. Expired rolled-off claim excluded from assistantTurnContext standing & relationship files,
          //    AND daily logs with uppercase comment or bare lowercase handle excluded from search, embeddings & GET.
          const dir3 = yield* fs.makeTempDirectoryScoped();
          const bind3 = yield* Effect.promise(() => launchHome(dir3));
          const store3 = memoryVersionStore(dir3);
          const home3 = assistantHome(dir3, "personal").directory(bind3);
          const expLowerId = NodeCrypto.randomUUID().toLowerCase();
          const expUpperRef = expLowerId.toUpperCase();
          yield* Effect.promise(() =>
            store3.writeClaims({
              version: 1,
              bindingId: bind3.id,
              claims: [
                ...filler200,
                {
                  claimId: expLowerId,
                  kind: "fact",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Temporary conference hotel badge",
                  validUntil: pastIso,
                  evidenceHandles: [{ sourceKind: "memory", observedAt: pastIso }],
                  status: "active",
                  createdAt: pastIso,
                  updatedAt: pastIso,
                },
              ],
            }),
          );
          yield* Effect.promise(() =>
            Promise.all([
              NodeFSP.mkdir(NodePath.join(home3, "notes", "people"), {
                recursive: true,
                mode: 0o700,
              }),
              NodeFSP.mkdir(NodePath.join(home3, "memory", "people"), {
                recursive: true,
                mode: 0o700,
              }),
            ]),
          );
          yield* Effect.promise(() =>
            Promise.all([
              NodeFSP.writeFile(
                NodePath.join(home3, "USER.md"),
                `- Keep user bio\n- Expired user fact <!-- claim:${expLowerId} -->\n`,
                { mode: 0o600 },
              ),
              NodeFSP.writeFile(
                NodePath.join(home3, "notes", "people.md"),
                `- Keep people heading\n- Expired people note <!-- claim:${expUpperRef} -->\n`,
                { mode: 0o600 },
              ),
              NodeFSP.writeFile(
                NodePath.join(home3, "notes", "people", "alice.md"),
                `- Keep Alice\n- Expired Alice detail claim:${expLowerId}\n`,
                { mode: 0o600 },
              ),
              NodeFSP.writeFile(
                NodePath.join(home3, "memory", "people", "INDEX.md"),
                `- Keep index\n- Expired index entry <!-- claim:${expLowerId} -->\n`,
                { mode: 0o600 },
              ),
              NodeFSP.writeFile(
                NodePath.join(home3, "memory", "2026-12-27.md"),
                [
                  "# 2026-12-27",
                  `- [09:00:00] (user/fact) Expired upper comment secret <!-- entry:e1 | claim:${expUpperRef} -->`,
                  `- [09:05:00] (user/fact) Expired bare handle secret claim:${expLowerId} <!-- entry:e2 -->`,
                  "- [09:10:00] (user/fact) Active daily keep line <!-- entry:e3 -->",
                ].join("\n") + "\n",
                { mode: 0o600 },
              ),
            ]),
          );
          yield* TestClock.setTime(nowMs);
          const turnCtx = yield* assistantTurnContext({
            stateDir: dir3,
            thread: {
              id: bind3.threadId,
              projectId: bind3.projectId,
              worktreePath: null,
            },
            cwd: home3,
          });
          expect(turnCtx).toContain("Keep user bio");
          expect(turnCtx).not.toContain("Expired user fact");
          expect(turnCtx).not.toContain("Expired people note");
          expect(turnCtx).not.toContain("Expired Alice detail");
          expect(turnCtx).not.toContain("Expired index entry");

          const dailyLex = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir: dir3,
              binding: bind3,
              threadId: bind3.threadId,
              query: "Expired",
              kinds: ["daily_note"],
              nowMs,
              nowIso,
            }),
          );
          expect(dailyLex.results).toHaveLength(0);
          const dailyGetUpper = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir: dir3,
              binding: bind3,
              threadId: bind3.threadId,
              ref: "daily_note:2026-12-27.md:e1",
              nowMs,
            }),
          );
          expect(dailyGetUpper.found).toBe(false);
          const capturedEmbedInputs: string[] = [];
          const mockEmbedFetch: RetrievalFetch = async (_url, init) => {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
            if (Array.isArray(parsed.input)) capturedEmbedInputs.push(...parsed.input);
            return new Response(
              JSON.stringify({
                data: (parsed.input ?? []).map((_, idx) => ({ index: idx, embedding: [1, 0, 0] })),
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          };
          yield* Effect.promise(() =>
            store3.writeRetrievalConfig({
              version: 1,
              bindingId: bind3.id,
              configRevision: 1,
              embedding: { enabled: true, baseUrl: "http://127.0.0.1:8081/v1", model: "bge-m3" },
              rerank: { enabled: false, baseUrl: "", model: "" },
              degradedToLexical: false,
            }),
          );
          yield* Effect.promise(() =>
            reindexScopedMemory({
              stateDir: dir3,
              binding: bind3,
              threadId: bind3.threadId,
              nowMs,
              nowIso,
              fetchImpl: mockEmbedFetch,
            }),
          );
          expect(capturedEmbedInputs.join("\n")).not.toContain("Expired upper comment secret");
          expect(capturedEmbedInputs.join("\n")).not.toContain("Expired bare handle secret");

          // 4. Live expiry during isBindingLive updates GET, bounded GET, lexical search, and aborts reindex.
          const liveClaimId = NodeCrypto.randomUUID();
          const makeLiveClaim = (validUntil: string): PavraMemoryClaim => ({
            claimId: liveClaimId,
            kind: "fact",
            salience: "high",
            confidence: 0.9,
            speaker: "user",
            text: "Midflight expiring locker code",
            validUntil,
            evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
            status: "active",
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(home3, "notes", "midflight.md"),
              `- Safe persistent note\n- Midflight secret token 9981 <!-- claim:${liveClaimId} -->\n`,
              { mode: 0o600 },
            ),
          );
          const expireDuringAuth = async () => {
            await store3.writeClaims({
              version: 1,
              bindingId: bind3.id,
              claims: [makeLiveClaim(pastIso)],
            });
            return true;
          };
          // Reset active claim before each probe
          const resetLiveClaim = () =>
            store3.writeClaims({
              version: 1,
              bindingId: bind3.id,
              claims: [makeLiveClaim(futureIso)],
            });

          yield* Effect.promise(resetLiveClaim);
          const liveGet = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir: dir3,
              binding: bind3,
              threadId: bind3.threadId,
              ref: "home_note:midflight.md",
              nowMs,
              isBindingLive: expireDuringAuth,
            }),
          );
          expect(liveGet.found).toBe(true);
          expect(liveGet.content).toContain("Safe persistent note");
          expect(liveGet.content).not.toContain("Midflight secret token 9981");

          yield* Effect.promise(resetLiveClaim);
          const liveBoundedGet = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir: dir3,
              binding: bind3,
              threadId: bind3.threadId,
              ref: "home_note:midflight.md",
              startLine: 1,
              endLine: 2,
              nowMs,
              isBindingLive: expireDuringAuth,
            }),
          );
          expect(liveBoundedGet.content).not.toContain("Midflight secret token 9981");

          yield* Effect.promise(resetLiveClaim);
          yield* Effect.promise(() =>
            store3.writeRetrievalConfig({
              version: 1,
              bindingId: bind3.id,
              configRevision: 2,
              embedding: { enabled: false, baseUrl: "", model: "" },
              rerank: { enabled: false, baseUrl: "", model: "" },
              degradedToLexical: false,
            }),
          );
          const liveLex = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir: dir3,
              binding: bind3,
              threadId: bind3.threadId,
              query: "Midflight secret token 9981",
              kinds: ["home_note"],
              nowMs,
              nowIso,
              isBindingLive: expireDuringAuth,
            }),
          );
          expect(liveLex.results).toHaveLength(0);

          yield* Effect.promise(resetLiveClaim);
          yield* Effect.promise(() =>
            store3.writeRetrievalConfig({
              version: 1,
              bindingId: bind3.id,
              configRevision: 3,
              embedding: { enabled: true, baseUrl: "http://127.0.0.1:8081/v1", model: "bge-m3" },
              rerank: { enabled: false, baseUrl: "", model: "" },
              degradedToLexical: false,
            }),
          );
          const midflightEmbedInputs: string[] = [];
          yield* Effect.promise(() =>
            reindexScopedMemory({
              stateDir: dir3,
              binding: bind3,
              threadId: bind3.threadId,
              nowMs,
              nowIso,
              isBindingLive: expireDuringAuth,
              fetchImpl: async (_url, init) => {
                const parsed = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
                if (Array.isArray(parsed.input)) midflightEmbedInputs.push(...parsed.input);
                return new Response(
                  JSON.stringify({
                    data: (parsed.input ?? []).map((_, idx) => ({
                      index: idx,
                      embedding: [1, 0, 0],
                    })),
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              },
            }),
          );
          expect(midflightEmbedInputs.join("\n")).not.toContain("Midflight secret token 9981");

          // 5. Legacy v2.16.0 summary exclusions: 0)/10)/200) in 49-57 char Han summaries + English ellipsis/slash.
          const dir4 = yield* fs.makeTempDirectoryScoped();
          const bind4 = yield* Effect.promise(() => launchHome(dir4));
          const store4 = memoryVersionStore(dir4);
          const paths4 = memoryStatePaths(dir4, bind4.id);
          let curRev4 = (yield* Effect.promise(() => store4.readDiskMemory(bind4))).revision;
          const summaryCases4 = [
            "今天下午复诊结束后医生特别嘱咐建议继续服用阿司匹林三天后再看看具体恢复情况并按时回访复查记录一下",
            "今天下午会议讨论项目进度并且顺便提到湖边公寓门禁码需要保密千万不要外传以免带来安全风险请牢记",
            "Moved to Seattle, WA… updated",
            "Saved O'Brien address/phone",
          ];
          const vids4: string[] = [];
          for (let i = 0; i < summaryCases4.length; i += 1) {
            const c = yield* Effect.promise(() =>
              store4.commitMemoryWrite({
                binding: bind4,
                baseRevision: curRev4,
                content: `- Safe note ${i + 1}\n`,
                actor: "user",
                summary: summaryCases4[i]!,
                nowIso,
              }),
            );
            curRev4 = c.manifest.currentRevision;
            vids4.push(c.versionId!);
          }
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              paths4.exclusionsFile,
              JSON.stringify({
                version: 1,
                bindingId: bind4.id,
                exclusions: [
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${bind4.id}`,
                    contentHash: sha256Hex("pavra-memory-content:10) 阿司匹林"),
                    createdAt: nowIso,
                  },
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${bind4.id}`,
                    contentHash: sha256Hex("pavra-memory-content:200) 湖边公寓门禁码"),
                    createdAt: nowIso,
                  },
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${bind4.id}`,
                    contentHash: fingerprintMemoryContent("Seattle, WA"),
                    createdAt: nowIso,
                  },
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${bind4.id}`,
                    contentHash: fingerprintMemoryContent("O'Brien address"),
                    createdAt: nowIso,
                  },
                ],
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() => store4.recoverPendingOnly(bind4));
          for (const vid of vids4) {
            const detail = yield* Effect.promise(() => store4.readVersion(bind4.id, vid));
            expect(detail?.summary).toBe("Memory snapshot (redacted after forget)");
          }

          // 6. Editorial medical disclosures blocked AND benign technical/travel phrases preserved.
          const mustBlockEditorial = [
            "王芳的静脉滤器需要取出",
            "王芳的静脉滤器昨天取出了",
            "王芳的下腔静脉过滤器已取出",
            "王芳的支架是“DES”",
            "王芳的支架类型（药物涂层）",
            "王芳的支架内血流不畅",
            "王芳的宫内环已取出",
            "Alice's embryo was successfully implanted yesterday",
            "Alice's embryo has been implanted",
          ];
          for (const sample of mustBlockEditorial) {
            expect(sanitizeSavedExcerptForEditorial(sample)).toBeNull();
            expect(buildFeedGuidanceBlock({ savedExcerpts: [sample] })).toBeNull();
          }
          const mustKeepEditorial = [
            "获取环境变量的方法",
            "读取环境配置文件",
            "提取环境音",
            "播放环绕声",
            "读取环境变量",
            "排查线上环境问题",
            "开放环境测试",
            "香港上环美食攻略",
            "空气净化器过滤器如何清洗",
            "调整 Android 通知过滤器",
          ];
          for (const sample of mustKeepEditorial) {
            expect(sanitizeSavedExcerptForEditorial(sample)).not.toBeNull();
            expect(buildFeedGuidanceBlock({ savedExcerpts: [sample] })).toContain(sample);
          }

          // 7. Large note with 800 claim-referenced lines & 16,384 metadata records filters accurately.
          const bigExpId = NodeCrypto.randomUUID();
          const bigActiveId = NodeCrypto.randomUUID();
          const bigPaths = memoryStatePaths(dir4, bind4.id);
          const bigHome = assistantHome(dir4, "personal").directory(bind4);
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(bigHome, "notes"), { recursive: true, mode: 0o700 }),
          );
          const bigMetaEntries = [
            ...Array.from({ length: 16_382 }, () => ({
              claimId: NodeCrypto.randomUUID(),
              validUntil: pastIso,
              expired: true,
            })),
            { claimId: bigExpId, validUntil: pastIso, expired: true },
            { claimId: bigActiveId, validUntil: futureIso },
          ];
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              bigPaths.claimMetaFile,
              JSON.stringify({ version: 1, bindingId: bind4.id, entries: bigMetaEntries }) + "\n",
              { mode: 0o600 },
            ),
          );
          const bigNoteLines = [
            ...Array.from(
              { length: 799 },
              (_, i) => `- Active ref row ${i} <!-- claim:${bigActiveId} -->`,
            ),
            `- Expired ref row 800 <!-- claim:${bigExpId} -->`,
          ];
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(bigHome, "notes", "large.md"),
              bigNoteLines.join("\n") + "\n",
              { mode: 0o600 },
            ),
          );
          const bigGet = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir: dir4,
              binding: bind4,
              threadId: bind4.threadId,
              ref: "home_note:large.md",
              startLine: 795,
              endLine: 800,
              nowMs,
            }),
          );
          expect(bigGet.found).toBe(true);
          expect(bigGet.content).toContain("Active ref row 798");
          expect(bigGet.content).not.toContain("Expired ref row 800");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Option A root-cause closure: scoped Forget precision, rolled-off hash Forget, live clock expiry, multi-claim daily, >6000-char cutoff, unlimited CJK legacy summary, editorial IUD/stent/embryo, and side searchInvalidationEpoch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const nowIso = "2026-12-27T12:00:00.000Z";
          const futureIso = "2026-12-28T12:00:00.000Z";

          const launchHome = async (dir: string) => {
            const h = assistantHome(dir, "personal");
            const b = await h.initialize();
            return h.storeBinding({ ...b, launched: true });
          };

          // 1a. Forget A with daily entry containing bare claim:A + B's evidence handle leaves B untouched.
          const dir1 = yield* fs.makeTempDirectoryScoped();
          const bind1 = yield* Effect.promise(() => launchHome(dir1));
          const store1 = memoryVersionStore(dir1);
          const home1 = assistantHome(dir1, "personal").directory(bind1);
          const claimAId = NodeCrypto.randomUUID();
          const claimBId = NodeCrypto.randomUUID();
          const handleB = `message:${bind1.threadId}:msg-b-only`;
          yield* Effect.promise(() =>
            store1.writeClaims({
              version: 1,
              bindingId: bind1.id,
              claims: [
                {
                  claimId: claimAId,
                  kind: "fact",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Alpha temporary note",
                  evidenceHandles: [
                    {
                      sourceKind: "message",
                      threadId: bind1.threadId,
                      messageId: "msg-a-only",
                      observedAt: nowIso,
                    },
                  ],
                  status: "active",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
                {
                  claimId: claimBId,
                  kind: "fact",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Beta unrelated keep claim",
                  evidenceHandles: [
                    {
                      sourceKind: "message",
                      threadId: bind1.threadId,
                      messageId: "msg-b-only",
                      observedAt: nowIso,
                    },
                  ],
                  status: "active",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(home1, "memory"), { recursive: true, mode: 0o700 }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(home1, "memory", "2026-12-27.md"),
              `# 2026-12-27\n- [10:00:00] (user/fact) Mentions claim:${claimAId} <!-- entry:e1 | ${handleB} -->\n`,
              { mode: 0o600 },
            ),
          );
          // 1b. Shared note containing A's text + rolled-off slot-201 B must NOT remove B's metadata or MEMORY.md line!
          const slot201BId = NodeCrypto.randomUUID();
          const paths1 = memoryStatePaths(dir1, bind1.id);
          const curMem1 = yield* Effect.promise(() => store1.readDiskMemory(bind1));
          yield* Effect.promise(() =>
            store1.commitMemoryWrite({
              binding: bind1,
              baseRevision: curMem1.revision,
              content: "- Beta slot 201 unrelated secret\n",
              actor: "user",
              summary: "seed slot 201",
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              paths1.claimMetaFile,
              JSON.stringify({
                version: 1,
                bindingId: bind1.id,
                entries: [
                  {
                    claimId: slot201BId,
                    validUntil: futureIso,
                    textHash: fingerprintMemoryContent("Beta slot 201 unrelated secret"),
                    bulletTextHash: fingerprintMemoryContent("- Beta slot 201 unrelated secret"),
                    memoryLine: "- Beta slot 201 unrelated secret",
                  },
                ],
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(home1, "notes"), { recursive: true, mode: 0o700 }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(home1, "notes", "shared.md"),
              `- Alpha temporary note <!-- claim:${slot201BId} -->\n`,
              { mode: 0o600 },
            ),
          );
          const planA = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir: dir1,
              binding: bind1,
              threadId: bind1.threadId,
              claimId: claimAId,
              nowIso,
            }),
          );
          expect(planA.targets.some((t) => t.claimId === claimBId)).toBe(false);
          expect(planA.targets.some((t) => t.excerpt.includes("Beta slot 201"))).toBe(false);
          const sweepA = yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir: dir1,
              binding: bind1,
              storedPlan: planA,
              targetIds: planA.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          expect(sweepA.removedClaims).toBe(1);
          const claimsAfterA = yield* Effect.promise(() => store1.readClaims(bind1.id));
          expect(claimsAfterA.claims.some((c) => c.claimId === claimBId)).toBe(true);
          const memAfterA = yield* Effect.promise(() => store1.readDiskMemory(bind1));
          expect(memAfterA.content).toContain("Beta slot 201 unrelated secret");
          const metaAfterA = yield* Effect.promise(() => store1.readClaimMetaEntries(bind1.id));
          expect(metaAfterA.some((m) => m.claimId === slot201BId)).toBe(true);

          // 2. Rolled-off hash-only (no memoryLine) & explicit-comment uppercase claim-meta Forget via lowercase claimId.
          const dir2 = yield* fs.makeTempDirectoryScoped();
          const bind2 = yield* Effect.promise(() => launchHome(dir2));
          const store2 = memoryVersionStore(dir2);
          const paths2 = memoryStatePaths(dir2, bind2.id);
          const hashOnlyUpperId = NodeCrypto.randomUUID().toUpperCase();
          const commentUpperId = NodeCrypto.randomUUID().toUpperCase();
          const curMem2 = yield* Effect.promise(() => store2.readDiskMemory(bind2));
          yield* Effect.promise(() =>
            store2.commitMemoryWrite({
              binding: bind2,
              baseRevision: curMem2.revision,
              content: [
                "- Rolled off hash-only secret line",
                `- Rolled off comment line <!-- claim:${commentUpperId} -->`,
                "- Keep unrelated line",
              ].join("\n"),
              actor: "user",
              summary: "seed rolled-off",
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              paths2.claimMetaFile,
              JSON.stringify({
                version: 1,
                bindingId: bind2.id,
                entries: [
                  {
                    claimId: hashOnlyUpperId,
                    validUntil: futureIso,
                    textHash: fingerprintMemoryContent("Rolled off hash-only secret line"),
                    bulletTextHash: fingerprintMemoryContent("- Rolled off hash-only secret line"),
                  },
                  {
                    claimId: commentUpperId,
                    validUntil: futureIso,
                  },
                ],
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          const planHashOnly = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir: dir2,
              binding: bind2,
              threadId: bind2.threadId,
              claimId: hashOnlyUpperId.toLowerCase(),
              nowIso,
            }),
          );
          expect(planHashOnly.targets.some((t) => t.locationKind === "memory_line")).toBe(true);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir: dir2,
              binding: bind2,
              storedPlan: planHashOnly,
              targetIds: planHashOnly.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          const planCommentOnly = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir: dir2,
              binding: bind2,
              threadId: bind2.threadId,
              claimId: commentUpperId.toLowerCase(),
              nowIso,
            }),
          );
          expect(planCommentOnly.targets.some((t) => t.locationKind === "memory_line")).toBe(true);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir: dir2,
              binding: bind2,
              storedPlan: planCommentOnly,
              targetIds: planCommentOnly.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          const memAfter2 = yield* Effect.promise(() => store2.readDiskMemory(bind2));
          expect(memAfter2.content).not.toContain("Rolled off hash-only secret line");
          expect(memAfter2.content).not.toContain("Rolled off comment line");
          expect(memAfter2.content).toContain("Keep unrelated line");

          // 3, 4 & 5. Live wall-clock expiry during isBindingLive (no disk rewrite), multi-claim
          // daily log (`claim:A | claim:B`), and >6,000-char line with trailing `<!-- claim: -->`.
          const dir3 = yield* fs.makeTempDirectoryScoped();
          const bind3 = yield* Effect.promise(() => launchHome(dir3));
          const store3 = memoryVersionStore(dir3);
          const home3 = assistantHome(dir3, "personal").directory(bind3);
          const stayActiveId = NodeCrypto.randomUUID();
          const tickExpiringId = NodeCrypto.randomUUID();
          const validUntilIso = "2026-12-27T12:00:05.000Z";
          let virtualClockMs = Date.parse("2026-12-27T12:00:04.000Z");
          const getVirtualClock = () => virtualClockMs;
          const advancePastExpiry = async () => {
            virtualClockMs = Date.parse("2026-12-27T12:00:06.000Z");
            return true;
          };
          yield* Effect.promise(() =>
            store3.writeClaims({
              version: 1,
              bindingId: bind3.id,
              claims: [
                {
                  claimId: stayActiveId,
                  kind: "fact",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Always active anchor claim",
                  validUntil: futureIso,
                  evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                  status: "active",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
                {
                  claimId: tickExpiringId,
                  kind: "fact",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Natural clock ticking secret",
                  validUntil: validUntilIso,
                  evidenceHandles: [{ sourceKind: "memory", observedAt: nowIso }],
                  status: "active",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(home3, "memory"), { recursive: true, mode: 0o700 }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(home3, "memory", "2026-12-27.md"),
              `# 2026-12-27\n- [11:00:00] (user/fact) Dual-claim daily secret <!-- entry:e3 | claim:${stayActiveId} | claim:${tickExpiringId} -->\n`,
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(home3, "notes"), { recursive: true, mode: 0o700 }),
          );
          const longPrefix = "alpha-long-padding ".repeat(360); // > 6,500 chars
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(home3, "notes", "longline.md"),
              `- ${longPrefix}trailing-secret <!-- claim:${tickExpiringId} -->\n`,
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(home3, "SOUL.md"),
              `- ${longPrefix}soul-trailing-secret <!-- claim:${tickExpiringId} -->\n`,
              { mode: 0o600 },
            ),
          );

          // Probe 1: GET claim naturally expiring during isBindingLive (disk untouched!)
          virtualClockMs = Date.parse("2026-12-27T12:00:04.000Z");
          const clockClaimGet = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir: dir3,
              binding: bind3,
              threadId: bind3.threadId,
              ref: `claim:${tickExpiringId}`,
              getNowMs: getVirtualClock,
              isBindingLive: advancePastExpiry,
            }),
          );
          expect(clockClaimGet.found).toBe(false);

          // Probe 2: Multi-claim daily log (`claim:A | claim:B`) suppressed on both search & get when B expires!
          virtualClockMs = Date.parse("2026-12-27T12:00:04.000Z");
          const dualDailySearch = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir: dir3,
              binding: bind3,
              threadId: bind3.threadId,
              query: "Dual-claim daily secret",
              kinds: ["daily_note"],
              getNowMs: getVirtualClock,
              nowIso,
              isBindingLive: advancePastExpiry,
            }),
          );
          expect(dualDailySearch.results).toHaveLength(0);
          virtualClockMs = Date.parse("2026-12-27T12:00:04.000Z");
          const dualDailyGet = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir: dir3,
              binding: bind3,
              threadId: bind3.threadId,
              ref: "daily_note:2026-12-27.md:e3",
              getNowMs: getVirtualClock,
              isBindingLive: advancePastExpiry,
            }),
          );
          expect(dualDailyGet.found).toBe(false);

          // Probe 3: >6,000-char line ending with `<!-- claim:tickExpiringId -->` in notes & SOUL.md
          virtualClockMs = Date.parse("2026-12-27T12:00:04.000Z");
          const longNoteSearch = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir: dir3,
              binding: bind3,
              threadId: bind3.threadId,
              query: "alpha-long-padding",
              kinds: ["home_note", "memory"],
              getNowMs: getVirtualClock,
              nowIso,
              isBindingLive: advancePastExpiry,
            }),
          );
          expect(longNoteSearch.results).toHaveLength(0);
          virtualClockMs = Date.parse("2026-12-27T12:00:04.000Z");
          const longSoulGet = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir: dir3,
              binding: bind3,
              threadId: bind3.threadId,
              ref: "standing:SOUL.md",
              getNowMs: getVirtualClock,
              isBindingLive: advancePastExpiry,
            }),
          );
          expect(longSoulGet.found).toBe(false);

          // 6. Unlimited CJK legacy numbered summaries (26-30 char fact in 81-97 char summary) + cross-instance cache.
          const dir4 = yield* fs.makeTempDirectoryScoped();
          const bind4 = yield* Effect.promise(() => launchHome(dir4));
          const store4 = memoryVersionStore(dir4);
          const paths4 = memoryStatePaths(dir4, bind4.id);
          const longMedicalFact30 = "患者王芳上周三在华山医院心内科复诊后调整阿托伐他汀剂量并记录";
          const longSummary97 = `本次系统同步整理个人健康与日常随访笔记摘要记录如下：${longMedicalFact30}，请妥善保存切勿外泄并且按计划在下周三上午复查血脂与肝功能指标确保后续跟进准确无误。`;
          expect(longMedicalFact30.length).toBeGreaterThanOrEqual(28);
          expect(longSummary97.length).toBeGreaterThanOrEqual(81);
          const curMem4 = yield* Effect.promise(() => store4.readDiskMemory(bind4));
          const committed4 = yield* Effect.promise(() =>
            store4.commitMemoryWrite({
              binding: bind4,
              baseRevision: curMem4.revision,
              content: "- Safe baseline\n",
              actor: "user",
              summary: longSummary97,
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              paths4.exclusionsFile,
              JSON.stringify({
                version: 1,
                bindingId: bind4.id,
                exclusions: [
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${bind4.id}`,
                    contentHash: sha256Hex(`pavra-memory-content:10) ${longMedicalFact30}`),
                    createdAt: nowIso,
                  },
                ],
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          // Re-instantiate a fresh store instance (simulating fresh assistantTurnContext per turn)
          const freshStore4 = memoryVersionStore(dir4);
          yield* Effect.promise(() => freshStore4.recoverPendingOnly(bind4));
          const detail4 = yield* Effect.promise(() =>
            freshStore4.readVersion(bind4.id, committed4.versionId!),
          );
          expect(detail4?.summary).toBe("Memory snapshot (redacted after forget)");

          // 7. Editorial Chinese IUD / Sheung Wan / stent / English embryo precision.
          const optionABlock = [
            "王芳今天上午上了环",
            "王芳今天下午上环了",
            "王芳今天上了环",
            "王芳明天上环",
            "王芳上午上环后持续出血",
            "王芳下午上环后一直出血",
            "王芳在社区卫生站上环后一直出血",
            "王芳刚上了环，坐地铁回家",
            "王芳今天上午上了环，下午去逛街",
            "王芳在香港上了环",
            "王芳的支架血流不畅",
            "Alice's embryo didn't implant",
            "Alice's embryo failed to implant",
          ];
          for (const sample of optionABlock) {
            expect(sanitizeSavedExcerptForEditorial(sample)).toBeNull();
            expect(buildFeedGuidanceBlock({ savedExcerpts: [sample] })).toBeNull();
          }
          const optionAKeep = [
            "香港的上环有什么好吃的",
            "上环地铁站附近酒店",
            "上环附近餐厅推荐",
            "上环一日游攻略",
            "坐地铁去上环",
            "香港的上环一日游",
            "去上环吃饭",
            "去上环喝茶",
            "手机支架采用可降解材料",
            "手机支架内部走线不畅",
            "可降解材料制成的手机支架",
          ];
          for (const sample of optionAKeep) {
            expect(sanitizeSavedExcerptForEditorial(sample)).not.toBeNull();
            expect(buildFeedGuidanceBlock({ savedExcerpts: [sample] })).toContain(sample);
          }

          // 8. Side-chat Forget advances sideExclusionEpochs while keeping main exclusionCount === 0.
          const sideTid = sideChatThreadId(NodeCrypto.randomUUID());
          const wsStore4 = assistantWorkspaceStore(dir4);
          const ws4 = yield* Effect.promise(() => wsStore4.read(bind4));
          yield* Effect.promise(() =>
            wsStore4.write(bind4, {
              ...ws4,
              revision: ws4.revision + 1,
              chats: [
                {
                  threadId: sideTid,
                  title: "Side chat",
                  spaceId: null,
                  archived: false,
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          const baseSideConv = yield* Effect.promise(() =>
            conversationFile(dir4, bind4, sideTid).read(),
          );
          yield* Effect.promise(() =>
            conversationFile(dir4, bind4, sideTid).write({
              ...baseSideConv,
              sequence: baseSideConv.sequence + 1,
              notes: [
                {
                  id: "a".repeat(64),
                  summary: "SideOnlySecretAlpha",
                  source: { kind: "message", threadId: sideTid, messageId: "m-side-1" },
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          const sidePlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir: dir4,
              binding: bind4,
              threadId: sideTid,
              query: "SideOnlySecretAlpha",
              nowIso,
            }),
          );
          expect(sidePlan.targets.length).toBe(1);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir: dir4,
              binding: bind4,
              storedPlan: sidePlan,
              targetIds: sidePlan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          const sideEpochsAfter = yield* Effect.promise(() =>
            readSideExclusionEpochsMap(dir4, bind4.id),
          );
          expect(sideEpochsAfter?.get(sideTid)).toBe(1);
          expect(yield* Effect.promise(() => readSideSearchInvalidationEpoch(dir4, bind4.id))).toBe(
            1,
          );
          const mainExclAfter = yield* Effect.promise(() => store4.readExclusions(bind4.id));
          expect(
            mainExclAfter.exclusions.filter((e) => e.scopeKey === `binding:${bind4.id}`),
          ).toHaveLength(1); // Only the 1 seeded legacy main exclusion; zero side leakage into main!

          // 9. Round 31/32 follow-ups: 1,024-entry sideEpochs rollover monotonic bump, single-char
          //    legacy CJK summary (`200) 癌`), oversized >16k SOUL.md expiry, private-note B handle
          //    isolation, and deselecting previewed rolled-off MEMORY.md line preserves MEMORY.md!
          const paths4Side = memoryStatePaths(dir4, bind4.id);
          const seed1024Epochs = Array.from({ length: 1024 }, (_, idx) => ({
            threadId: `side:legacy-${idx}`,
            epoch: 1,
          }));
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              paths4Side.sideExclusionsFile,
              JSON.stringify({
                version: 1,
                bindingId: bind4.id,
                sideEpochs: seed1024Epochs,
                exclusions: [],
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          expect(yield* Effect.promise(() => readSideSearchInvalidationEpoch(dir4, bind4.id))).toBe(
            1024,
          );
          yield* Effect.promise(() =>
            store4.bumpSideExclusionEpochUnlocked(
              bind4.id,
              sideChatThreadId(NodeCrypto.randomUUID()),
            ),
          );
          expect(yield* Effect.promise(() => readSideSearchInvalidationEpoch(dir4, bind4.id))).toBe(
            1025,
          );

          // Single-char legacy CJK (`200) 癌`)
          const curMem4b = yield* Effect.promise(() => store4.readDiskMemory(bind4));
          const committedCancer = yield* Effect.promise(() =>
            store4.commitMemoryWrite({
              binding: bind4,
              baseRevision: curMem4b.revision,
              content: "- Safe baseline 2\n",
              actor: "user",
              summary: "王芳得了癌需要后续随访",
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              paths4Side.exclusionsFile,
              JSON.stringify({
                version: 1,
                bindingId: bind4.id,
                exclusions: [
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `binding:${bind4.id}`,
                    contentHash: sha256Hex("pavra-memory-content:200) 癌"),
                    createdAt: nowIso,
                  },
                ],
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() => memoryVersionStore(dir4).recoverPendingOnly(bind4));
          const cancerDetail = yield* Effect.promise(() =>
            memoryVersionStore(dir4).readVersion(bind4.id, committedCancer.versionId!),
          );
          expect(cancerDetail?.summary).toBe("Memory snapshot (redacted after forget)");

          // Oversized 17,100-char SOUL.md line ending with expiring claim marker
          const bigSoulPrefix = "oversized-soul-pad ".repeat(900); // > 17,000 chars
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(home3, "SOUL.md"),
              `- ${bigSoulPrefix}end-marker <!-- claim:${tickExpiringId} -->\n`,
              { mode: 0o600 },
            ),
          );
          virtualClockMs = Date.parse("2026-12-27T12:00:04.000Z");
          const bigSoulGet = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir: dir3,
              binding: bind3,
              threadId: bind3.threadId,
              ref: "standing:SOUL.md",
              getNowMs: getVirtualClock,
              isBindingLive: advancePastExpiry,
            }),
          );
          expect(bigSoulGet.found).toBe(false);
          virtualClockMs = Date.parse("2026-12-27T12:00:04.000Z");
          const bigSoulSearch = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir: dir3,
              binding: bind3,
              threadId: bind3.threadId,
              query: "oversized-soul-pad",
              kinds: ["memory"],
              getNowMs: getVirtualClock,
              nowIso,
              isBindingLive: advancePastExpiry,
            }),
          );
          expect(bigSoulSearch.results).toHaveLength(0);

          // Deselecting previewed rolled-off MEMORY.md line preserves MEMORY.md!
          const dir5 = yield* fs.makeTempDirectoryScoped();
          const bind5 = yield* Effect.promise(() => launchHome(dir5));
          const store5 = memoryVersionStore(dir5);
          const home5 = assistantHome(dir5, "personal").directory(bind5);
          const paths5 = memoryStatePaths(dir5, bind5.id);
          const rolledOnlyValidId = NodeCrypto.randomUUID();
          const curMem5 = yield* Effect.promise(() => store5.readDiskMemory(bind5));
          yield* Effect.promise(() =>
            store5.commitMemoryWrite({
              binding: bind5,
              baseRevision: curMem5.revision,
              content: `- Edited beta <!-- claim:${rolledOnlyValidId} -->\n`,
              actor: "user",
              summary: "seed marker-only",
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              paths5.claimMetaFile,
              JSON.stringify({
                version: 1,
                bindingId: bind5.id,
                entries: [{ claimId: rolledOnlyValidId, validUntil: futureIso }],
              }) + "\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(home5, "notes"), { recursive: true, mode: 0o700 }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(home5, "notes", "needle.md"),
              `- Needle sun <!-- claim:${rolledOnlyValidId} -->\n`,
              { mode: 0o600 },
            ),
          );
          const needlePlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir: dir5,
              binding: bind5,
              threadId: bind5.threadId,
              query: "Needle sun",
              nowIso,
            }),
          );
          const memTarget = needlePlan.targets.find((t) => t.locationKind === "memory_line");
          const noteTarget = needlePlan.targets.find((t) => t.locationKind === "home_note");
          expect(memTarget).toBeDefined();
          expect(noteTarget).toBeDefined();
          // Deselect memory_line target: only forget noteTarget -> MEMORY.md stays intact!
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir: dir5,
              binding: bind5,
              storedPlan: needlePlan,
              targetIds: [noteTarget!.targetId],
              nowIso,
            }),
          );
          const memAfterDeselect = yield* Effect.promise(() => store5.readDiskMemory(bind5));
          expect(memAfterDeselect.content).toContain("Edited beta");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
