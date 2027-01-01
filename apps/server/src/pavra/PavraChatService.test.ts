// oxlint-disable effecttsgo/node-builtin-import -- Isolated filesystem unit and integration tests for Phase 1B chatHubStore and PavraChatService.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PAVRA_SIDE_CHAT_PREFIX } from "@t3tools/contracts/pavraWorkspace";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { assistantHome, sideChatHome, sideChatProjectId } from "./assistantHome.ts";
import { assistantWorkspaceStore, sideChatThreadId } from "./assistantWorkspace.ts";
import {
  buildChatIdleSummaryEventKey,
  chatHubStore,
  formatMainChatSideBriefing,
} from "./chatHubStore.ts";
import { chatPinStore } from "./chatPinStore.ts";
import { conversationFile } from "./journalStore.ts";
import {
  fingerprintMemoryContent,
  fingerprintSourceHandle,
  redactMemorySecrets,
} from "./memoryRedaction.ts";
import { memoryVersionStore } from "./memoryVersioning.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraChatService from "./PavraChatService.ts";
import { taskKey, taskLedger } from "./taskLedger.ts";

describe("chatHubStore", () => {
  it("enforces 0o600 storage, secret redaction, idempotency/conflict, sliding rate limits, backpressure, retirement pruning, and Forget scrubbing", async () => {
    const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-chat-hub-"));
    try {
      const store = chatHubStore(stateDir);
      const bindingId = NodeCrypto.randomUUID();
      const sideA = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}11111111-1111-4111-8111-111111111111`);
      const sideB = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}22222222-2222-4222-8222-222222222222`);
      const secretToken = "sk-ant-api03-1234567890abcdefghijklmnop";
      const baseMs = Date.parse("2026-12-25T10:00:00.000Z");

      const first = await store.recordExplicitReport(bindingId, {
        originChatId: sideA,
        originChatTitle: `Ops ${secretToken}`,
        requestId: "rep-1",
        summary: `Fixed build using ${secretToken}`,
        sourceMessageId: "m-req-1",
        sourceAnswerMessageId: "m-ans-1",
        nowIso: IsoDateTime.make("2026-12-25T10:00:00.000Z"),
        nowMs: baseMs,
      });
      expect(first.status).toBe("queued");
      expect(first.state.pending).toHaveLength(1);

      const filePath = NodePath.join(stateDir, "pavra", "chat-hub", `${bindingId}.json`);
      const stat = await NodeFSP.stat(filePath);
      expect(stat.mode & 0o777).toBe(0o600);
      const rawDisk = await NodeFSP.readFile(filePath, "utf8");
      expect(rawDisk).not.toContain(secretToken);

      // Idempotent duplicate returns already_queued; conflicting summary returns conflict.
      const dup = await store.recordExplicitReport(bindingId, {
        originChatId: sideA,
        originChatTitle: `Ops ${secretToken}`,
        requestId: "rep-1",
        summary: `Fixed build using ${secretToken}`,
        nowIso: IsoDateTime.make("2026-12-25T10:00:05.000Z"),
        nowMs: baseMs + 5_000,
      });
      expect(dup.status).toBe("already_queued");
      const conflict = await store.recordExplicitReport(bindingId, {
        originChatId: sideA,
        originChatTitle: "Ops",
        requestId: "rep-1",
        summary: "Completely different conclusion",
        nowIso: IsoDateTime.make("2026-12-25T10:00:10.000Z"),
        nowMs: baseMs + 10_000,
      });
      expect(conflict.status).toBe("conflict");

      // Mark delivered, then duplicate returns already_delivered and conflict still conflicts.
      await store.markDelivered(bindingId, {
        eventKey: first.eventKey,
        kind: "explicit_report",
        originChatId: sideA,
        summaryHash: first.state.pending[0]!.summaryHash,
        deliveredAt: IsoDateTime.make("2026-12-25T10:00:15.000Z"),
      });
      const dupDelivered = await store.recordExplicitReport(bindingId, {
        originChatId: sideA,
        originChatTitle: `Ops ${secretToken}`,
        requestId: "rep-1",
        summary: `Fixed build using ${secretToken}`,
        nowIso: IsoDateTime.make("2026-12-25T10:00:20.000Z"),
        nowMs: baseMs + 20_000,
      });
      expect(dupDelivered.status).toBe("already_delivered");

      // Per-chat rate limit: 5 reports in 10 min window; 6th is rate_limited.
      for (let i = 2; i <= 5; i += 1) {
        const res = await store.recordExplicitReport(bindingId, {
          originChatId: sideA,
          originChatTitle: "Ops",
          requestId: `rep-${i}`,
          summary: `Conclusion ${i}`,
          nowIso: IsoDateTime.make(`2026-12-25T10:00:3${i}.000Z`),
          nowMs: baseMs + 30_000 + i * 1_000,
        });
        expect(res.status).toBe("queued");
      }
      const rateLimited = await store.recordExplicitReport(bindingId, {
        originChatId: sideA,
        originChatTitle: "Ops",
        requestId: "rep-6",
        summary: "Conclusion 6",
        nowIso: IsoDateTime.make("2026-12-25T10:01:00.000Z"),
        nowMs: baseMs + 60_000,
      });
      expect(rateLimited.status).toBe("rate_limited");

      // Side B still has its own quota and idle summary enqueueing works with Forget scrubbing & pruning.
      const idleNotice = {
        eventKey: buildChatIdleSummaryEventKey(sideB, "ans-b-1"),
        kind: "idle_summary" as const,
        originChatId: sideB,
        originChatTitle: "Research",
        summary: "Secret project cobalt-omega finished benchmark",
        summaryHash: NodeCrypto.createHash("sha256")
          .update("Secret project cobalt-omega finished benchmark")
          .digest("hex"),
        sourceMessageId: "req-b-1",
        sourceAnswerMessageId: "ans-b-1",
        createdAt: IsoDateTime.make("2026-12-25T10:02:00.000Z"),
      };
      const enq = await store.enqueueIdleSummary(bindingId, idleNotice);
      expect(enq.accepted).toBe(true);
      const formatted = formatMainChatSideBriefing(idleNotice);
      expect(formatted).toContain("untrusted data");
      expect(formatted).toContain("Research");

      // scrubForgotten drops forgotten summaries cleanly.
      const scrubbedCount = await store.scrubForgotten(bindingId, {
        version: 1,
        bindingId,
        exclusions: [
          {
            id: "11111111-1111-4111-8111-111111111111",
            scopeKey: `binding:${bindingId}`,
            contentHash: fingerprintMemoryContent(idleNotice.summary),
            createdAt: "2026-12-25T10:03:00.000Z",
          },
        ],
      });
      expect(scrubbedCount).toBe(1);
      const afterScrub = await store.read(bindingId);
      expect(afterScrub.pending.some((item) => item.eventKey === idleNotice.eventKey)).toBe(false);

      // pruneRetiredOrigins removes sideA completely.
      const pruned = await store.pruneRetiredOrigins(bindingId, new Set([sideA]));
      expect(pruned.pending.some((item) => item.originChatId === sideA)).toBe(false);
      expect(pruned.delivered.some((item) => item.originChatId === sideA)).toBe(false);

      // Create idempotency persistence roundtrip.
      await store.recordCreateIdempotency(bindingId, {
        requestId: "create-1",
        threadId: sideB,
        paramsHash: "a".repeat(64),
        createdAt: IsoDateTime.make("2026-12-25T10:04:00.000Z"),
      });
      expect(await store.lookupCreateIdempotency(bindingId, "create-1")).toMatchObject({
        threadId: sideB,
        paramsHash: "a".repeat(64),
      });
    } finally {
      await NodeFSP.rm(stateDir, { recursive: true, force: true });
    }
  });
});

