// oxlint-disable effecttsgo/node-builtin-import -- Slice 1 Muse strict alignment & P0 backend regression tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { assistantHome } from "./assistantHome.ts";
import { assistantWorkspaceStore, sideChatThreadId } from "./assistantWorkspace.ts";
import { eligibleExchanges, regenerateDigestBatch } from "./journalDigest.ts";
import { conversationFile, pageFile } from "./journalStore.ts";
import * as JournalWriter from "./JournalWriter.ts";
import {
  buildDreamingSnapshot,
  commitDreamingPlan,
  consolidateDreamCandidates,
  parseDreamCandidates,
} from "./memoryDreaming.ts";
import { memoryEmbeddingIndexStore } from "./memoryEmbeddingIndex.ts";
import { buildForgetPlan, executeForgetSweep } from "./memoryForget.ts";
import {
  explainScopedClaims,
  getScopedMemoryRef,
  normalizeRerankScores,
  searchScopedMemory,
  type RetrievalFetch,
} from "./memoryRetrieval.ts";
import {
  readAlignmentSynthesis,
  readDailyMemoryChunks,
  saveStandingIdentityFile,
} from "./memoryStandingFiles.ts";
import {
  buildExclusionLookup,
  confidenceForSalience,
  memoryStatePaths,
  memoryVersionStore,
} from "./memoryVersioning.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraMemoryService from "./PavraMemoryService.ts";
import { taskKey } from "./taskLedger.ts";
import { assistantTurnContext } from "./turnContext.ts";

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
                    embedding:
                      /核磁共振|医院|hospital|mri/iu.test(text) ? [0.99, 0.05] : [0.05, 0.99],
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
              content: "- SecretLineOne AlphaToken\n- KeepLineTwo BetaToken\n- KeepLineThree GammaToken",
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
                { threadId: side1Id, title: "Side 1", spaceId: null, archived: false, updatedAt: nowIso },
                { threadId: side2Id, title: "Side 2", spaceId: null, archived: false, updatedAt: nowIso },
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
                { threadId: sideId, title: "Side Search", spaceId: null, archived: false, updatedAt: nowIso },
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
                              visibility: "local",
                              sourceThreadId: sideId,
                              item: {
                                type: "user_message",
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
});
