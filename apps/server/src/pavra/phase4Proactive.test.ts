// oxlint-disable effecttsgo/node-builtin-import -- Verifies 0o600 sidecar persistence and 2.13.0 rollback safety on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import { buildSpaceSectionEditPrompt, pageSections } from "@t3tools/shared/pavra/spacePage";
import { applyWorkspaceFrame, workspaceFrame } from "@t3tools/shared/pavra/workspaceFrames";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { assistantHome } from "./assistantHome.ts";
import { buildChatSeenMap, chatSeenStore, computeSideChatUnread } from "./chatSeenStore.ts";
import { buildFeedGuidanceBlock, feedBriefFile } from "./feedBriefStore.ts";
import { digestBatch, regenerateDigestBatch, topicBatch } from "./journalDigest.ts";
import { conversationFile, sharedFile } from "./journalStore.ts";
import * as JournalWriter from "./JournalWriter.ts";
import { buildForgetPlan } from "./memoryForget.ts";
import { memoryVersionStore } from "./memoryVersioning.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraJournalService from "./PavraJournalService.ts";
import * as PavraMemoryService from "./PavraMemoryService.ts";
import { PavraTaskEngine } from "./PavraTaskEngine.ts";
import {
  batchDeliveryIdempotencyKey,
  formatBatchedHandoffMessage,
  resolveEffectiveHandoffMode,
  shouldFlushBatchBuffer,
  taskHandoffStore,
} from "./taskHandoffStore.ts";
import { taskKey } from "./taskLedger.ts";
import { assistantTurnContext } from "./turnContext.ts";