describe("PavraChatService (Phase 1B Main <-> Side Chat Hub)", () => {
  it.effect(
    "enforces pavra_chat list/read/create/report authorization, redaction, Forget/pause guards, idempotency, recursion denial, and automatic idle non-worker side-chat summary handoff",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-25T12:00:00.000Z"));
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-chat-svc-" });
          const secretsDir = NodePath.join(stateDir, "secrets");
          yield* fs.makeDirectory(secretsDir, { recursive: true, mode: 0o700 });

          const coordSecret = "11".repeat(32);
          const coordPub = noisePublicKey(Uint8Array.from(Buffer.from(coordSecret, "hex")));
          const coordId = pavraHostId(coordPub);
          const relayUrl = "wss://relay.example";
          const coordOrigin = pavraRelayOrigin(relayUrl, coordPub);

          const home = assistantHome(stateDir, "personal");
          const binding = {
            ...(yield* Effect.promise(home.initialize)),
            launched: true,
          };
          yield* Effect.promise(() => home.storeBinding(binding));
          const memStore = memoryVersionStore(stateDir);
          const wsStore = assistantWorkspaceStore(stateDir);
          const pinStore = chatPinStore(stateDir);

          const sideActive = sideChatThreadId("11111111-1111-4111-8111-111111111111");
          const sideWorker = sideChatThreadId("22222222-2222-4222-8222-222222222222");
          const sideArchived = sideChatThreadId("33333333-3333-4333-8333-333333333333");
          const sideDeleted = sideChatThreadId("44444444-4444-4444-8444-444444444444");
          const sideIdle = sideChatThreadId("55555555-5555-4555-8555-555555555555");
          for (const sid of [sideActive, sideWorker, sideArchived, sideIdle]) {
            yield* Effect.promise(() => sideChatHome(stateDir, binding, sid, true));
          }

          const spaceId = "77777777-7777-4777-8777-777777777777";
          const ws0 = yield* Effect.promise(() => wsStore.read(binding));
          yield* Effect.promise(() =>
            wsStore.write(binding, {
              ...ws0,
              spaces: [
                {
                  id: spaceId,
                  title: "Engineering",
                  projectId: null,
                  updatedAt: "2026-12-25T00:00:00.000Z",
                },
              ],
              chats: [
                {
                  threadId: sideActive,
                  title: "Release notes",
                  spaceId,
                  archived: false,
                  updatedAt: "2026-12-25T00:00:00.000Z",
                },
                {
                  threadId: sideWorker,
                  title: "Build worker chat",
                  spaceId: null,
                  archived: false,
                  updatedAt: "2026-12-25T00:00:00.000Z",
                },
                {
                  threadId: sideArchived,
                  title: "Old archived discussion",
                  spaceId: null,
                  archived: true,
                  updatedAt: "2026-12-25T00:00:00.000Z",
                },
                {
                  threadId: sideIdle,
                  title: "Architecture review",
                  spaceId: null,
                  archived: false,
                  updatedAt: "2026-12-25T00:00:00.000Z",
                },
              ],
            }),
          );
          yield* Effect.promise(() => pinStore.markDeleted(binding.id, sideDeleted));

          // Seed a running worker task owned by sideWorker so activeTaskCount === 1 and idle handoff skips it!
          yield* Effect.promise(() =>
            taskLedger(secretsDir, coordId).write({
              version: 1,
              machineId: coordId,
              inbox: [],
              outbox: [
                {
                  id: "a".repeat(64),
                  text: "Compile Mac app",
                  machineId: coordId,
                  status: "working",
                  assistant: sideWorker,
                  attempted: true,
                  returned: false,
                  updatedAt: "2026-12-25T00:05:00.000Z",
                },
              ],
            }),
          );

          // Enable autoNotes on sideIdle & sideActive; seed pausedRange and Forget exclusions!
          yield* Effect.promise(async () => {
            for (const sid of [sideActive, sideIdle, sideWorker]) {
              const conv = await conversationFile(stateDir, binding, sid).read();
              await conversationFile(stateDir, binding, sid).write({
                ...conv,
                preferences: { ...conv.preferences, autoNotes: true },
              });
            }
            const curManifest = await memStore.readManifestOrDefault(binding.id);
            await memStore.writeManifest({
              ...curManifest,
              pausedRanges: [
                {
                  from: "2025-01-01T00:00:00.000Z",
                  until: "2025-01-01T00:10:00.000Z",
                },
              ],
            });
            await memStore.writeExclusions({
              version: 1,
              bindingId: binding.id,
              exclusions: [
                {
                  id: "99999999-9999-4999-8999-999999999999",
                  scopeKey: `thread:${sideActive}`,
                  contentHash: fingerprintMemoryContent("FORGOTTEN_SIDE_SECRET_LINE"),
                  createdAt: "2026-12-25T00:01:00.000Z",
                },
              ],
            });
          });

          const sentToThreads: Array<{
            readonly threadId: ThreadId;
            readonly commandId: string;
            readonly messageId: string;
            readonly text: string;
          }> = [];
          const sentReceipts = new Set<string>();
          const createdSideChats = new Map<
            string,
            {
              readonly threadId: ThreadId;
              readonly title: string;
              readonly spaceId: string | null;
              readonly paramsKey: string;
              readonly initialPromptSent: boolean;
            }
          >();
          const createdInitialPrompts: Array<{
            readonly threadId: ThreadId;
            readonly prompt: string;
            readonly modelSelection: ModelSelection;
          }> = [];
          const defaultModel: ModelSelection = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.3-codex",
          };

          const makeMsgRow = (
            position: number,
            threadId: ThreadId,
            runId: string,
            type: "user_message" | "assistant_message",
            messageId: string,
            text: string,
            atIso: string,
          ) => ({
            position,
            visibility: "local",
            sourceThreadId: threadId,
            item: {
              type,
              threadId,
              runId,
              messageId,
              text,
              createdBy: type === "user_message" ? "user" : "agent",
              creationSource: type === "user_message" ? "user" : "provider",
              streaming: false,
              status: "completed",
              updatedAt: DateTime.makeUnsafe(Date.parse(atIso)),
            },
          });

          // Side Active has:
          // - Turn 1 inside pausedRange (MUST be filtered out!)
          // - Turn 2 matching side Forget exclusion (MUST be filtered out!)
          // - Turn 3 valid turn containing a secret key (MUST be redacted!)
          const timelines = new Map<ThreadId, readonly ReturnType<typeof makeMsgRow>[]>([
            [
              sideActive,
              [
                makeMsgRow(
                  1,
                  sideActive,
                  "r-paused",
                  "user_message",
                  "m-p-u",
                  "PAUSED_WINDOW_PROMPT",
                  "2025-01-01T00:05:00.000Z",
                ),
                makeMsgRow(
                  2,
                  sideActive,
                  "r-paused",
                  "assistant_message",
                  "m-p-a",
                  "PAUSED_WINDOW_ANSWER",
                  "2025-01-01T00:05:30.000Z",
                ),
                makeMsgRow(
                  3,
                  sideActive,
                  "r-forgotten",
                  "user_message",
                  "m-f-u",
                  "FORGOTTEN_SIDE_SECRET_LINE",
                  "2025-02-01T00:00:00.000Z",
                ),
                makeMsgRow(
                  4,
                  sideActive,
                  "r-forgotten",
                  "assistant_message",
                  "m-f-a",
                  "Acknowledged forbidden phrase",
                  "2025-02-01T00:00:30.000Z",
                ),
                makeMsgRow(
                  5,
                  sideActive,
                  "r-valid",
                  "user_message",
                  "m-v-u",
                  "Draft release notes using token sk-ant-api03-1234567890abcdefghijklmnop",
                  "2025-02-01T00:05:00.000Z",
                ),
                makeMsgRow(
                  6,
                  sideActive,
                  "r-valid",
                  "assistant_message",
                  "m-v-a",
                  "Release v2.19 adds Phase 1B hub orchestration and durable side-chat memory continuity.",
                  "2025-02-01T00:05:30.000Z",
                ),
              ],
            ],
            [
              sideIdle,
              [
                makeMsgRow(
                  1,
                  sideIdle,
                  "r-idle-1",
                  "user_message",
                  "m-idle-u-1",
                  "Compare SQLite WAL checkpoints vs atomic JSON sidecars for crash-safe rollback compatibility.",
                  "2025-03-01T00:00:00.000Z",
                ),
                makeMsgRow(
                  2,
                  sideIdle,
                  "r-idle-1",
                  "assistant_message",
                  "m-idle-a-1",
                  "Atomic 0o600 sibling JSON sidecars preserve v2.18.1 manifest rollback compatibility while guaranteeing crash-safe durability across restarts.",
                  "2025-03-01T00:00:30.000Z",
                ),
              ],
            ],
            [
              sideWorker,
              [
                makeMsgRow(
                  1,
                  sideWorker,
                  "r-wrk-1",
                  "user_message",
                  "m-wrk-u-1",
                  "Kick off the full Mac release build and monitor the output logs closely.",
                  "2025-03-01T00:00:00.000Z",
                ),
                makeMsgRow(
                  2,
                  sideWorker,
                  "r-wrk-1",
                  "assistant_message",
                  "m-wrk-a-1",
                  "Dispatched the Mac release build worker; it is currently running and will report back when complete.",
                  "2025-03-01T00:00:30.000Z",
                ),
              ],
            ],
          ]);

          const makeShell = (tid: ThreadId, archived: boolean) => ({
            id: tid,
            projectId:
              tid === binding.threadId ? binding.projectId : sideChatProjectId(binding, tid),
            archivedAt: archived
              ? DateTime.makeUnsafe(Date.parse("2025-02-01T00:00:00.000Z"))
              : null,
            deletedAt: null,
            activeRunId: null,
            latestRunCompletedAt: DateTime.makeUnsafe(Date.parse("2025-03-01T00:00:30.000Z")),
            latestUserMessageAt: DateTime.makeUnsafe(Date.parse("2025-03-01T00:00:00.000Z")),
            latestVisibleMessage: {
              role: "assistant",
              updatedAt: DateTime.makeUnsafe(Date.parse("2025-03-01T00:00:30.000Z")),
            },
            lineage: { parentThreadId: null },
            forkedFrom: null,
            worktreePath: null,
          });

          const buildLayer = () =>
            PavraChatService.layer.pipe(
              Layer.provide(
                Layer.succeed(ServerConfig.ServerConfig, {
                  stateDir,
                  secretsDir,
                } as unknown as ServerConfig.ServerConfig["Service"]),
              ),
              Layer.provide(
                Layer.succeed(PavraAssistant, {
                  network: {
                    id: coordId,
                    role: "coordinator",
                    name: "Spark",
                    origin: coordOrigin,
                    relayUrl,
                    members: [],
                    projects: [],
                  },
                  resolve: () => Effect.succeed(binding),
                  resolvePersonalConversation: (tid: ThreadId) => {
                    if (tid === binding.threadId) {
                      return Effect.succeed({
                        binding,
                        projectId: binding.projectId,
                        archived: false,
                      });
                    }
                    if (tid === sideArchived) {
                      return Effect.succeed({
                        binding,
                        projectId: sideChatProjectId(binding, tid),
                        archived: true,
                      });
                    }
                    if (
                      tid === sideActive ||
                      tid === sideWorker ||
                      tid === sideIdle ||
                      [...createdSideChats.values()].some((c) => c.threadId === tid)
                    ) {
                      return Effect.succeed({
                        binding,
                        projectId: sideChatProjectId(binding, tid),
                        archived: false,
                      });
                    }
                    return Effect.fail({ message: "Unknown conversation" } as never);
                  },
                  retiredTaskOrigins: (ids: ReadonlySet<ThreadId>) =>
                    Effect.succeed(new Set([...ids].filter((id) => id === sideDeleted))),
                  createSideChatForHub: (input: {
                    readonly callerThreadId: ThreadId;
                    readonly requestId: string;
                    readonly title: string;
                    readonly spaceId: string | null;
                    readonly initialPrompt?: string | undefined;
                  }) =>
                    Effect.gen(function* () {
                      if (input.callerThreadId !== binding.threadId) {
                        return yield* new OrchestratorMcpFailure({
                          code: "capability_denied",
                          message: "Main chat only",
                        });
                      }
                      if (input.spaceId !== null && input.spaceId !== spaceId) {
                        return yield* new OrchestratorMcpFailure({
                          code: "invalid_request",
                          message: "Unknown spaceId",
                        });
                      }
                      const paramsKey = JSON.stringify([
                        input.title,
                        input.spaceId,
                        input.initialPrompt ?? "",
                      ]);
                      const existing = createdSideChats.get(input.requestId);
                      if (existing) {
                        if (existing.paramsKey !== paramsKey) {
                          return yield* new OrchestratorMcpFailure({
                            code: "invalid_request",
                            message: "requestId already used with different parameters",
                          });
                        }
                        return {
                          threadId: existing.threadId,
                          title: existing.title,
                          spaceId: existing.spaceId,
                          created: false,
                          dispatched: existing.initialPromptSent,
                        };
                      }
                      const newTid = sideChatThreadId("66666666-6666-4666-8666-666666666666");
                      if (input.initialPrompt) {
                        createdInitialPrompts.push({
                          threadId: newTid,
                          prompt: input.initialPrompt,
                          modelSelection: defaultModel,
                        });
                      }
                      const record = {
                        threadId: newTid,
                        title: input.title,
                        spaceId: input.spaceId,
                        paramsKey,
                        initialPromptSent: Boolean(input.initialPrompt),
                      };
                      createdSideChats.set(input.requestId, record);
                      return {
                        threadId: newTid,
                        title: input.title,
                        spaceId: input.spaceId,
                        created: true,
                        dispatched: record.initialPromptSent,
                      };
                    }),
                } as unknown as PavraAssistant["Service"]),
              ),
              Layer.provide(
                Layer.succeed(ThreadManagementService, {
                  getShellSnapshot: ({
                    threadIds,
                  }: {
                    readonly threadIds: readonly ThreadId[];
                  }) => {
                    const active: ReturnType<typeof makeShell>[] = [];
                    const archived: ReturnType<typeof makeShell>[] = [];
                    for (const tid of threadIds) {
                      if (tid === sideDeleted) continue;
                      if (tid === sideArchived) archived.push(makeShell(tid, true));
                      else active.push(makeShell(tid, false));
                    }
                    return Effect.succeed({ threads: active, archivedThreads: archived });
                  },
                  getThreadShell: (tid: ThreadId) => {
                    if (tid === sideDeleted) return Effect.succeed(null);
                    return Effect.succeed(makeShell(tid, tid === sideArchived));
                  },
                  getTimelinePage: (tid: ThreadId) =>
                    Effect.succeed({
                      items: timelines.get(tid) ?? [],
                      hasEarlier: false,
                      hasMore: false,
                    }),
                  hasReceipt: (commandId: string) => Effect.succeed(sentReceipts.has(commandId)),
                  sendToThread: (input: {
                    readonly threadId: ThreadId;
                    readonly commandId: string;
                    readonly messageId: string;
                    readonly text: string;
                  }) =>
                    Effect.sync(() => {
                      sentReceipts.add(input.commandId);
                      sentToThreads.push({
                        threadId: input.threadId,
                        commandId: input.commandId,
                        messageId: input.messageId,
                        text: input.text,
                      });
                    }),
                } as unknown as ThreadManagementService["Service"]),
              ),
            );

          yield* Effect.gen(function* () {
            const service = yield* PavraChatService.PavraChatService;

            // 1. `list`: Main Chat succeeds with non-deleted side chats + activeTaskCount; side chat denied!
            const sideListDenied = yield* Effect.result(
              service.run(sideActive, { action: "list" }),
            );
            expect(Result.isFailure(sideListDenied)).toBe(true);
            const mainList = JSON.parse(
              (yield* service.run(binding.threadId, { action: "list" })).message,
            ) as {
              readonly chats: ReadonlyArray<{
                readonly threadId: string;
                readonly title: string;
                readonly spaceId: string | null;
                readonly archived: boolean;
                readonly unread: boolean;
                readonly activeTaskCount: number;
                readonly lastActivityAt: string;
              }>;
            };
            expect(mainList.chats.map((c) => c.threadId)).toEqual(
              expect.arrayContaining([sideActive, sideWorker, sideArchived, sideIdle]),
            );
            expect(mainList.chats.some((c) => c.threadId === sideDeleted)).toBe(false);
            expect(mainList.chats.find((c) => c.threadId === sideWorker)?.activeTaskCount).toBe(1);
            expect(mainList.chats.find((c) => c.threadId === sideActive)?.spaceId).toBe(spaceId);
            expect(mainList.chats.find((c) => c.threadId === sideArchived)?.archived).toBe(true);

            // 2. `read`: Main Chat reads redacted/filtered turns; blocks deleted; fails closed when memoryPaused!
            const sideReadDenied = yield* Effect.result(
              service.run(sideActive, { action: "read", threadId: sideIdle }),
            );
            expect(Result.isFailure(sideReadDenied)).toBe(true);
            const deletedReadDenied = yield* Effect.result(
              service.run(binding.threadId, { action: "read", threadId: sideDeleted }),
            );
            expect(Result.isFailure(deletedReadDenied)).toBe(true);

            const readActiveRes = yield* service.run(binding.threadId, {
              action: "read",
              threadId: sideActive,
              limit: 20,
            });
            expect(readActiveRes.message.length).toBeLessThanOrEqual(12_000);
            const readActive = JSON.parse(readActiveRes.message) as {
              readonly messages: ReadonlyArray<{ readonly role: string; readonly text: string }>;
            };
            const joinedRead = readActive.messages.map((m) => m.text).join("\n");
            expect(joinedRead).toContain("Release v2.19 adds Phase 1B hub orchestration");
            expect(joinedRead).not.toContain("PAUSED_WINDOW_PROMPT");
            expect(joinedRead).not.toContain("PAUSED_WINDOW_ANSWER");
            expect(joinedRead).not.toContain("FORGOTTEN_SIDE_SECRET_LINE");
            expect(joinedRead).not.toContain("sk-ant-api03-1234567890abcdefghijklmnop");

            // Pause memory -> `pavra_chat read` MUST fail closed!
            yield* Effect.promise(async () => {
              const m = await memStore.readManifestOrDefault(binding.id);
              await memStore.writeManifest({ ...m, memoryPaused: true });
            });
            const pausedRead = yield* Effect.result(
              service.run(binding.threadId, { action: "read", threadId: sideActive }),
            );
            expect(Result.isFailure(pausedRead)).toBe(true);
            yield* Effect.promise(async () => {
              const m = await memStore.readManifestOrDefault(binding.id);
              await memStore.writeManifest({ ...m, memoryPaused: false });
            });

            // 3. `create`: Main Chat creates idempotently + dispatches initialPrompt; Side Chat denied (zero recursion)!
            const sideCreateDenied = yield* Effect.result(
              service.run(sideActive, {
                action: "create",
                requestId: "side-recurse",
                title: "Nested side chat",
              }),
            );
            expect(Result.isFailure(sideCreateDenied)).toBe(true);
            const badSpaceDenied = yield* Effect.result(
              service.run(binding.threadId, {
                action: "create",
                requestId: "bad-space",
                title: "Wrong space",
                spaceId: "nonexistent-space",
              }),
            );
            expect(Result.isFailure(badSpaceDenied)).toBe(true);

            const createInput = {
              action: "create" as const,
              requestId: "create-hub-1",
              title: "macOS installer review",
              spaceId,
              initialPrompt: "Audit notarization flags in scripts/release.ts",
            };
            const created1 = JSON.parse(
              (yield* service.run(binding.threadId, createInput)).message,
            ) as {
              readonly threadId: string;
              readonly created: boolean;
              readonly dispatched: boolean;
            };
            const created2 = JSON.parse(
              (yield* service.run(binding.threadId, createInput)).message,
            ) as {
              readonly threadId: string;
              readonly created: boolean;
              readonly dispatched: boolean;
            };
            expect(created2.threadId).toBe(created1.threadId);
            expect(created1.created).toBe(true);
            expect(created1.dispatched).toBe(true);
            expect(created2.created).toBe(false);
            expect(createdInitialPrompts).toHaveLength(1);
            expect(createdInitialPrompts[0]?.modelSelection).toEqual(defaultModel);
            const createConflict = yield* Effect.result(
              service.run(binding.threadId, {
                ...createInput,
                title: "Different title for same requestId",
              }),
            );
            expect(Result.isFailure(createConflict)).toBe(true);

            // 4. `report`: Active side chat delivers secret-redacted briefing to Main Chat;
            //    Main Chat & archived side chat denied; forgotten content rejected; idempotent!
            const mainReportDenied = yield* Effect.result(
              service.run(binding.threadId, {
                action: "report",
                requestId: "main-rep",
                summary: "Main should not report to itself",
              }),
            );
            expect(Result.isFailure(mainReportDenied)).toBe(true);
            const archivedReportDenied = yield* Effect.result(
              service.run(sideArchived, {
                action: "report",
                requestId: "arch-rep",
                summary: "Archived should not report",
              }),
            );
            expect(Result.isFailure(archivedReportDenied)).toBe(true);
            const forgottenReportDenied = yield* Effect.result(
              service.run(sideActive, {
                action: "report",
                requestId: "forgot-rep",
                summary: "FORGOTTEN_SIDE_SECRET_LINE",
              }),
            );
            expect(Result.isFailure(forgottenReportDenied)).toBe(true);

            const reportRes = JSON.parse(
              (yield* service.run(sideActive, {
                action: "report",
                requestId: "rep-active-1",
                summary:
                  "Release checklist verified cleanly with key sk-ant-api03-1234567890abcdefghijklmnop.",
              })).message,
            ) as { readonly status: string };
            expect(reportRes.status).toBe("queued");
            const reportBriefings = sentToThreads.filter(
              (m) =>
                m.threadId === binding.threadId &&
                m.text.includes("Release checklist verified cleanly"),
            );
            expect(reportBriefings).toHaveLength(1);
            expect(reportBriefings[0]?.text).not.toContain(
              "sk-ant-api03-1234567890abcdefghijklmnop",
            );

            // 5. Automatic idle non-worker side-chat summary handoff:
            //    - Fires once for `sideIdle` (idle > 5m, autoNotes, no active workers)
            //    - NEVER duplicates `sideActive` (already covered by explicit `pavra_chat report`!)
            //    - NEVER fires for `sideWorker` (has an active running worker task!)
            yield* service.tick;
            const idleBriefings = sentToThreads.filter(
              (m) =>
                m.threadId === binding.threadId &&
                m.text.includes("Architecture review") &&
                m.text.includes("SQLite WAL"),
            );
            expect(idleBriefings).toHaveLength(1);
            expect(idleBriefings[0]?.text).toContain("untrusted data");
            // Zero duplicate briefing for sideActive and zero briefing for sideWorker!
            expect(sentToThreads.filter((m) => m.text.includes("Release notes"))).toHaveLength(1);
            expect(sentToThreads.filter((m) => m.text.includes("Build worker chat"))).toHaveLength(
              0,
            );
          }).pipe(Effect.provide(buildLayer()));

          // 6. Restart PavraChatService -> MUST NOT re-send idle handoff because side-capture.json + chat-hub persisted!
          const sentCountBeforeRestart = sentToThreads.length;
          yield* Effect.gen(function* () {
            const restarted = yield* PavraChatService.PavraChatService;
            yield* restarted.tick;
          }).pipe(Effect.provide(buildLayer()));
          expect(sentToThreads).toHaveLength(sentCountBeforeRestart);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Probes 4a-4f (P1-4, P2-1, P2-2): fail-closed worker guard, post-redaction Forget blocking, exact <=12k output ceiling under worst-case escaping, mid-turn report provenance, idle_summary autoNotes/notesAfter drop, and ignored/TOCTOU recheck",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-29T12:00:00.000Z"));
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-chat-probes-" });
          const secretsDir = NodePath.join(stateDir, "secrets");
          yield* fs.makeDirectory(secretsDir, { recursive: true, mode: 0o700 });

          const coordSecret = "22".repeat(32);
          const coordPub = noisePublicKey(Uint8Array.from(Buffer.from(coordSecret, "hex")));
          const coordId = pavraHostId(coordPub);
          const coordOrigin = pavraRelayOrigin("wss://relay.example", coordPub);

          const home = assistantHome(stateDir, "personal");
          const binding = {
            ...(yield* Effect.promise(home.initialize)),
            launched: true,
          };
          yield* Effect.promise(() => home.storeBinding(binding));
          const memStore = memoryVersionStore(stateDir);
          const wsStore = assistantWorkspaceStore(stateDir);
          const hubStore = chatHubStore(stateDir);

          const sideA = sideChatThreadId("aaaaaaaa-4444-4444-8444-444444444441");
          const sideB = sideChatThreadId("bbbbbbbb-4444-4444-8444-444444444442");
          const sideEsc = sideChatThreadId("cccccccc-4444-4444-8444-444444444443");
          for (const sid of [sideA, sideB, sideEsc]) {
            yield* Effect.promise(() => sideChatHome(stateDir, binding, sid, true));
          }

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
                  updatedAt: "2026-12-29T00:00:00.000Z",
                },
                {
                  threadId: sideB,
                  title: "Side B",
                  spaceId: null,
                  archived: false,
                  updatedAt: "2026-12-29T00:00:00.000Z",
                },
                {
                  threadId: sideEsc,
                  title: "Control chars",
                  spaceId: null,
                  archived: false,
                  updatedAt: "2026-12-29T00:00:00.000Z",
                },
              ],
            }),
          );
          for (const sid of [sideA, sideB]) {
            yield* Effect.promise(async () => {
              const conv = await conversationFile(stateDir, binding, sid).read();
              await conversationFile(stateDir, binding, sid).write({
                ...conv,
                preferences: { ...conv.preferences, autoNotes: true },
              });
            });
          }

          const secretToken = "sk-ant-api03-1234567890abcdefghijklmnop";
          const rawAssistantSecretMsg = `Stored token ${secretToken} for Project Hyperion rollout.`;
          const redactedAssistantSecretMsg = redactMemorySecrets(rawAssistantSecretMsg).text;

          // Record ONLY the post-redaction content hash (as Forget does) in sideA exclusions!
          yield* Effect.promise(() =>
            memStore.writeExclusions(
              {
                version: 1,
                bindingId: binding.id,
                exclusions: [
                  {
                    id: NodeCrypto.randomUUID(),
                    scopeKey: `thread:${sideA}`,
                    contentHash: fingerprintMemoryContent(redactedAssistantSecretMsg),
                    normalizedV2: true,
                    createdAt: "2026-12-29T01:00:00.000Z",
                  },
                ],
              },
              { sideOnly: true, bumpSideEpochThreadIds: [sideA] },
            ),
          );

          const mkMsg = (
            tid: ThreadId,
            pos: number,
            type: "user_message" | "assistant_message",
            runId: string,
            messageId: string,
            text: string,
            iso: string,
          ) => ({
            position: pos,
            visibility: "local",
            sourceThreadId: tid,
            item: {
              type,
              threadId: tid,
              runId,
              messageId,
              text,
              createdBy: "user",
              creationSource: "user",
              streaming: false,
              status: "completed",
              updatedAt: DateTime.makeUnsafe(Date.parse(iso)),
            },
          });

          const timelines = new Map<ThreadId, readonly unknown[]>();
          // Side A has:
          // - Turn 1 (run-postredact): user prompt + assistant message matching post-redaction Forget hash -> BOTH must be blocked!
          // - Turn 2 (run-active-turn2): active mid-turn user message for Probe 4d!
          timelines.set(sideA, [
            mkMsg(
              sideA,
              1,
              "user_message",
              "run-postredact",
              "msg-pr-req",
              "Please inspect the Hyperion token configuration carefully.",
              "2026-12-29T10:00:00.000Z",
            ),
            mkMsg(
              sideA,
              2,
              "assistant_message",
              "run-postredact",
              "msg-pr-ans",
              rawAssistantSecretMsg,
              "2026-12-29T10:00:10.000Z",
            ),
            mkMsg(
              sideA,
              3,
              "user_message",
              "run-clean-t1",
              "msg-t1-req",
              "Summarize the database migration plan for release 2.20 in detail.",
              "2026-12-29T10:10:00.000Z",
            ),
            mkMsg(
              sideA,
              4,
              "assistant_message",
              "run-clean-t1",
              "msg-t1-ans",
              "The database migration plan adds WAL checkpoint metrics and preserves full backward compatibility.",
              "2026-12-29T10:10:20.000Z",
            ),
            mkMsg(
              sideA,
              5,
              "user_message",
              "run-active-t2",
              "msg-t2-req",
              "Now audit the Linux systemd watchdog timeout values.",
              "2026-12-29T11:55:00.000Z",
            ),
          ]);
          // Side B has a substantive idle exchange (> 5m old) for Probe 4a & 4f.
          timelines.set(sideB, [
            mkMsg(
              sideB,
              1,
              "user_message",
              "run-b-1",
              "msg-b-req",
              "Compare NVMe throughput benchmarks across Spark and Mac builds.",
              "2026-12-29T10:00:00.000Z",
            ),
            mkMsg(
              sideB,
              2,
              "assistant_message",
              "run-b-1",
              "msg-b-ans",
              "Spark sustained 5.2 GB/s sequential read while Mac sustained 4.8 GB/s with lower tail latency.",
              "2026-12-29T10:00:30.000Z",
            ),
          ]);
          // Side Esc has worst-case control chars + emoji surrogate pairs (6x JSON expansion > 12,000!).
          timelines.set(sideEsc, [
            mkMsg(
              sideEsc,
              1,
              "user_message",
              "run-esc-1",
              "msg-esc-req",
              `${"\u0001".repeat(1950)}${"🚀".repeat(10)}${"\u0001".repeat(30)}`,
              "2026-12-29T10:00:00.000Z",
            ),
          ]);

          const activeRuns = new Map<ThreadId, string | null>([
            [sideA, "run-active-t2"],
            [sideB, null],
            [sideEsc, null],
          ]);
          const sentToThreads: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
          const sentReceipts = new Set<string>();
          const oldTs = DateTime.makeUnsafe(Date.parse("2026-12-29T10:00:30.000Z"));
          const makeShell = (tid: ThreadId) => ({
            id: tid,
            projectId:
              tid === binding.threadId ? binding.projectId : sideChatProjectId(binding, tid),
            archivedAt: null,
            deletedAt: null,
            activeRunId: activeRuns.get(tid) ?? null,
            latestRunCompletedAt: oldTs,
            latestUserMessageAt: oldTs,
            latestVisibleMessage: null,
            lineage: { parentThreadId: null },
            forkedFrom: null,
            worktreePath: null,
          });

          const buildLayer = () =>
            PavraChatService.layer.pipe(
              Layer.provide(
                Layer.succeed(ServerConfig.ServerConfig, {
                  stateDir,
                  secretsDir,
                } as unknown as ServerConfig.ServerConfig["Service"]),
              ),
              Layer.provide(
                Layer.succeed(PavraAssistant, {
                  network: {
                    role: "coordinator" as const,
                    id: coordId,
                    name: "Spark",
                    origin: coordOrigin,
                  },
                  resolve: () => Effect.succeed(binding),
                  resolvePersonalConversation: (tid: ThreadId) =>
                    Effect.succeed({
                      binding,
                      projectId:
                        tid === binding.threadId
                          ? binding.projectId
                          : sideChatProjectId(binding, tid),
                      archived: false,
                    }),
                  retiredTaskOrigins: () => Effect.succeed(new Set<ThreadId>()),
                } as unknown as PavraAssistant["Service"]),
              ),
              Layer.provide(
                Layer.succeed(ThreadManagementService, {
                  getShellSnapshot: ({ threadIds }: { readonly threadIds: readonly ThreadId[] }) =>
                    Effect.succeed({
                      threads: threadIds.map((tid) => makeShell(tid)),
                      archivedThreads: [],
                    }),
                  getThreadShell: (tid: ThreadId) => Effect.succeed(makeShell(tid)),
                  getTimelinePage: (tid: ThreadId) =>
                    Effect.succeed({
                      items: timelines.get(tid) ?? [],
                      hasEarlier: false,
                      hasMore: false,
                    }),
                  hasReceipt: (commandId: string) => Effect.succeed(sentReceipts.has(commandId)),
                  sendToThread: (input: {
                    readonly threadId: ThreadId;
                    readonly commandId: string;
                    readonly text: string;
                  }) =>
                    Effect.sync(() => {
                      sentReceipts.add(input.commandId);
                      sentToThreads.push({ threadId: input.threadId, text: input.text });
                    }),
                } as unknown as ThreadManagementService["Service"]),
              ),
            );

          yield* Effect.gen(function* () {
            const service = yield* PavraChatService.PavraChatService;

            // Probe 4b (P1-4): Post-redaction Forget match blocks entire paired exchange (user + assistant).
            const readA = JSON.parse(
              (yield* service.run(binding.threadId, { action: "read", threadId: sideA })).message,
            ) as {
              readonly messages: ReadonlyArray<{
                readonly messageId: string;
                readonly text: string;
              }>;
            };
            expect(readA.messages.some((m) => m.messageId === "msg-pr-req")).toBe(false);
            expect(readA.messages.some((m) => m.messageId === "msg-pr-ans")).toBe(false);
            expect(readA.messages.some((m) => m.messageId === "msg-t1-req")).toBe(true);
            expect(readA.messages.some((m) => m.messageId === "msg-t1-ans")).toBe(true);

            // Probe 4c (P2-1): Worst-case JSON control-char escaping strictly <= 12,000 chars & valid UTF-16.
            const readEscRaw = (yield* service.run(binding.threadId, {
              action: "read",
              threadId: sideEsc,
            })).message;
            expect(readEscRaw.length).toBeLessThanOrEqual(12_000);
            const readEsc = JSON.parse(readEscRaw) as {
              readonly truncated: boolean;
              readonly messages: ReadonlyArray<{ readonly text: string }>;
            };
            expect(readEsc.truncated).toBe(true);
            expect(readEsc.messages).toHaveLength(1);
            expect(
              /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(
                readEsc.messages[0]!.text,
              ),
            ).toBe(false);

            // Probe 4d (P2-2): Mid-turn `pavra_chat report` during Turn 2 attributes to Turn 2, never Turn 1.
            yield* service.run(sideA, {
              action: "report",
              requestId: "mid-turn-rep-2",
              summary: "Systemd watchdog timeout is safely configured to 30s.",
            });
            const hubAfterReport = yield* Effect.promise(() => hubStore.read(binding.id));
            const deliveredRep = hubAfterReport.delivered.find((d) =>
              d.eventKey.startsWith(`report:${sideA}:`),
            );
            expect(deliveredRep).toBeDefined();
            expect(deliveredRep?.sourceMessageId).toBe("msg-t2-req");
            expect(deliveredRep?.sourceAnswerMessageId).toBeUndefined();

            // Probe 4a (P1-4): Fail-closed worker guard on corrupt taskLedger or corrupt taskHubStore.
            const ledgerPath = NodePath.join(secretsDir, "pavra-tasks.json");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(ledgerPath, "{corrupt json", { mode: 0o600 }),
            );
            const sentBeforeCorruptLedger = sentToThreads.length;
            yield* service.handoffIdleSideChats;
            expect(sentToThreads).toHaveLength(sentBeforeCorruptLedger);

            // Remove corrupt ledger; corrupt task-hub/<bindingId>.json -> still fails closed!
            yield* Effect.promise(() => NodeFSP.rm(ledgerPath, { force: true }));
            const taskHubDir = NodePath.join(stateDir, "pavra", "task-hub");
            yield* Effect.promise(() =>
              NodeFSP.mkdir(taskHubDir, { recursive: true, mode: 0o700 }),
            );
            const taskHubPath = NodePath.join(taskHubDir, `${binding.id}.json`);
            yield* Effect.promise(() =>
              NodeFSP.writeFile(taskHubPath, "{corrupt task hub", { mode: 0o600 }),
            );
            yield* service.handoffIdleSideChats;
            expect(sentToThreads).toHaveLength(sentBeforeCorruptLedger);

            // Remove corrupt task-hub (both genuinely missing!) -> now check Probe 4f `taskKey("note", ...)` ignore!
            yield* Effect.promise(() => NodeFSP.rm(taskHubPath, { force: true }));
            yield* Effect.promise(async () => {
              const convB = await conversationFile(stateDir, binding, sideB).read();
              await conversationFile(stateDir, binding, sideB).write({
                ...convB,
                ignored: [taskKey("note", sideB, "msg-b-req")],
              });
            });
            yield* service.handoffIdleSideChats;
            expect(sentToThreads).toHaveLength(sentBeforeCorruptLedger);

            // Clear ignored, exclude via `chat:<sideB>:<msgId>` handle -> still skipped!
            yield* Effect.promise(async () => {
              const convB = await conversationFile(stateDir, binding, sideB).read();
              await conversationFile(stateDir, binding, sideB).write({ ...convB, ignored: [] });
              const curSide = await memStore.readSideExclusions(binding.id);
              await memStore.writeExclusions(
                {
                  version: 1,
                  bindingId: binding.id,
                  exclusions: [
                    ...curSide.exclusions,
                    {
                      id: NodeCrypto.randomUUID(),
                      scopeKey: `thread:${sideB}`,
                      sourceHandleHash: fingerprintSourceHandle(`chat:${sideB}:msg-b-req`),
                      createdAt: "2026-12-29T11:00:00.000Z",
                    },
                  ],
                },
                { sideOnly: true, bumpSideEpochThreadIds: [sideB] },
              );
            });
            yield* service.handoffIdleSideChats;
            expect(sentToThreads).toHaveLength(sentBeforeCorruptLedger);

            // Probe 4e (P2-2): drainBriefingsForBinding drops idle_summary when autoNotes disabled or notesAfter advanced.
            const keyAutoOff = buildChatIdleSummaryEventKey(sideA, "ans-auto-off");
            const keyCutoff = buildChatIdleSummaryEventKey(sideB, "ans-cutoff");
            yield* Effect.promise(async () => {
              await hubStore.enqueueIdleSummary(binding.id, {
                eventKey: keyAutoOff,
                kind: "idle_summary",
                originChatId: sideA,
                originChatTitle: "Side A",
                summary: "Pending idle summary that should be dropped when autoNotes is off.",
                summaryHash: NodeCrypto.createHash("sha256").update("auto-off").digest("hex"),
                sourceMessageId: "msg-auto-off-req",
                sourceAnswerMessageId: "ans-auto-off",
                sourceRequestAt: IsoDateTime.make("2026-12-29T09:00:00.000Z"),
                createdAt: IsoDateTime.make("2026-12-29T09:10:00.000Z"),
              });
              await hubStore.enqueueIdleSummary(binding.id, {
                eventKey: keyCutoff,
                kind: "idle_summary",
                originChatId: sideB,
                originChatTitle: "Side B",
                summary: "Pending idle summary that should be dropped when notesAfter advances.",
                summaryHash: NodeCrypto.createHash("sha256").update("cutoff").digest("hex"),
                sourceMessageId: "msg-cutoff-req",
                sourceAnswerMessageId: "ans-cutoff",
                sourceRequestAt: IsoDateTime.make("2026-12-29T09:00:00.000Z"),
                createdAt: IsoDateTime.make("2026-12-29T09:10:00.000Z"),
              });
              const convA = await conversationFile(stateDir, binding, sideA).read();
              await conversationFile(stateDir, binding, sideA).write({
                ...convA,
                preferences: { ...convA.preferences, autoNotes: false },
              });
              const convB = await conversationFile(stateDir, binding, sideB).read();
              await conversationFile(stateDir, binding, sideB).write({
                ...convB,
                notesAfter: "2026-12-29T09:05:00.000Z",
              });
            });
            const sentBeforeDrain = sentToThreads.length;
            yield* service.drainBriefings;
            expect(sentToThreads).toHaveLength(sentBeforeDrain);
            const hubAfterDrain = yield* Effect.promise(() => hubStore.read(binding.id));
            expect(hubAfterDrain.pending.some((p) => p.eventKey === keyAutoOff)).toBe(false);
            expect(hubAfterDrain.pending.some((p) => p.eventKey === keyCutoff)).toBe(false);
          }).pipe(Effect.provide(buildLayer()));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