describe("Pavra Phase 4 Proactive & UX Polish", () => {
  it.effect(
    "persists feedBrief in a 0o600 sidecar, injects guidance only into feed synthesis (0 bytes in turnContext), and gates regenerateFeed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p4-feed-" });
        const home = assistantHome(stateDir, "personal");
        const binding = yield* Effect.promise(() => home.initialize());

        // 1. Feed Brief sidecar writes 0o600 file without touching chat-*.json schema.
        const briefFile = feedBriefFile(stateDir, binding, binding.threadId);
        const initial = yield* Effect.promise(() => briefFile.read());
        expect(initial.text).toBe("");
        yield* Effect.promise(() =>
          briefFile.write({
            ...initial,
            text: "Prioritize compiler & AI hardware news. Skip repetitive hype. Ignore sk-secret1234567890123456.",
            updatedAt: "2026-12-25T00:00:00.000Z",
          }),
        );
        const briefPath = NodePath.join(
          stateDir,
          "pavra",
          "journals",
          binding.id,
          "feed-brief-" + taskKey(binding.threadId) + ".json",
        );
        const stat = yield* Effect.promise(() => NodeFSP.stat(briefPath));
        expect(stat.mode & 0o777).toBe(0o600);

        const loaded = yield* Effect.promise(() => briefFile.read());
        expect(loaded.text).toContain("Prioritize compiler");

        // 2. Guidance block redacts credentials and projects taste feedback; 0 bytes added to turnContext!
        const guidance = buildFeedGuidanceBlock({
          feedBriefText: loaded.text,
          briefing: {
            focus: "RISC-V, Zig",
            read: [],
            feedback: [],
            signals: [
              {
                itemId: "a".repeat(64),
                kind: "irrelevant",
                sourceKind: "news",
                reason: "topic",
                terms: ["crypto"],
                updatedAt: "2026-12-25T00:00:00.000Z",
              },
              {
                itemId: "b".repeat(64),
                kind: "repetitive",
                sourceKind: "news",
                reason: "topic",
                terms: ["rumor"],
                updatedAt: "2026-12-25T00:00:00.000Z",
              },
            ],
          },
          savedExcerpts: ["Great note on llama-server local embeddings"],
        });
        expect(guidance).toContain("Prioritize compiler");
        expect(guidance).toContain("RISC-V, Zig");
        expect(guidance).toContain("crypto");
        expect(guidance).toContain("rumor");
        expect(guidance).toContain("llama-server");
        expect(guidance).not.toContain("sk-secret1234567890123456");

        const turnCtx = yield* assistantTurnContext({
          thread: { id: binding.threadId, projectId: binding.projectId, worktreePath: null },
          cwd: home.directory(binding),
          stateDir,
        });
        expect(turnCtx).not.toContain("Prioritize compiler");
        expect(turnCtx).not.toContain("RISC-V, Zig");

        // 3. digestBatch & topicBatch embed editorial guidance when supplied.
        const conv = yield* Effect.promise(() =>
          conversationFile(stateDir, binding, binding.threadId).read(),
        );
        const batch = digestBatch(
          conv,
          [
            {
              request: {
                threadId: binding.threadId,
                messageId: "m-req-1",
                text: "Let us compare local embedding server latency on Spark",
                updatedAt: "2026-12-25T00:01:00.000Z",
              },
              answer: {
                threadId: binding.threadId,
                messageId: "m-ans-1",
                text: "Spark local llama-server finishes embeddings in ~18ms.",
                updatedAt: "2026-12-25T00:01:10.000Z",
              },
            },
          ],
          Date.parse("2026-12-25T00:00:00.000Z"),
          guidance,
        );
        expect(batch?.prompt).toContain("User feed instructions: Prioritize compiler");

        const topicId = NodeCrypto.randomUUID();
        const checkedConv = {
          ...conv,
          topics: [
            {
              id: topicId,
              query: "AI hardware",
              enabled: true,
              lastCheckedAt: "2026-12-25T00:02:00.000Z",
              failed: false,
            },
          ],
          feed: [
            {
              id: "c".repeat(64),
              title: "New local inference accelerator ships",
              detail: "AI hardware",
              updatedAt: "2026-12-25T00:01:30.000Z",
              reason: "topic" as const,
              source: {
                kind: "news" as const,
                topicId,
                url: "https://example.com/news/1",
                publisher: "Tech Daily",
                publishedAt: "2026-12-25T00:01:30.000Z",
              },
            },
          ],
        };
        // Astra P2-15: Public topic news synthesis strictly isolates public headlines from private saved excerpts/briefs!
        const newsBatch = topicBatch(conv, checkedConv, topicId);
        expect(newsBatch?.prompt).toContain("New local inference accelerator ships");
        expect(newsBatch?.prompt).not.toContain("llama-server");
        expect(newsBatch?.prompt).not.toContain("Prioritize compiler");

        // 4. PavraJournalService setFeedBrief + regenerateFeed (and paused guard)
        const launchedBinding = { ...binding, launched: true };
        const workspace: PavraWorkspace = {
          version: 1,
          revision: 0,
          mainThreadId: binding.threadId,
          displayName: "Pavra",
          preferences: "",
          reactions: [],
          spaces: [],
          chats: [],
          goals: [],
          saved: [],
        };
        const promptsSeen: string[] = [];
        const testLayer = Layer.effect(
          PavraJournalService.PavraJournalService,
          PavraJournalService.make,
        ).pipe(
          Layer.provide(
            Layer.succeed(ServerConfig.ServerConfig, {
              stateDir,
            } as unknown as ServerConfig.ServerConfig["Service"]),
          ),
          Layer.provide(
            Layer.succeed(SecureRandom.SecureRandom, {
              uuidV4: () => Effect.sync(() => NodeCrypto.randomUUID()),
            } as unknown as SecureRandom.SecureRandom["Service"]),
          ),
          Layer.provide(
            Layer.succeed(PavraAssistant, {
              network: null,
              resolve: () => Effect.succeed(launchedBinding),
              resolvePersonalConversation: () =>
                Effect.succeed({
                  binding: launchedBinding,
                  projectId: launchedBinding.projectId,
                  archived: false,
                }),
              subscribeWorkspace: () => Stream.make(workspace),
            } as unknown as PavraAssistant["Service"]),
          ),
          Layer.provide(
            Layer.succeed(PavraTaskEngine, {
              subscribe: () => Stream.make([]),
            } as unknown as PavraTaskEngine["Service"]),
          ),
          Layer.provide(
            Layer.succeed(ThreadManagementService, {
              getShellSnapshot: () =>
                Effect.succeed({
                  threads: [
                    {
                      id: binding.threadId,
                      projectId: binding.projectId,
                      archivedAt: null,
                      deletedAt: null,
                      activeRunId: null,
                      latestRunId: "run-1",
                      latestRunCompletedAt: DateTime.makeUnsafe(
                        Date.parse("2026-12-25T00:05:00.000Z"),
                      ),
                      latestUserMessageAt: DateTime.makeUnsafe(
                        Date.parse("2026-12-25T00:04:50.000Z"),
                      ),
                      latestVisibleMessage: null,
                      itemCount: 2,
                    },
                  ],
                  archivedThreads: [],
                }),
              getThreadShell: () =>
                Effect.succeed({
                  id: binding.threadId,
                  projectId: binding.projectId,
                  archivedAt: null,
                  deletedAt: null,
                  activeRunId: null,
                  latestRunId: "run-1",
                  latestRunCompletedAt: DateTime.makeUnsafe(Date.parse("2026-12-25T00:05:00.000Z")),
                  latestUserMessageAt: DateTime.makeUnsafe(Date.parse("2026-12-25T00:04:50.000Z")),
                  latestVisibleMessage: null,
                  itemCount: 2,
                }),
              getTimelinePage: () =>
                Effect.succeed({
                  items: [
                    {
                      visibility: "local",
                      sourceThreadId: binding.threadId,
                      sourceItemId: "item-u",
                      item: {
                        type: "user_message",
                        threadId: binding.threadId,
                        messageId: "m-u1",
                        runId: "run-1",
                        text: "Track my weekly RISC-V compiler benchmarks please",
                        createdBy: "user",
                        status: "completed",
                        updatedAt: DateTime.makeUnsafe(Date.parse("2026-12-25T00:04:50.000Z")),
                      },
                    },
                    {
                      visibility: "local",
                      sourceThreadId: binding.threadId,
                      sourceItemId: "item-a",
                      item: {
                        type: "assistant_message",
                        threadId: binding.threadId,
                        messageId: "m-a1",
                        runId: "run-1",
                        text: "Noted. I will summarize weekly RISC-V compiler benchmark changes.",
                        streaming: false,
                        status: "completed",
                        updatedAt: DateTime.makeUnsafe(Date.parse("2026-12-25T00:05:00.000Z")),
                      },
                    },
                  ],
                  hasMore: false,
                }),
            } as unknown as ThreadManagementService["Service"]),
          ),
          Layer.provide(
            Layer.succeed(JournalWriter.JournalWriter, {
              write: (_projectId: ProjectId, prompt: string) =>
                Effect.sync(() => {
                  promptsSeen.push(prompt);
                  return [
                    {
                      index: 0,
                      note: "",
                      headline: "Weekly RISC-V benchmark tracking",
                      update: "Ready to track weekly compiler benchmarks.",
                      idea: "",
                      reason: "",
                    },
                  ];
                }),
            } as unknown as JournalWriter.JournalWriter["Service"]),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* PavraJournalService.PavraJournalService;
          const firstChunk = yield* Stream.runHead(service.subscribe(binding.threadId));
          expect(firstChunk._tag).toBe("Some");
          if (firstChunk._tag !== "Some") return;
          expect(firstChunk.value.feedBrief?.text).toContain("Prioritize compiler");

          yield* service.update({
            threadId: binding.threadId,
            revision: firstChunk.value.revision,
            change: {
              action: "setFeedBrief",
              text: "Focus on RISC-V compiler regressions and keep bullets under 2 lines.",
            },
          });

          const afterSave = yield* Stream.runHead(service.subscribe(binding.threadId));
          expect(afterSave._tag).toBe("Some");
          if (afterSave._tag !== "Some") return;
          expect(afterSave.value.feedBrief?.text).toContain("RISC-V compiler regressions");

          // Trigger non-blocking regenerateFeed -> scheduler tick executes it with guidance
          yield* service.update({
            threadId: binding.threadId,
            revision: afterSave.value.revision,
            change: { action: "regenerateFeed" },
          });
          yield* service.tick;

          expect(promptsSeen.length).toBeGreaterThanOrEqual(1);
          expect(promptsSeen.at(-1)).toContain("RISC-V compiler regressions");

          const afterGen = yield* Stream.runHead(service.subscribe(binding.threadId));
          expect(afterGen._tag).toBe("Some");
          if (afterGen._tag !== "Some") return;
          expect(afterGen.value.feedBrief?.generating).toBe(false);
          expect(afterGen.value.feedBrief?.lastResult).toBe("updated");
          expect(afterGen.value.feedBrief?.lastGeneratedAt).not.toBeNull();

          // When memory is paused, regenerateFeed records lastResult: "paused" with 0 LLM calls.
          const countBeforePause = promptsSeen.length;
          yield* Effect.promise(async () => {
            const mStore = memoryVersionStore(stateDir);
            const manifest = await mStore.reconcileWithDisk(binding, "2026-12-25T00:06:00.000Z");
            await mStore.writeManifest({ ...manifest, memoryPaused: true });
          });
          yield* service.update({
            threadId: binding.threadId,
            revision: afterGen.value.revision,
            change: { action: "regenerateFeed" },
          });
          yield* service.tick;
          expect(promptsSeen.length).toBe(countBeforePause);
          const afterPaused = yield* Stream.runHead(service.subscribe(binding.threadId));
          expect(afterPaused._tag).toBe("Some");
          if (afterPaused._tag !== "Some") return;
          expect(afterPaused.value.feedBrief?.lastResult).toBe("paused");

          // Astra P2-16: Unpausing within 60s of the previous finished attempt enforces cooldown cleanly.
          yield* Effect.promise(async () => {
            const mStore = memoryVersionStore(stateDir);
            const manifest = await mStore.reconcileWithDisk(binding, "2026-12-25T00:06:10.000Z");
            await mStore.writeManifest({ ...manifest, memoryPaused: false });
          });
          yield* service.update({
            threadId: binding.threadId,
            revision: afterPaused.value.revision,
            change: { action: "regenerateFeed" },
          });
          yield* service.tick;
          const afterCooldown = yield* Stream.runHead(service.subscribe(binding.threadId));
          expect(afterCooldown._tag).toBe("Some");
          if (afterCooldown._tag !== "Some") return;
          expect(afterCooldown.value.feedBrief?.lastResult).toBe("cooldown");
          expect(afterCooldown.value.feedBrief?.cooldownUntil).not.toBeNull();
          expect(promptsSeen.length).toBe(countBeforePause);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Astra P1-10/P1-11: serializes concurrent handoff mutations, preserves immutable inFlightBatches across crashes, and never evicts the 65th buffered completion",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-astra-handoff-" });
        const bindingId = NodeCrypto.randomUUID();
        const store = taskHandoffStore(stateDir);
        const assistantThread = ThreadId.make("pavra-assistant-owner");

        // P1-11: Concurrent setDefaultMode + setTaskMode + enqueueBatchCompletion preserve ALL mutations!
        const taskA = "1".repeat(64);
        const taskB = "2".repeat(64);
        yield* Effect.promise(() =>
          Promise.all([
            store.setDefaultMode(bindingId, "batch"),
            store.setTaskMode(bindingId, taskA, "silent", "2026-12-25T00:00:00.000Z"),
            store.enqueueBatchCompletion(bindingId, {
              taskId: taskB,
              assistant: assistantThread,
              machineId: "3".repeat(64),
              machineName: "Mac",
              title: "Concurrent task",
              status: "completed",
              resultKey: `res-${taskB}`,
              bufferedAt: "2026-12-25T00:00:01.000Z",
            }),
          ]),
        );
        const concurrentState = yield* Effect.promise(() => store.read(bindingId));
        expect(concurrentState.defaultHandoffMode).toBe("batch");
        expect(resolveEffectiveHandoffMode(concurrentState, taskA)).toBe("silent");
        expect(concurrentState.pendingBatch.some((e) => e.resultKey === `res-${taskB}`)).toBe(true);

        // P1-10: Sealing produces an immutable inFlightBatch whose deliveryReceiptKey stays stable even if new completions arrive!
        const sealed = yield* Effect.promise(() =>
          store.sealBatchForDelivery(bindingId, assistantThread, "2026-12-25T00:00:10.000Z"),
        );
        expect(sealed.batch).not.toBeNull();
        const originalReceiptKey = sealed.batch!.deliveryReceiptKey;
        const taskC = "4".repeat(64);
        yield* Effect.promise(() =>
          store.enqueueBatchCompletion(bindingId, {
            taskId: taskC,
            assistant: assistantThread,
            machineId: "3".repeat(64),
            machineName: "Mac",
            title: "Post-crash arrival",
            status: "completed",
            resultKey: `res-${taskC}`,
            bufferedAt: "2026-12-25T00:00:15.000Z",
          }),
        );
        const afterCrashReload = yield* Effect.promise(() => store.read(bindingId));
        expect(afterCrashReload.inFlightBatches?.[0]?.deliveryReceiptKey).toBe(originalReceiptKey);
        expect(afterCrashReload.pendingBatch.map((e) => e.resultKey)).toEqual([`res-${taskC}`]);

        // Completing the inFlightBatch clears only that batch while leaving taskC intact!
        yield* Effect.promise(() => store.completeInFlightBatch(bindingId, sealed.batch!.batchId));
        const afterComplete = yield* Effect.promise(() => store.read(bindingId));
        expect(afterComplete.inFlightBatches ?? []).toEqual([]);
        expect(afterComplete.pendingBatch.map((e) => e.resultKey)).toEqual([`res-${taskC}`]);

        // P1-10: Enqueueing 65 completions seals into inFlightBatches instead of silently evicting entry #1!
        for (let i = 0; i < 65; i += 1) {
          const id = i.toString(16).padStart(64, "a");
          yield* Effect.promise(() =>
            store.enqueueBatchCompletion(bindingId, {
              taskId: id,
              assistant: assistantThread,
              machineId: "3".repeat(64),
              machineName: "Mac",
              title: `Batch item ${i}`,
              status: "completed",
              resultKey: `bulk-${i}`,
              bufferedAt: "2026-12-25T00:01:00.000Z",
            }),
          );
        }
        const bulkState = yield* Effect.promise(() => store.read(bindingId));
        const allKeys = new Set([
          ...bulkState.pendingBatch.map((e) => e.resultKey),
          ...(bulkState.inFlightBatches ?? []).flatMap((b) => b.entryKeys),
        ]);
        expect(allKeys.has(`res-${taskC}`)).toBe(true);
        expect(allKeys.has("bulk-0")).toBe(true);
        expect(allKeys.has("bulk-64")).toBe(true);
        expect(allKeys.size).toBe(66);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "persists worker handoff policy and crash-safe batch buffer in 0o600 sidecar with deterministic flush & coalescing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p4-handoff-" });
        const bindingId = NodeCrypto.randomUUID();
        const store = taskHandoffStore(stateDir);

        const initial = yield* Effect.promise(() => store.read(bindingId));
        expect(initial.defaultHandoffMode).toBe("immediate");

        yield* Effect.promise(() => store.setDefaultMode(bindingId, "batch"));
        const taskA = "a".repeat(64);
        const taskB = "b".repeat(64);
        yield* Effect.promise(() =>
          store.setTaskMode(bindingId, taskA, "silent", "2026-12-25T00:00:00.000Z"),
        );

        const state = yield* Effect.promise(() => store.read(bindingId));
        expect(resolveEffectiveHandoffMode(state, taskA)).toBe("silent");
        expect(resolveEffectiveHandoffMode(state, taskB)).toBe("batch");

        const filePath = NodePath.join(stateDir, "pavra", "task-prefs", `${bindingId}.json`);
        const stat = yield* Effect.promise(() => NodeFSP.stat(filePath));
        expect(stat.mode & 0o777).toBe(0o600);

        // Enqueue 2 parallel completions into durable batch buffer
        const assistantThread = ThreadId.make("pavra-assistant-owner");
        const entry1 = {
          taskId: taskA,
          assistant: assistantThread,
          machineId: "1".repeat(64),
          machineName: "Mac",
          workerName: "web-build",
          title: "Build web bundle",
          status: "completed" as const,
          result: "Web build succeeded in 12s.",
          resultKey: `result-${taskA}`,
          bufferedAt: "2026-12-25T00:01:00.000Z",
        };
        const entry2 = {
          taskId: taskB,
          assistant: assistantThread,
          machineId: "2".repeat(64),
          machineName: "Spark",
          workerName: "linux-test",
          title: "Run Linux tests",
          status: "completed" as const,
          result: "All 42 tests passed.",
          resultKey: `result-${taskB}`,
          bufferedAt: "2026-12-25T00:01:03.000Z",
        };
        yield* Effect.promise(() => store.enqueueBatchCompletion(bindingId, entry1));
        yield* Effect.promise(() => store.enqueueBatchCompletion(bindingId, entry2));
        // Duplicate enqueue is idempotent
        yield* Effect.promise(() => store.enqueueBatchCompletion(bindingId, entry2));

        const reloaded = yield* Effect.promise(() => taskHandoffStore(stateDir).read(bindingId));
        expect(reloaded.pendingBatch.length).toBe(2);

        // While a 3rd worker is still active: do not flush at +4s after last completion
        expect(
          shouldFlushBatchBuffer({
            entries: reloaded.pendingBatch,
            hasOtherActiveTasksInChat: true,
            nowMs: Date.parse("2026-12-25T00:01:07.000Z"),
          }),
        ).toBe(false);
        // Flush after 8s debounce window
        expect(
          shouldFlushBatchBuffer({
            entries: reloaded.pendingBatch,
            hasOtherActiveTasksInChat: true,
            nowMs: Date.parse("2026-12-25T00:01:12.000Z"),
          }),
        ).toBe(true);
        // Flush immediately once all active tasks in chat finish
        expect(
          shouldFlushBatchBuffer({
            entries: reloaded.pendingBatch,
            hasOtherActiveTasksInChat: false,
            nowMs: Date.parse("2026-12-25T00:01:04.000Z"),
          }),
        ).toBe(true);

        // Deterministic idempotency key regardless of order
        expect(batchDeliveryIdempotencyKey([entry1, entry2])).toBe(
          batchDeliveryIdempotencyKey([entry2, entry1]),
        );

        const combined = formatBatchedHandoffMessage(reloaded.pendingBatch);
        expect(combined).toContain("2 tasks completed");
        expect(combined).toContain("web-build");
        expect(combined).toContain("linux-test");

        // Removing flushed keys clears durable buffer cleanly
        yield* Effect.promise(() =>
          store.removeBatchCompletions(bindingId, new Set([entry1.resultKey, entry2.resultKey])),
        );
        const afterFlush = yield* Effect.promise(() => store.read(bindingId));
        expect(afterFlush.pendingBatch.length).toBe(0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "tracks per-chat seen timestamps in 0o600 sidecar, computes unread side-chat state, and preserves workspace frames",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p4-seen-" });
        const bindingId = NodeCrypto.randomUUID();
        const sideId = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
        const store = chatSeenStore(stateDir);

        // Unread when assistant reply is newer than chat creation & not yet seen
        expect(
          computeSideChatUnread({
            archived: false,
            chatUpdatedAt: "2026-12-25T00:00:00.000Z",
            seenAt: undefined,
            latestActivityAt: "2026-12-25T00:05:00.000Z",
            latestMessageRole: "assistant",
          }).unread,
        ).toBe(true);

        // Never unread when user sent the latest message or chat is archived
        expect(
          computeSideChatUnread({
            archived: false,
            chatUpdatedAt: "2026-12-25T00:00:00.000Z",
            seenAt: undefined,
            latestActivityAt: "2026-12-25T00:05:00.000Z",
            latestMessageRole: "user",
          }).unread,
        ).toBe(false);
        expect(
          computeSideChatUnread({
            archived: true,
            chatUpdatedAt: "2026-12-25T00:00:00.000Z",
            seenAt: undefined,
            latestActivityAt: "2026-12-25T00:05:00.000Z",
            latestMessageRole: "assistant",
          }).unread,
        ).toBe(false);

        // Mark seen persists monotonically in 0o600 file and clears unread
        expect(
          yield* Effect.promise(() =>
            store.markSeen(bindingId, sideId, "2026-12-25T00:05:00.000Z"),
          ),
        ).toBe(true);
        // Older seen timestamp is ignored
        expect(
          yield* Effect.promise(() =>
            store.markSeen(bindingId, sideId, "2026-12-25T00:03:00.000Z"),
          ),
        ).toBe(false);

        const seenPath = NodePath.join(stateDir, "pavra", "chat-seen", `${bindingId}.json`);
        const stat = yield* Effect.promise(() => NodeFSP.stat(seenPath));
        expect(stat.mode & 0o777).toBe(0o600);

        const map = buildChatSeenMap(yield* Effect.promise(() => store.read(bindingId)));
        expect(
          computeSideChatUnread({
            archived: false,
            chatUpdatedAt: "2026-12-25T00:00:00.000Z",
            seenAt: map.get(sideId),
            latestActivityAt: "2026-12-25T00:05:00.000Z",
            latestMessageRole: "assistant",
          }).unread,
        ).toBe(false);

        // Workspace frame diffing preserves workerHandoffMode and unread chat flags
        const base: PavraWorkspace = {
          version: 1,
          revision: 1,
          mainThreadId: ThreadId.make("pavra-assistant-main"),
          workerHandoffMode: "immediate",
          displayName: "Pavra",
          preferences: "",
          reactions: [],
          spaces: [],
          chats: [
            {
              threadId: sideId,
              title: "Release check",
              spaceId: null,
              archived: false,
              updatedAt: "2026-12-25T00:00:00.000Z",
            },
          ],
          goals: [],
          saved: [],
        };
        const updated: PavraWorkspace = {
          ...base,
          revision: 2,
          workerHandoffMode: "batch",
          chats: [
            {
              ...base.chats[0]!,
              unread: true,
              unreadCount: 1,
              lastActivityAt: "2026-12-25T00:05:00.000Z",
            },
          ],
        };
        const frame = workspaceFrame(base, updated);
        const applied = applyWorkspaceFrame(base, frame);
        expect(applied?.workerHandoffMode).toBe("batch");
        expect(applied?.chats[0]?.unread).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("parses declarative Space Page sections cleanly for point-to-change editing", () => {
    const page = [
      "# Weekly Milestones",
      "- [x] Ship Phase 3 memory controls",
      "- [ ] Verify Android emulator build",
      "",
      "## Decisions",
      "- (x) Keep built-in lexical retrieval default",
      "- ( ) Enable llama-server reranker",
      "",
      "## Notes",
      "Coordinate release with Spark coordinator.",
    ].join("\n");

    const sections = pageSections(page);
    expect(sections.length).toBe(3);
    expect(sections[0]?.heading).toBe("Weekly Milestones");
    expect(sections[0]?.rows.length).toBe(3);
    expect(sections[1]?.heading).toBe("Decisions");
    expect(sections[2]?.heading).toBe("Notes");
    expect(sections[2]?.snippet).toContain("Spark coordinator");

    // Headless pages split cleanly by checklist / choice / text blocks
    const headless = [
      "- [ ] Pack passport",
      "- [x] Book hotel",
      "- (x) Window seat",
      "- ( ) Aisle seat",
      "Arrive 2 hours early.",
    ].join("\n");
    const blocks = pageSections(headless);
    expect(blocks.length).toBe(3);
    expect(blocks[0]?.heading).toBeNull();
    expect(blocks[0]?.rows.length).toBe(2);
    expect(blocks[1]?.rows.length).toBe(2);
    expect(blocks[2]?.snippet).toBe("Arrive 2 hours early.");

    const prompt = buildSpaceSectionEditPrompt({
      spaceTitle: "Launch",
      section: sections[0]!,
      promptTemplate: {
        withHeading: (spaceTitle, heading, snippet) =>
          `Edit (${spaceTitle} / ${heading}): ${snippet}`,
        withoutHeading: (spaceTitle, snippet) => `Edit (${spaceTitle}): ${snippet}`,
      },
    });
    expect(prompt).toContain("Launch / Weekly Milestones");
    expect(prompt).toContain("Ship Phase 3 memory controls");
  });

  it.effect(
    "Astra P2-15/P2-16/P2-17/P2-19: excludes briefsAfter pre-resume exchanges, records auto_briefs_off, preserves concurrent setFeedBrief edits, syncs Forget->Journal subscribers, and blocks symlinked notes dirs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-astra-p2-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(() => home.initialize());
          const launchedBinding = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launchedBinding));

          // P2-15: regenerateDigestBatch excludes exchanges from before briefsAfter!
          const conv0 = yield* Effect.promise(() =>
            conversationFile(stateDir, launchedBinding, launchedBinding.threadId).read(),
          );
          const convWithBoundary = {
            ...conv0,
            briefsAfter: "2026-12-25T01:00:00.000Z",
          };
          const preResumePair = {
            request: {
              threadId: launchedBinding.threadId,
              messageId: "m-old",
              text: "Old exchange before briefs were re-enabled",
              updatedAt: "2026-12-25T00:30:00.000Z",
            },
            answer: {
              threadId: launchedBinding.threadId,
              messageId: "a-old",
              text: "Old assistant response before briefs were re-enabled.",
              updatedAt: "2026-12-25T00:30:10.000Z",
            },
          };
          const postResumePair = {
            request: {
              threadId: launchedBinding.threadId,
              messageId: "m-new",
              text: "Fresh exchange after briefs resumed",
              updatedAt: "2026-12-25T01:15:00.000Z",
            },
            answer: {
              threadId: launchedBinding.threadId,
              messageId: "a-new",
              text: "Fresh assistant response after briefs resumed.",
              updatedAt: "2026-12-25T01:15:10.000Z",
            },
          };
          const regen = regenerateDigestBatch(
            convWithBoundary,
            [preResumePair, postResumePair],
            null,
          );
          expect(regen?.batch.map((p) => p.request.messageId)).toEqual(["m-new"]);
          expect(regenerateDigestBatch(convWithBoundary, [preResumePair], null)).toBeNull();

          // P2-17: Forget via PavraMemoryService routes journal & shared summary removals through
          // PavraJournalService under its lock and notifies journal subscribers!
          const noteId = "e".repeat(64);
          const sharedId = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            conversationFile(stateDir, launchedBinding, launchedBinding.threadId).write({
              ...conv0,
              sequence: 2,
              notes: [
                {
                  id: noteId,
                  summary: "Confidential Zephyr roadmap milestone",
                  source: {
                    kind: "message",
                    threadId: launchedBinding.threadId,
                    messageId: "m-zephyr",
                  },
                  updatedAt: "2026-12-25T00:10:00.000Z",
                },
              ],
            }),
          );
          const shared0 = yield* Effect.promise(() => sharedFile(stateDir, launchedBinding).read());
          yield* Effect.promise(() =>
            sharedFile(stateDir, launchedBinding).write({
              ...shared0,
              sequence: 1,
              shared: [
                {
                  id: sharedId,
                  summary: "Shared Zephyr release checklist",
                  updatedAt: "2026-12-25T00:10:00.000Z",
                },
              ],
            }),
          );

          const workspace: PavraWorkspace = {
            version: 1,
            revision: 0,
            mainThreadId: launchedBinding.threadId,
            displayName: "Pavra",
            preferences: "",
            reactions: [],
            spaces: [],
            chats: [],
            goals: [],
            saved: [],
          };
          const baseDeps = Layer.mergeAll(
            Layer.succeed(ServerConfig.ServerConfig, {
              stateDir,
            } as unknown as ServerConfig.ServerConfig["Service"]),
            Layer.succeed(SecureRandom.SecureRandom, {
              uuidV4: () => Effect.sync(() => NodeCrypto.randomUUID()),
            } as unknown as SecureRandom.SecureRandom["Service"]),
            Layer.succeed(PavraAssistant, {
              network: null,
              resolve: () => Effect.succeed(launchedBinding),
              resolvePersonalConversation: () =>
                Effect.succeed({
                  binding: launchedBinding,
                  projectId: launchedBinding.projectId,
                  archived: false,
                }),
              subscribeWorkspace: () => Stream.make(workspace),
            } as unknown as PavraAssistant["Service"]),
            Layer.succeed(PavraTaskEngine, {
              subscribe: () => Stream.make([]),
            } as unknown as PavraTaskEngine["Service"]),
            Layer.succeed(ThreadManagementService, {
              getShellSnapshot: () =>
                Effect.succeed({
                  threads: [
                    {
                      id: launchedBinding.threadId,
                      projectId: launchedBinding.projectId,
                      archivedAt: null,
                      deletedAt: null,
                      activeRunId: null,
                      latestRunId: null,
                      latestRunCompletedAt: null,
                      latestUserMessageAt: null,
                      latestVisibleMessage: null,
                      itemCount: 0,
                    },
                  ],
                  archivedThreads: [],
                }),
              getThreadShell: () => Effect.succeed(null),
              getTimelinePage: () => Effect.succeed({ items: [], hasMore: false }),
            } as unknown as ThreadManagementService["Service"]),
            Layer.succeed(JournalWriter.JournalWriter, {
              write: () => Effect.succeed([]),
            } as unknown as JournalWriter.JournalWriter["Service"]),
          );

          const combinedLayer = Layer.effect(
            PavraMemoryService.PavraMemoryService,
            PavraMemoryService.make,
          ).pipe(
            Layer.provideMerge(
              Layer.effect(PavraJournalService.PavraJournalService, PavraJournalService.make),
            ),
            Layer.provide(baseDeps),
          );

          yield* Effect.gen(function* () {
            const journal = yield* PavraJournalService.PavraJournalService;
            const memory = yield* PavraMemoryService.PavraMemoryService;

            const beforeJ = yield* Stream.runHead(journal.subscribe(launchedBinding.threadId));
            expect(beforeJ._tag).toBe("Some");
            if (beforeJ._tag === "Some") {
              expect(beforeJ.value.notes.length).toBe(1);
              expect(beforeJ.value.shared.length).toBe(1);
            }

            const planRes = yield* memory.command({
              action: "planForget",
              threadId: launchedBinding.threadId,
              query: "Zephyr",
            });
            expect(planRes.kind).toBe("forgetPlan");
            if (planRes.kind !== "forgetPlan") return;
            expect(planRes.plan.targets.length).toBe(2);

            const execRes = yield* memory.command({
              action: "executeForget",
              threadId: launchedBinding.threadId,
              planId: planRes.plan.planId,
              targetIds: planRes.plan.targets.map((t) => t.targetId),
            });
            expect(execRes.kind).toBe("forgetReceipt");
            if (execRes.kind === "forgetReceipt") {
              expect(execRes.receipt.removedPrivateNotes).toBe(1);
              expect(execRes.receipt.removedSharedSummaries).toBe(1);
            }

            const afterJ = yield* Stream.runHead(journal.subscribe(launchedBinding.threadId));
            expect(afterJ._tag).toBe("Some");
            if (afterJ._tag === "Some") {
              expect(afterJ.value.notes.length).toBe(0);
              expect(afterJ.value.shared.length).toBe(0);

              // P2-16: When autoBriefs is disabled, regenerateFeed records lastResult: "auto_briefs_off"!
              yield* journal.update({
                threadId: launchedBinding.threadId,
                revision: afterJ.value.revision,
                change: {
                  action: "preferences",
                  preferences: { ...afterJ.value.preferences, autoBriefs: false },
                },
              });
              const offSnap = yield* Stream.runHead(journal.subscribe(launchedBinding.threadId));
              expect(offSnap._tag).toBe("Some");
              if (offSnap._tag === "Some") {
                yield* journal.update({
                  threadId: launchedBinding.threadId,
                  revision: offSnap.value.revision,
                  change: { action: "regenerateFeed" },
                });
                yield* journal.tick;
                const afterOff = yield* Stream.runHead(journal.subscribe(launchedBinding.threadId));
                expect(afterOff._tag).toBe("Some");
                if (afterOff._tag === "Some") {
                  expect(afterOff.value.feedBrief?.lastResult).toBe("auto_briefs_off");
                }
              }
            }
          }).pipe(Effect.provide(combinedLayer));

          // P2-19: Symlinked notes directory is rejected cleanly before directory enumeration!
          const notesDir = NodePath.join(home.directory(launchedBinding), "notes");
          const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-outside-" });
          yield* Effect.promise(() => NodeFSP.rm(notesDir, { recursive: true, force: true }));
          yield* Effect.promise(() => NodeFSP.symlink(outsideDir, notesDir));
          const symErr = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding: launchedBinding,
              threadId: launchedBinding.threadId,
              query: "anything",
              nowIso: "2026-12-25T02:00:00.000Z",
            }).then(
              () => null,
              (cause) => String(cause),
            ),
          );
          expect(symErr).toContain("not a link");

          // Round 2 P1-1: pruneRetiredAssistants removes archived/deleted side chats from both
          // pendingBatch and inFlightBatches while preserving active chats intact.
          const handoffStore = taskHandoffStore(stateDir);
          const retiredChat = ThreadId.make("pavra-side-11111111-1111-4111-8111-111111111111");
          const activeChat = ThreadId.make("pavra-side-22222222-2222-4222-8222-222222222222");
          const testMachineId = "a".repeat(64);
          yield* Effect.promise(() =>
            handoffStore.enqueueBatchCompletion(launchedBinding.id, {
              resultKey: "ret-1",
              taskId: "1".repeat(64),
              assistant: retiredChat,
              machineId: testMachineId,
              machineName: "Mac",
              title: "Retired chat task 1",
              status: "completed",
              bufferedAt: "2026-12-25T03:00:00.000Z",
            }),
          );
          yield* Effect.promise(() =>
            handoffStore.sealBatchForDelivery(
              launchedBinding.id,
              retiredChat,
              "2026-12-25T03:00:05.000Z",
            ),
          );
          yield* Effect.promise(() =>
            handoffStore.enqueueBatchCompletion(launchedBinding.id, {
              resultKey: "ret-2",
              taskId: "2".repeat(64),
              assistant: retiredChat,
              machineId: testMachineId,
              machineName: "Mac",
              title: "Retired chat task 2",
              status: "completed",
              bufferedAt: "2026-12-25T03:00:10.000Z",
            }),
          );
          yield* Effect.promise(() =>
            handoffStore.enqueueBatchCompletion(launchedBinding.id, {
              resultKey: "act-1",
              taskId: "3".repeat(64),
              assistant: activeChat,
              machineId: testMachineId,
              machineName: "Mac",
              title: "Active chat task",
              status: "completed",
              bufferedAt: "2026-12-25T03:00:12.000Z",
            }),
          );
          const prunedState = yield* Effect.promise(() =>
            handoffStore.pruneRetiredAssistants(launchedBinding.id, new Set([retiredChat])),
          );
          expect(prunedState.inFlightBatches ?? []).toEqual([]);
          expect(prunedState.pendingBatch.map((e) => e.resultKey)).toEqual(["act-1"]);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
