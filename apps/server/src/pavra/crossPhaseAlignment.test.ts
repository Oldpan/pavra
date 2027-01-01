// oxlint-disable effecttsgo/node-builtin-import -- Cross-phase regression tests for P1-1 (3-lock deadlock break), P1-2 (Forget/side-chat privacy across Heartbeat/Proactive/Editions/TaskHub & mid-flight LLM fencing), and P1-3 (Phase 1A switched Main-Chat model in JournalWriter & newChat/executeIdea/buildProposal).
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type CommandId,
  IsoDateTime,
  MessageId,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import {
  ThreadLaunchService,
  type ThreadLaunchInput,
} from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as CommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { assistantWorkspaceStore, sideChatThreadId } from "./assistantWorkspace.ts";
import { heartbeatPaths, heartbeatStore } from "./heartbeatStore.ts";
import * as JournalWriter from "./JournalWriter.ts";
import { conversationFile, sharedFile } from "./journalStore.ts";
import { buildForgetPlan, executeForgetSweep } from "./memoryForget.ts";
import { fingerprintMemoryContent, sha256Hex } from "./memoryRedaction.ts";
import { saveStandingIdentityFile } from "./memoryStandingFiles.ts";
import { memoryVersionStore } from "./memoryVersioning.ts";
import * as PavraAssistant from "./PavraAssistant.ts";
import * as PavraBackgroundRunner from "./PavraBackgroundRunner.ts";
import * as PavraHeartbeatService from "./PavraHeartbeatService.ts";
import * as PavraJournalService from "./PavraJournalService.ts";
import * as PavraMemoryService from "./PavraMemoryService.ts";
import * as PavraProactiveService from "./PavraProactiveService.ts";
import * as PavraSpaceService from "./PavraSpaceService.ts";
import { PavraTaskEngine } from "./PavraTaskEngine.ts";
import { proactiveEditionsStore, proactiveOutreachStore } from "./proactiveEditions.ts";
import { spaceProposalsStore } from "./spaceProposalsStore.ts";
import { buildHubEventKey, taskHubStore } from "./taskHubStore.ts";

const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";
const UUID_3 = "33333333-3333-4333-8333-333333333333";
const UUID_4 = "44444444-4444-4444-8444-444444444444";
const ISO = IsoDateTime.make("2026-12-26T10:00:00.000Z");

const INSTANCE_A = ProviderInstanceId.make("claude-a");
const INSTANCE_B = ProviderInstanceId.make("antigravity-b");
const MODEL_A = createModelSelection(INSTANCE_A, "claude-sonnet-4-5");
const MODEL_B = createModelSelection(INSTANCE_B, "gemini-2.5-pro");

async function makeTempStateDir(prefix = "pavra-cross-phase-"): Promise<string> {
  return NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
}

function makeProvider(
  instanceId: ProviderInstanceId,
  driver: string,
  modelSlug: string,
  options?: { readonly enabled?: boolean; readonly status?: ServerProvider["status"] },
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(driver),
    label: driver,
    enabled: options?.enabled ?? true,
    installed: true,
    version: "1.0.0",
    status: options?.status ?? "ready",
    auth: { status: options?.enabled === false ? "unauthenticated" : "authenticated" },
    checkedAt: ISO,
    models: [
      {
        slug: modelSlug,
        name: modelSlug,
        isCustom: false,
        supportsTextGeneration: true,
        capabilities: {
          reasoningEffortLevels: [],
          supportsFastMode: false,
          supportsThinkingToggle: false,
          contextWindowOptions: [],
          promptInjectedEffortLevels: [],
        },
      },
    ],
  } as unknown as ServerProvider;
}

function makeFullTestHarness(options: {
  readonly stateDir: string;
  readonly pavraAssistantModel?: ModelSelection | null;
  readonly providers?: ServerProvider[];
  readonly timelineByThread?: Map<ThreadId, readonly unknown[]>;
  readonly onSendToThread?: (input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly text: string;
  }) => void;
}) {
  const projectMap = new Map<ProjectId, Project>();
  const threadMap = new Map<
    ThreadId,
    {
      id: ThreadId;
      projectId: ProjectId;
      title: string;
      modelSelection: ModelSelection;
      worktreePath: string | null;
      archivedAt: DateTime.Utc | null;
      deletedAt: DateTime.Utc | null;
      latestRunId: string | null;
      latestRunCompletedAt: DateTime.Utc | null;
      latestUserAuthoredMessageAt: DateTime.Utc | null;
    }
  >();
  const receipts = new Set<CommandId>();
  const launchedInputs: ThreadLaunchInput[] = [];
  const sentMessages: Array<{
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly text: string;
  }> = [];

  let settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    pavraAssistantModel: options.pavraAssistantModel ?? MODEL_B,
    ...(options.providers
      ? {
          providerInstances: {
            ...DEFAULT_SERVER_SETTINGS.providerInstances,
            ...Object.fromEntries(
              options.providers.map((p) => [
                p.instanceId,
                { driver: p.driver, enabled: p.enabled },
              ]),
            ),
          },
        }
      : {}),
  };

  const toShell = (t: NonNullable<ReturnType<typeof threadMap.get>>): OrchestrationV2ThreadShell =>
    ({
      id: t.id,
      projectId: t.projectId,
      title: t.title,
      titleSource: "user",
      modelSelection: t.modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      lineage: { parentThreadId: null, kind: "root" },
      forkedFrom: null,
      worktreePath: t.worktreePath,
      gitBranch: null,
      createdAt: DateTime.makeUnsafe(ISO),
      updatedAt: DateTime.makeUnsafe(ISO),
      archivedAt: t.archivedAt,
      deletedAt: t.deletedAt,
      activeRunId: null,
      activityRunStatus: null,
      pendingRuntimeRequest: null,
      latestRunId: t.latestRunId,
      latestRunCompletedAt: t.latestRunCompletedAt,
      latestUserMessageAt: t.latestUserAuthoredMessageAt,
      latestUserAuthoredMessageAt: t.latestUserAuthoredMessageAt,
      latestAssistantMessageAt: t.latestRunCompletedAt,
      latestTurnCompletedAt: t.latestRunCompletedAt,
      latestTurnStatus: t.latestRunCompletedAt ? "completed" : null,
      itemCount: options.timelineByThread?.get(t.id)?.length ?? 0,
      messageCount: options.timelineByThread?.get(t.id)?.length ?? 0,
      latestMessageSequence: options.timelineByThread?.get(t.id)?.length ?? 0,
      createdBy: "user",
      creationSource: "server",
    }) as unknown as OrchestrationV2ThreadShell;

  const projectService = {
    getById: (id: ProjectId) => Effect.sync(() => Option.fromNullishOr(projectMap.get(id))),
    bootstrap: (input: {
      readonly projectId: ProjectId;
      readonly title: string;
      readonly workspaceRoot: string;
    }) =>
      Effect.sync(() => {
        const proj = {
          id: input.projectId,
          title: input.title,
          workspaceRoot: input.workspaceRoot,
          archivedAt: null,
          deletedAt: null,
        } as unknown as Project;
        projectMap.set(input.projectId, proj);
        return { project: proj };
      }),
  } as unknown as ProjectService["Service"];

  const threadService = {
    getThreadShell: (id: ThreadId) =>
      Effect.sync(() => {
        const t = threadMap.get(id);
        return t ? toShell(t) : null;
      }),
    getShellSnapshot: (req?: { readonly threadIds?: readonly ThreadId[] }) =>
      Effect.sync(() => {
        const requested = req?.threadIds ? new Set(req.threadIds) : null;
        const active: OrchestrationV2ThreadShell[] = [];
        const archived: OrchestrationV2ThreadShell[] = [];
        for (const t of threadMap.values()) {
          if (t.deletedAt !== null) continue;
          if (requested && !requested.has(t.id)) continue;
          if (t.archivedAt !== null) archived.push(toShell(t));
          else active.push(toShell(t));
        }
        return { threads: active, archivedThreads: archived };
      }),
    getTimelinePage: (id: ThreadId) =>
      Effect.sync(() => ({
        items: (options.timelineByThread?.get(id) ?? []) as never[],
        hasEarlier: false,
        hasMore: false,
      })),
    hasReceipt: (commandId: CommandId) => Effect.sync(() => receipts.has(commandId)),
    dispatch: (cmd: { readonly type: string; readonly threadId?: ThreadId }) =>
      Effect.sync(() => {
        if (cmd.threadId) {
          const t = threadMap.get(cmd.threadId);
          if (t && cmd.type === "thread.delete") t.deletedAt = DateTime.makeUnsafe(ISO);
          if (t && cmd.type === "thread.archive") t.archivedAt = DateTime.makeUnsafe(ISO);
          if (t && cmd.type === "thread.unarchive") t.archivedAt = null;
        }
      }),
    sendToThread: (input: {
      readonly commandId: CommandId;
      readonly threadId: ThreadId;
      readonly text: string;
    }) =>
      Effect.sync(() => {
        receipts.add(input.commandId);
        sentMessages.push({
          threadId: input.threadId,
          commandId: input.commandId,
          text: input.text,
        });
        options.onSendToThread?.(input);
        return { runId: "run-1" };
      }),
  } as unknown as ThreadManagementService["Service"];

  const launchService = {
    launch: (input: ThreadLaunchInput) =>
      Effect.sync(() => {
        launchedInputs.push(input);
        receipts.add(input.commandId);
        const threadId = input.threadId ?? ThreadId.make(NodeCrypto.randomUUID());
        threadMap.set(threadId, {
          id: threadId,
          projectId: input.projectId,
          title: input.title ?? "Untitled",
          modelSelection: input.modelSelection,
          worktreePath: null,
          archivedAt: null,
          deletedAt: null,
          latestRunId: null,
          latestRunCompletedAt: null,
          latestUserAuthoredMessageAt: null,
        });
        return { threadId } as never;
      }),
  } as unknown as ThreadLaunchService["Service"];

  const settingsService = {
    managedPolicy: null,
    getSettings: Effect.sync(() => settings),
    updateSettings: (patch: Partial<ServerSettings>) =>
      Effect.sync(() => {
        settings = { ...settings, ...patch };
        return settings;
      }),
  } as unknown as ServerSettingsService["Service"];

  const providersLayer = Layer.succeed(ProviderRegistry, {
    getProviders: Effect.sync(() => options.providers ?? []),
  } as unknown as ProviderRegistry["Service"]);

  const baseLayer = Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(ServerConfig.ServerConfig, {
      baseDir: options.stateDir,
      stateDir: options.stateDir,
      secretsDir: NodePath.join(options.stateDir, "secrets"),
    } as unknown as ServerConfig.ServerConfig["Service"]),
    Layer.succeed(ProjectService, projectService),
    Layer.succeed(ThreadManagementService, threadService),
    Layer.succeed(ThreadLaunchService, launchService),
    providersLayer,
    Layer.succeed(ServerSettingsService, settingsService),
    Layer.succeed(CommandReceipts.OrchestrationCommandReceiptRepository, {
      hasExplicitModelSelection: () => Effect.succeed(false),
    } as unknown as CommandReceipts.OrchestrationCommandReceiptRepository["Service"]),
    Layer.succeed(SecureRandom.SecureRandom, {
      uuidV4: () => Effect.sync(() => NodeCrypto.randomUUID()),
    } as unknown as SecureRandom.SecureRandom["Service"]),
    Layer.succeed(PavraTaskEngine, {
      subscribe: () => Stream.make([]),
    } as unknown as PavraTaskEngine["Service"]),
  );

  return {
    baseLayer,
    threadMap,
    projectMap,
    launchedInputs,
    sentMessages,
    setSettings: (next: Partial<ServerSettings>) => {
      settings = { ...settings, ...next };
    },
  };
}

describe("Cross-Phase Alignment Regression Suite (P1-1, P1-2, P1-3)", () => {
  it.effect(
    "P1-1: real concurrent Forget (with journal targets) + Journal updatePage/openEditor/subscribePage + Assistant deleteChat & memory save complete without 3-lock deadlock",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const stateDir = yield* Effect.promise(() => makeTempStateDir("pavra-p11-deadlock-"));
          yield* Effect.addFinalizer(() =>
            Effect.promise(() =>
              NodeFSP.rm(stateDir, { recursive: true, force: true }).catch(() => {}),
            ),
          );
          const providers = [makeProvider(INSTANCE_B, "antigravity", "gemini-2.5-pro")];
          const harness = makeFullTestHarness({
            stateDir,
            pavraAssistantModel: MODEL_B,
            providers,
          });
          const writerLayer = Layer.succeed(JournalWriter.JournalWriter, {
            write: () => Effect.succeed([]),
          });
          const assistantLayer = Layer.effect(
            PavraAssistant.PavraAssistant,
            PavraAssistant.make,
          ).pipe(Layer.provide(harness.baseLayer));
          const journalLayer = Layer.effect(
            PavraJournalService.PavraJournalService,
            PavraJournalService.make,
          ).pipe(Layer.provide(Layer.mergeAll(harness.baseLayer, assistantLayer, writerLayer)));
          const spaceLayer = PavraSpaceService.layer.pipe(
            Layer.provide(Layer.mergeAll(harness.baseLayer, assistantLayer, journalLayer)),
          );
          const memoryLayer = Layer.effect(
            PavraMemoryService.PavraMemoryService,
            PavraMemoryService.make,
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                harness.baseLayer,
                assistantLayer,
                journalLayer,
                spaceLayer,
                writerLayer,
              ),
            ),
          );
          const fullLayer = Layer.mergeAll(
            harness.baseLayer,
            assistantLayer,
            journalLayer,
            spaceLayer,
            memoryLayer,
          );

          yield* Effect.gen(function* () {
            const assistant = yield* PavraAssistant.PavraAssistant;
            const journal = yield* PavraJournalService.PavraJournalService;
            const memory = yield* PavraMemoryService.PavraMemoryService;
            const opened = yield* assistant.request({ action: "open" });
            const binding = yield* assistant.resolve("personal");

            // Create a Space and 3 disposable side chats for repeated 3-way deadlock stress rounds.
            const ws0 = yield* Effect.promise(() =>
              assistantWorkspaceStore(stateDir).read(binding),
            );
            yield* assistant.updateWorkspace({
              threadId: opened.threadId,
              revision: ws0.revision,
              change: { action: "space", id: UUID_1, title: "Deadlock Space", projectId: null },
            });

            const disposableIds = [UUID_2, UUID_3, UUID_4];
            for (let round = 0; round < disposableIds.length; round += 1) {
              const chatUuid = disposableIds[round]!;
              const sideTid = sideChatThreadId(chatUuid);
              const wsCur = yield* Effect.promise(() =>
                assistantWorkspaceStore(stateDir).read(binding),
              );
              yield* assistant.updateWorkspace({
                threadId: opened.threadId,
                revision: wsCur.revision,
                change: {
                  action: "newChat",
                  id: chatUuid,
                  title: `Side ${round}`,
                  spaceId: null,
                },
              });

              // Seed MEMORY.md + private note + shared summary for Forget target removal.
              const memOpen = yield* assistant.request({ action: "open" });
              const marker = `DeadlockForgetToken${round}`;
              yield* assistant.request({
                action: "save",
                id: memOpen.id,
                revision: memOpen.revision,
                content: `- Keep baseline line\n- Secret ${marker} line\n`,
              });
              const convFile = conversationFile(stateDir, binding, opened.threadId);
              const curConv = yield* Effect.promise(() => convFile.read());
              yield* Effect.promise(() =>
                convFile.write({
                  ...curConv,
                  sequence: curConv.sequence + 1,
                  notes: [
                    ...curConv.notes,
                    {
                      id: sha256Hex(`note-${round}`),
                      summary: `Private detail containing ${marker}`,
                      source: {
                        kind: "message",
                        threadId: opened.threadId,
                        messageId: `m-${round}`,
                      },
                      updatedAt: ISO,
                    },
                  ],
                }),
              );
              const commonFile = sharedFile(stateDir, binding);
              const curCommon = yield* Effect.promise(() => commonFile.read());
              yield* Effect.promise(() =>
                commonFile.write({
                  ...curCommon,
                  sequence: curCommon.sequence + 1,
                  shared: [
                    ...curCommon.shared,
                    {
                      id: `00000000-0000-4000-8000-00000000000${round + 1}`,
                      summary: `Shared detail ${marker}`,
                      updatedAt: ISO,
                    },
                  ],
                }),
              );

              // Preview Forget plan so Fiber A hits BOTH MEMORY.md AND removeJournalTargets!
              const previewRes = yield* memory.command({
                action: "planForget",
                threadId: opened.threadId,
                query: marker,
              });
              expect(previewRes.kind).toBe("forgetPlan");
              if (previewRes.kind !== "forgetPlan") return;
              const planId = previewRes.plan.planId;
              const targetIds = previewRes.plan.targets.map((t) => t.targetId);
              expect(targetIds.length).toBeGreaterThanOrEqual(2);

              const wsBeforeRace = yield* Effect.promise(() =>
                assistantWorkspaceStore(stateDir).read(binding),
              );
              const pageBefore = Option.getOrThrow(
                yield* Stream.runHead(journal.subscribePage(opened.threadId, UUID_1)),
              );
              const pageRev = pageBefore.revision;
              const memBeforeSave = yield* assistant.request({ action: "open" });

              // Run all 3 lock chains concurrently under a hard 5s timeout — ZERO deadlocks allowed!
              const raceRes = yield* Effect.all(
                [
                  // Fiber A: PavraMemoryService.serial -> withBindingMemoryLock -> PavraJournalService.serial
                  memory
                    .command({
                      action: "executeForget",
                      threadId: opened.threadId,
                      planId,
                      targetIds,
                    })
                    .pipe(Effect.result),
                  // Fiber B: PavraJournalService.pageSerial -> PavraAssistant.serial (openEditor + save page)
                  journal
                    .updatePage({
                      threadId: opened.threadId,
                      spaceId: UUID_1,
                      revision: pageRev,
                      change:
                        pageBefore.editorThreadId === null
                          ? { action: "openEditor" }
                          : { action: "publish", content: `# Updated round ${round}\n` },
                    })
                    .pipe(Effect.result),
                  // Fiber C1: PavraAssistant.serial -> withBindingMemoryLock (deleteChat)
                  assistant
                    .updateWorkspace({
                      threadId: opened.threadId,
                      revision: wsBeforeRace.revision,
                      change: { action: "deleteChat", targetThreadId: sideTid },
                    })
                    .pipe(Effect.result),
                  // Fiber C2: PavraAssistant.serial -> withBindingMemoryLock (legacy memory save)
                  assistant
                    .request({
                      action: "save",
                      id: memBeforeSave.id,
                      revision: memBeforeSave.revision,
                      content: `${memBeforeSave.content}- Extra concurrent note ${round}\n`,
                    })
                    .pipe(Effect.result),
                ],
                { concurrency: "unbounded" },
              ).pipe(Effect.timeoutOption("5 seconds"));

              expect(Option.isSome(raceRes)).toBe(true);
            }

            // Final consistency checks: workspace, space page, and memory remain readable & valid
            // and neither pageSerial nor PavraAssistant.serial was wedged by the concurrent races.
            const finalWs = yield* Effect.promise(() =>
              assistantWorkspaceStore(stateDir).read(binding),
            );
            expect(finalWs.spaces.some((s) => s.id === UUID_1)).toBe(true);
            let finalPage = Option.getOrThrow(
              yield* Stream.runHead(journal.subscribePage(opened.threadId, UUID_1)),
            );
            if (finalPage.editorThreadId === null) {
              finalPage = yield* journal.updatePage({
                threadId: opened.threadId,
                spaceId: UUID_1,
                revision: finalPage.revision,
                change: { action: "openEditor" },
              });
            }
            expect(finalPage.editorThreadId).not.toBeNull();
          }).pipe(Effect.provide(fullLayer));
        }),
      ),
  );

  it.effect(
    "P1-2A: Main/Side Forget (incl. CJK & side-origin paraphrase) + side-chat archive/delete scrub all 4 stores, Journal UI projection filters fail-closed, and Proactive 6h recentFindings enforces side-chat isolation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const stateDir = yield* Effect.promise(() => makeTempStateDir("pavra-p12-privacy-"));
          yield* Effect.addFinalizer(() =>
            Effect.promise(() =>
              NodeFSP.rm(stateDir, { recursive: true, force: true }).catch(() => {}),
            ),
          );
          const providers = [makeProvider(INSTANCE_B, "antigravity", "gemini-2.5-pro")];
          const harness = makeFullTestHarness({
            stateDir,
            pavraAssistantModel: MODEL_B,
            providers,
          });
          const writerLayer = Layer.succeed(JournalWriter.JournalWriter, {
            write: () => Effect.succeed([]),
          });
          const assistantLayer = Layer.effect(
            PavraAssistant.PavraAssistant,
            PavraAssistant.make,
          ).pipe(Layer.provide(harness.baseLayer));
          const journalLayer = Layer.effect(
            PavraJournalService.PavraJournalService,
            PavraJournalService.make,
          ).pipe(Layer.provide(Layer.mergeAll(harness.baseLayer, assistantLayer, writerLayer)));
          const fullLayer = Layer.mergeAll(
            harness.baseLayer,
            assistantLayer,
            journalLayer,
            writerLayer,
          );

          yield* Effect.gen(function* () {
            const assistant = yield* PavraAssistant.PavraAssistant;
            const journal = yield* PavraJournalService.PavraJournalService;
            const opened = yield* assistant.request({ action: "open" });
            const binding = yield* assistant.resolve("personal");

            // Create 3 side chats: sideA (Side Forget), sideB (Archive/Delete), sideC (clean).
            const sideA = sideChatThreadId(UUID_1);
            const sideB = sideChatThreadId(UUID_2);
            const sideC = sideChatThreadId(UUID_3);
            for (const [id, title] of [
              [UUID_1, "Side A"],
              [UUID_2, "Side B"],
              [UUID_3, "Side C"],
            ] as const) {
              const ws = yield* Effect.promise(() =>
                assistantWorkspaceStore(stateDir).read(binding),
              );
              yield* assistant.updateWorkspace({
                threadId: opened.threadId,
                revision: ws.revision,
                change: { action: "newChat", id, title, spaceId: null },
              });
            }

            // Seed all 4 stores with Main (CJK + English), sideA (paraphrased + literal), sideB, and sideC entries!
            const hb = heartbeatStore(stateDir);
            const outreach = proactiveOutreachStore(stateDir);
            const editions = proactiveEditionsStore(stateDir, binding, binding.threadId);
            const hub = taskHubStore(stateDir);

            yield* Effect.promise(async () => {
              await hb.write(binding.id, {
                version: 1,
                bindingId: binding.id,
                lastRunAt: ISO,
                nextRunAt: ISO,
                lastStatus: "actionable",
                intervalMinutes: 30,
                checklistCount: 2,
                lastSummary: "Actionable: 机密项目蓝鲸 and SideA milestone alert",
                recentFindings: [
                  {
                    fingerprint: sha256Hex("fp-main-cjk"),
                    category: "goal",
                    urgency: "normal",
                    title: "Goal behind: 机密项目蓝鲸",
                    detail: "进度延迟 机密项目蓝鲸 需要关注",
                    firstSeenAt: ISO,
                    lastSeenAt: ISO,
                    lastNotifiedAt: null,
                  },
                  {
                    fingerprint: sha256Hex("fp-side-a-paraphrase"),
                    category: "task",
                    urgency: "urgent",
                    title: "Paraphrased worker alert",
                    detail: "Background rollout stalled",
                    originThreadId: sideA,
                    firstSeenAt: ISO,
                    lastSeenAt: ISO,
                    lastNotifiedAt: null,
                  },
                  {
                    fingerprint: sha256Hex("fp-side-b"),
                    category: "task",
                    urgency: "urgent",
                    title: "SideB task failed",
                    detail: "Worker on SideB failed",
                    originThreadId: sideB,
                    firstSeenAt: ISO,
                    lastSeenAt: ISO,
                    lastNotifiedAt: null,
                  },
                  {
                    fingerprint: sha256Hex("fp-side-c"),
                    category: "task",
                    urgency: "urgent",
                    title: "Clean SideC task waiting",
                    detail: "Routine deploy needs confirmation",
                    originThreadId: sideC,
                    firstSeenAt: ISO,
                    lastSeenAt: ISO,
                    lastNotifiedAt: null,
                  },
                ],
              });

              await outreach.write(binding.id, {
                version: 1,
                bindingId: binding.id,
                lastRunAt: ISO,
                lastDeliveredAt: ISO,
                lastDecision: "delivered",
                lastDecisionReason: "Selected SideA secret alpha-token update",
                sentFingerprints: [
                  {
                    fingerprint: sha256Hex("fp-side-a-paraphrase"),
                    at: ISO,
                    kind: "adhoc",
                    urgent: true,
                    delivered: true,
                    originThreadId: sideA,
                  },
                  {
                    fingerprint: sha256Hex("fp-side-b"),
                    at: ISO,
                    kind: "adhoc",
                    urgent: true,
                    delivered: true,
                    originThreadId: sideB,
                  },
                ],
                recentDeliveries: [
                  {
                    id: UUID_1,
                    at: ISO,
                    kind: "adhoc",
                    urgent: true,
                    summary: "Paraphrased delivery from SideA",
                    reason: "High signal from SideA",
                    originThreadId: sideA,
                  },
                  {
                    id: UUID_2,
                    at: ISO,
                    kind: "adhoc",
                    urgent: true,
                    summary: "Main alert: 机密项目蓝鲸 deadline",
                    reason: "Main goal deadline",
                  },
                  {
                    id: UUID_3,
                    at: ISO,
                    kind: "adhoc",
                    urgent: true,
                    summary: "SideB build failure alert",
                    reason: "Worker failed on SideB",
                    originThreadId: sideB,
                  },
                  {
                    id: UUID_4,
                    at: ISO,
                    kind: "adhoc",
                    urgent: false,
                    summary: "Clean SideC healthy summary",
                    reason: "SideC clean signal",
                    originThreadId: sideC,
                  },
                ],
              });

              await editions.recordDecisionChange(ISO, "Paraphrased change for SideA", {
                originThreadId: sideA,
              });
              await editions.recordDecisionChange(ISO, "Main change mentioning 机密项目蓝鲸");
              await editions.recordDecisionChange(ISO, "SideB change entry", {
                originThreadId: sideB,
              });
              await editions.recordDecisionChange(ISO, "Clean SideC edition entry", {
                originThreadId: sideC,
              });

              const taskA = sha256Hex("task-side-a");
              const taskB = sha256Hex("task-side-b");
              const taskC = sha256Hex("task-side-c");
              const machineId = sha256Hex("machine-local");
              await hub.enqueuePending(binding.id, {
                eventKey: buildHubEventKey({ taskId: taskA, turnSeq: 0, event: "completed" }),
                taskId: taskA,
                originChatId: sideA,
                originChatTitle: "Side A",
                machineId,
                machineName: "Spark",
                title: "Paraphrased SideA job",
                status: "completed",
                event: "completed",
                summary: "Done without literal keyword",
                createdAt: ISO,
              });
              await hub.enqueuePending(binding.id, {
                eventKey: buildHubEventKey({ taskId: taskB, turnSeq: 0, event: "completed" }),
                taskId: taskB,
                originChatId: sideB,
                originChatTitle: "Side B",
                machineId,
                machineName: "Spark",
                title: "SideB deployment job",
                status: "completed",
                event: "completed",
                summary: "SideB result",
                createdAt: ISO,
              });
              await hub.enqueuePending(binding.id, {
                eventKey: buildHubEventKey({ taskId: taskC, turnSeq: 0, event: "completed" }),
                taskId: taskC,
                originChatId: sideC,
                originChatTitle: "Side C",
                machineId,
                machineName: "Spark",
                title: "Main CJK job 机密项目蓝鲸",
                status: "completed",
                event: "completed",
                summary: "Contains 机密项目蓝鲸",
                createdAt: ISO,
              });
            });

            // 1. Side-Chat Forget on sideA (using a side private note) -> MUST scrub ALL sideA
            //    origin entries across all 4 stores (even paraphrased!), leaving sideB/sideC intact!
            const sideConv = conversationFile(stateDir, binding, sideA);
            yield* Effect.promise(async () => {
              const cur = await sideConv.read();
              await sideConv.write({
                ...cur,
                sequence: cur.sequence + 1,
                notes: [
                  {
                    id: sha256Hex("side-a-note-1"),
                    summary: "Alpha secret rollout notes for alpha-token",
                    source: { kind: "message", threadId: sideA, messageId: "m-side-a" },
                    updatedAt: ISO,
                  },
                  {
                    id: sha256Hex("side-a-note-2"),
                    summary: "alpha-token",
                    source: { kind: "message", threadId: sideA, messageId: "m-side-a-2" },
                    updatedAt: ISO,
                  },
                ],
              });
            });
            const sidePlan = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir,
                binding,
                threadId: sideA,
                query: "alpha-token",
                nowIso: ISO,
              }),
            );
            expect(sidePlan.plan.targets.length).toBeGreaterThan(0);
            yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir,
                binding,
                storedPlan: sidePlan,
                targetIds: sidePlan.plan.targets.map((t) => t.targetId),
                nowIso: ISO,
              }),
            );

            const [hbAfterSide, outreachAfterSide, editionsAfterSide, hubAfterSide] =
              yield* Effect.promise(() =>
                Promise.all([
                  hb.read(binding.id),
                  outreach.read(binding.id),
                  editions.read(),
                  hub.read(binding.id),
                ]),
              );
            expect(hbAfterSide.recentFindings.some((f) => f.originThreadId === sideA)).toBe(false);
            expect(hbAfterSide.lastSummary).toBeNull();
            expect(hbAfterSide.recentFindings.some((f) => f.originThreadId === sideB)).toBe(true);
            expect(outreachAfterSide.recentDeliveries.some((d) => d.originThreadId === sideA)).toBe(
              false,
            );
            expect(outreachAfterSide.lastDecisionReason).toBeNull();
            expect(editionsAfterSide.changes.some((c) => c.originThreadId === sideA)).toBe(false);
            expect(hubAfterSide.pending.some((p) => p.originChatId === sideA)).toBe(false);
            expect(hubAfterSide.pending.some((p) => p.originChatId === sideB)).toBe(true);

            // 2. Main Forget for CJK phrase "机密项目蓝鲸" -> MUST scrub CJK matches across ALL 4 stores!
            const memOpen = yield* assistant.request({ action: "open" });
            yield* assistant.request({
              action: "save",
              id: memOpen.id,
              revision: memOpen.revision,
              content: "- Keep clean line\n- 机密项目蓝鲸\n- 跟踪 机密项目蓝鲸 进度\n",
            });
            const mainPlan = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir,
                binding,
                threadId: opened.threadId,
                query: "机密项目蓝鲸",
                nowIso: ISO,
              }),
            );
            expect(mainPlan.plan.targets.length).toBeGreaterThan(0);
            yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir,
                binding,
                storedPlan: mainPlan,
                targetIds: mainPlan.plan.targets.map((t) => t.targetId),
                nowIso: ISO,
              }),
            );

            const [hbAfterMain, outreachAfterMain, editionsAfterMain, hubAfterMain] =
              yield* Effect.promise(() =>
                Promise.all([
                  hb.read(binding.id),
                  outreach.read(binding.id),
                  editions.read(),
                  hub.read(binding.id),
                ]),
              );
            expect(hbAfterMain.recentFindings.some((f) => f.title.includes("机密项目蓝鲸"))).toBe(
              false,
            );
            expect(
              outreachAfterMain.recentDeliveries.some((d) => d.summary.includes("机密项目蓝鲸")),
            ).toBe(false);
            expect(editionsAfterMain.changes.some((c) => c.summary.includes("机密项目蓝鲸"))).toBe(
              false,
            );
            expect(hubAfterMain.pending.some((p) => p.title.includes("机密项目蓝鲸"))).toBe(false);

            // 3. Archiving sideB via PavraAssistant.updateWorkspace MUST prune sideB across ALL 4 stores!
            const wsForArchive = yield* Effect.promise(() =>
              assistantWorkspaceStore(stateDir).read(binding),
            );
            yield* assistant.updateWorkspace({
              threadId: opened.threadId,
              revision: wsForArchive.revision,
              change: {
                action: "chat",
                threadId: sideB,
                title: "Side B",
                spaceId: null,
                archived: true,
              },
            });
            const [hbAfterArchive, outreachAfterArchive, editionsAfterArchive, hubAfterArchive] =
              yield* Effect.promise(() =>
                Promise.all([
                  hb.read(binding.id),
                  outreach.read(binding.id),
                  editions.read(),
                  hub.read(binding.id),
                ]),
              );
            expect(hbAfterArchive.recentFindings.some((f) => f.originThreadId === sideB)).toBe(
              false,
            );
            expect(
              outreachAfterArchive.recentDeliveries.some((d) => d.originThreadId === sideB),
            ).toBe(false);
            expect(editionsAfterArchive.changes.some((c) => c.originThreadId === sideB)).toBe(
              false,
            );
            expect(hubAfterArchive.pending.some((p) => p.originChatId === sideB)).toBe(false);

            // 4. Read-time Activity UI filtering in PavraJournalService.subscribe:
            //    Re-inject an un-scrubbed forgotten CJK summary & an archived sideB change directly
            //    on disk to prove read-time projection STILL filters them AND fails closed on corrupt exclusions!
            yield* Effect.promise(async () => {
              await hb.update(binding.id, (cur) => ({
                ...cur,
                lastSummary: "Leaked 机密项目蓝鲸 summary",
              }));
              await editions.recordDecisionChange(ISO, "Leaked 机密项目蓝鲸 change");
              await editions.recordDecisionChange(ISO, "Leaked archived SideB change", {
                originThreadId: sideB,
              });
            });
            const projectedView = Option.getOrThrow(
              yield* Stream.runHead(journal.subscribe(opened.threadId)),
            );
            expect(projectedView.proactiveBudget?.heartbeatLastSummary).toBeNull();
            const projectedSummaries = (
              projectedView.proactiveBudget?.recentOutreachChanges ?? []
            ).map((c) => c.summary);
            expect(projectedSummaries.some((s) => s.includes("机密项目蓝鲸"))).toBe(false);
            expect(projectedSummaries.some((s) => s.includes("SideB"))).toBe(false);
            expect(projectedSummaries.some((s) => s.includes("Clean SideC edition entry"))).toBe(
              true,
            );

            // Corrupt exclusions.json -> fail-closed: hides BOTH heartbeatLastSummary and recentOutreachChanges!
            const exclFile = NodePath.join(
              stateDir,
              "pavra",
              "memory-state",
              binding.id,
              "exclusions.json",
            );
            const savedExcl = yield* Effect.promise(() =>
              NodeFSP.readFile(exclFile, "utf8").catch(() => null),
            );
            yield* Effect.promise(async () => {
              await hb.update(binding.id, (cur) => ({
                ...cur,
                lastSummary: "Healthy clean summary",
              }));
              await NodeFSP.mkdir(NodePath.dirname(exclFile), { recursive: true });
              await NodeFSP.writeFile(exclFile, "{corrupt-json");
            });
            const failClosedView = Option.getOrThrow(
              yield* Stream.runHead(journal.subscribe(opened.threadId)),
            );
            expect(failClosedView.proactiveBudget?.heartbeatLastSummary).toBeNull();
            expect(failClosedView.proactiveBudget?.recentOutreachChanges).toBeUndefined();
            yield* Effect.promise(async () => {
              if (savedExcl !== null) await NodeFSP.writeFile(exclFile, savedExcl);
              else await NodeFSP.rm(exclFile, { force: true });
            });

            // 5. 6h recentFindings side-chat isolation in PavraProactiveService.collectCandidates:
            //    Unnotified recentFindings from archived sideB & side-excluded sideA MUST be dropped,
            //    while clean active sideC finding is delivered!
            const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
            const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
            harness.threadMap.get(opened.threadId)!.latestUserAuthoredMessageAt =
              DateTime.makeUnsafe(nowMs - 30 * 60_000);
            yield* Effect.promise(async () => {
              await hb.write(binding.id, {
                version: 1,
                bindingId: binding.id,
                lastRunAt: nowIso,
                nextRunAt: nowIso,
                lastStatus: "actionable",
                intervalMinutes: 30,
                checklistCount: 1,
                lastSummary: null,
                recentFindings: [
                  {
                    fingerprint: sha256Hex("fp-iso-archived-b"),
                    category: "task",
                    urgency: "urgent",
                    title: "Archived SideB finding MUST NOT leak",
                    detail: "Archived SideB detail",
                    originThreadId: sideB,
                    firstSeenAt: nowIso,
                    lastSeenAt: nowIso,
                    lastNotifiedAt: null,
                  },
                  {
                    fingerprint: sha256Hex("fp-iso-excluded-a"),
                    category: "task",
                    urgency: "urgent",
                    title: "SideA alpha-token finding MUST NOT leak",
                    detail: "Mentions alpha-token from SideA",
                    originThreadId: sideA,
                    firstSeenAt: nowIso,
                    lastSeenAt: nowIso,
                    lastNotifiedAt: null,
                  },
                  {
                    fingerprint: sha256Hex("fp-iso-clean-c"),
                    category: "task",
                    urgency: "urgent",
                    title: "Clean SideC urgent alert",
                    detail: "SideC deploy approval pending",
                    originThreadId: sideC,
                    firstSeenAt: nowIso,
                    lastSeenAt: nowIso,
                    lastNotifiedAt: null,
                  },
                ],
              });
            });
            const proactiveLayer = Layer.effect(
              PavraProactiveService.PavraProactiveService,
              PavraProactiveService.make,
            ).pipe(
              Layer.provide(
                Layer.mergeAll(
                  harness.baseLayer,
                  assistantLayer,
                  Layer.succeed(PavraBackgroundRunner.PavraBackgroundRunner, {
                    resolveModel: () => Effect.succeed(null),
                    runStructuredJson: () =>
                      Effect.succeed({
                        ok: false as const,
                        reason: "model_unavailable" as const,
                      }),
                    runToolLoop: () =>
                      Effect.succeed({
                        ok: false as const,
                        reason: "model_unavailable" as const,
                      }),
                    getBudgetSnapshot: () => Effect.succeed({} as never),
                    cancelBinding: () => Effect.void,
                  }),
                ),
              ),
            );
            const proactiveRes = yield* Effect.gen(function* () {
              const proactive = yield* PavraProactiveService.PavraProactiveService;
              return yield* proactive.evaluateAndDeliver({ source: "scheduler", manual: true });
            }).pipe(Effect.provide(proactiveLayer));

            expect(proactiveRes.delivered).toBe(true);
            expect(proactiveRes.candidateCount).toBe(1);
            expect(harness.sentMessages.at(-1)?.text).toContain("Clean SideC urgent alert");
            expect(harness.sentMessages.at(-1)?.text).not.toContain("Archived SideB");
            expect(harness.sentMessages.at(-1)?.text).not.toContain("alpha-token");

            // Deleting sideC via PavraAssistant.updateWorkspace MUST prune sideC's new outreach
            // delivery & edition change across all 4 stores!
            const wsForDel = yield* Effect.promise(() =>
              assistantWorkspaceStore(stateDir).read(binding),
            );
            yield* assistant.updateWorkspace({
              threadId: opened.threadId,
              revision: wsForDel.revision,
              change: { action: "deleteChat", targetThreadId: sideC },
            });
            const [hbAfterDel, outreachAfterDel, editionsAfterDel] = yield* Effect.promise(() =>
              Promise.all([hb.read(binding.id), outreach.read(binding.id), editions.read()]),
            );
            expect(hbAfterDel.recentFindings.some((f) => f.originThreadId === sideC)).toBe(false);
            expect(outreachAfterDel.recentDeliveries.some((d) => d.originThreadId === sideC)).toBe(
              false,
            );
            expect(editionsAfterDel.changes.some((c) => c.originThreadId === sideC)).toBe(false);
          }).pipe(Effect.provide(fullLayer));
        }),
      ),
  );

  it.effect(
    "P1-2B: mid-flight Forget & side-chat archive abort both Heartbeat and Proactive Outreach LLM evaluations cleanly (cancellation + post-LLM fence)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const stateDir = yield* Effect.promise(() => makeTempStateDir("pavra-p12-midflight-"));
          yield* Effect.addFinalizer(() =>
            Effect.promise(() =>
              NodeFSP.rm(stateDir, { recursive: true, force: true }).catch(() => {}),
            ),
          );
          const providers = [makeProvider(INSTANCE_B, "antigravity", "gemini-2.5-pro")];
          const harness = makeFullTestHarness({
            stateDir,
            pavraAssistantModel: MODEL_B,
            providers,
          });

          // Controllable gate for in-flight LLM calls through real PavraBackgroundRunner.
          let enteredGate = yield* Deferred.make<void>();
          let releaseGate = yield* Deferred.make<string>();
          const fakeInstance = {
            enabled: true,
            instanceId: INSTANCE_B,
            driverKind: ProviderDriverKind.make("antigravity"),
            textGeneration: {
              generateBackgroundText: () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(enteredGate, undefined);
                  const text = yield* Deferred.await(releaseGate);
                  return { text };
                }),
            },
          };

          const runnerLayer = Layer.effect(
            PavraBackgroundRunner.PavraBackgroundRunner,
            PavraBackgroundRunner.make,
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                harness.baseLayer,
                ProviderInstallationGate.layer,
                Layer.succeed(ProviderInstanceRegistry, {
                  getInstance: (id: ProviderInstanceId) =>
                    Effect.succeed(id === INSTANCE_B ? (fakeInstance as never) : undefined),
                } as unknown as ProviderInstanceRegistry["Service"]),
              ),
            ),
          );
          const assistantLayer = Layer.effect(
            PavraAssistant.PavraAssistant,
            PavraAssistant.make,
          ).pipe(Layer.provide(harness.baseLayer));
          const proactiveLayer = Layer.effect(
            PavraProactiveService.PavraProactiveService,
            PavraProactiveService.make,
          ).pipe(Layer.provide(Layer.mergeAll(harness.baseLayer, assistantLayer, runnerLayer)));
          const heartbeatLayer = Layer.effect(
            PavraHeartbeatService.PavraHeartbeatService,
            PavraHeartbeatService.make,
          ).pipe(
            Layer.provide(
              Layer.mergeAll(harness.baseLayer, assistantLayer, runnerLayer, proactiveLayer),
            ),
          );
          const fullLayer = Layer.mergeAll(
            harness.baseLayer,
            assistantLayer,
            runnerLayer,
            proactiveLayer,
            heartbeatLayer,
          );

          yield* Effect.gen(function* () {
            const assistant = yield* PavraAssistant.PavraAssistant;
            const runner = yield* PavraBackgroundRunner.PavraBackgroundRunner;
            const heartbeat = yield* PavraHeartbeatService.PavraHeartbeatService;
            const proactive = yield* PavraProactiveService.PavraProactiveService;
            const opened = yield* assistant.request({ action: "open" });
            const binding = yield* assistant.resolve("personal");
            yield* TestClock.setTime(Date.parse(ISO));
            const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
            harness.threadMap.get(opened.threadId)!.latestUserAuthoredMessageAt =
              DateTime.makeUnsafe(nowMs - 30 * 60_000);

            // Seed HEARTBEAT.md checklist + active side chat with a goal reminder signal.
            const savedHb = yield* Effect.promise(() =>
              saveStandingIdentityFile({
                stateDir,
                binding,
                fileName: "HEARTBEAT.md",
                baseRevision: sha256Hex(""),
                content: "- [ ] Review active side-chat goals\n",
              }),
            );
            expect(savedHb.conflict).toBe(false);
            const sideTid = sideChatThreadId(UUID_1);
            const ws0 = yield* Effect.promise(() =>
              assistantWorkspaceStore(stateDir).read(binding),
            );
            yield* assistant.updateWorkspace({
              threadId: opened.threadId,
              revision: ws0.revision,
              change: { action: "newChat", id: UUID_1, title: "Tracked Side", spaceId: null },
            });
            const ws1 = yield* Effect.promise(() =>
              assistantWorkspaceStore(stateDir).read(binding),
            );
            yield* Effect.promise(() =>
              assistantWorkspaceStore(stateDir).write(binding, {
                ...ws1,
                revision: ws1.revision + 1,
                goals: [
                  {
                    id: UUID_2,
                    title: "Launch SecretOrbital",
                    detail: "Coordinate SecretOrbital rollout",
                    spaceId: null,
                    completed: false,
                    source: null,
                    updatedAt: ISO,
                    followUp: {
                      startAt: ISO,
                      threadId: sideTid,
                      nextAt: ISO,
                      repeat: "once",
                      timeZone: "UTC",
                      state: "due",
                    },
                  },
                ],
              }),
            );

            // Scenario 1: Heartbeat mid-flight post-LLM fence (silent exclusion epoch bump WITHOUT
            // cancelBinding) -> LLM finishes with SecretOrbital finding, fence MUST abort cleanly!
            const hbFiber = yield* Effect.forkChild(heartbeat.runNow(opened.threadId));
            yield* Deferred.await(enteredGate);
            const memStore = memoryVersionStore(stateDir);
            yield* Effect.promise(async () => {
              const m = await memStore.readManifestOrDefault(binding.id);
              await memStore.writeManifest({
                ...m,
                exclusionEpoch: (m.exclusionEpoch ?? 0) + 1,
              });
            });
            yield* Deferred.succeed(
              releaseGate,
              JSON.stringify({
                type: "final",
                result: {
                  status: "actionable",
                  summary: "SecretOrbital reminder is overdue",
                  findings: [
                    {
                      category: "reminder",
                      urgency: "urgent",
                      key: `goal-reminder:${UUID_2}`,
                      title: "Overdue SecretOrbital",
                      detail: "SecretOrbital is due now",
                      originThreadId: sideTid,
                    },
                  ],
                },
              }),
            );
            const hbRes1 = yield* Fiber.join(hbFiber);
            expect(hbRes1.status).toBe("skipped");
            expect(hbRes1.freshFindings).toEqual([]);
            expect(harness.sentMessages).toEqual([]);
            const hbFileExists = yield* Effect.promise(() =>
              NodeFSP.stat(heartbeatPaths(stateDir, binding.id).file)
                .then(() => true)
                .catch(() => false),
            );
            expect(hbFileExists).toBe(false);

            // Scenario 2: Proactive Outreach mid-flight side-chat archive triggers BOTH immediate
            // PavraBackgroundRunner cancellation via emitSideChatRetired AND post-LLM fence!
            enteredGate = yield* Deferred.make<void>();
            releaseGate = yield* Deferred.make<string>();
            const proFiber = yield* Effect.forkChild(
              proactive.evaluateAndDeliver({ source: "scheduler", manual: true }),
            );
            yield* Deferred.await(enteredGate);
            const wsBeforeArchive = yield* Effect.promise(() =>
              assistantWorkspaceStore(stateDir).read(binding),
            );
            yield* assistant.updateWorkspace({
              threadId: opened.threadId,
              revision: wsBeforeArchive.revision,
              change: {
                action: "chat",
                threadId: sideTid,
                title: "Tracked Side",
                spaceId: null,
                archived: true,
              },
            });
            const proRes = yield* Fiber.join(proFiber);
            expect(proRes.delivered).toBe(false);
            expect(harness.sentMessages).toEqual([]);

            // Scenario 3: Proactive Outreach mid-flight LLM-generated text matching live exclusion
            // MUST abort before sendToThread!
            const wsRestore = yield* Effect.promise(() =>
              assistantWorkspaceStore(stateDir).read(binding),
            );
            yield* assistant.updateWorkspace({
              threadId: opened.threadId,
              revision: wsRestore.revision,
              change: {
                action: "chat",
                threadId: sideTid,
                title: "Tracked Side",
                spaceId: null,
                archived: false,
              },
            });
            yield* Effect.promise(() =>
              memStore.writeExclusions({
                version: 1,
                bindingId: binding.id,
                exclusions: [
                  {
                    id: UUID_3,
                    scopeKey: `binding:${binding.id}`,
                    contentHash: fingerprintMemoryContent("ForbiddenBeacon99"),
                    normalizedV2: true,
                    createdAt: ISO,
                  },
                ],
              }),
            );
            enteredGate = yield* Deferred.make<void>();
            releaseGate = yield* Deferred.make<string>();
            const proFiber2 = yield* Effect.forkChild(
              proactive.evaluateAndDeliver({ source: "scheduler", manual: true }),
            );
            yield* Deferred.await(enteredGate);
            yield* Deferred.succeed(
              releaseGate,
              JSON.stringify({
                decision: "deliver",
                kind: "adhoc",
                urgent: true,
                summary: "Reminder mentions ForbiddenBeacon99 leaked by LLM",
                reason: "Urgent reminder",
                candidateFingerprints: [sha256Hex(`proactive:goal-due:${UUID_2}:${ISO}`)],
              }),
            );
            const proRes2 = yield* Fiber.join(proFiber2);
            expect(proRes2.delivered).toBe(false);
            expect(proRes2.outcome).toBe("skipped");
            expect(harness.sentMessages).toEqual([]);

            // Also confirm explicit cancelBinding cancels an active runner call immediately.
            enteredGate = yield* Deferred.make<void>();
            releaseGate = yield* Deferred.make<string>();
            const hbFiberCancel = yield* Effect.forkChild(heartbeat.runNow(opened.threadId));
            yield* Deferred.await(enteredGate);
            yield* runner.cancelBinding(binding.id);
            const hbCanceled = yield* Fiber.join(hbFiberCancel);
            expect(hbCanceled.status).toBe("paused");
            expect(hbCanceled.freshFindings).toEqual([]);
          }).pipe(Effect.provide(fullLayer));
        }),
      ),
  );

  it.effect(
    "P1-3: honors switched Main-Chat Provider B (when settings.pavraAssistantModel is disabled Provider A) in JournalWriter, Dreaming Stage 2/2b, journalSchedule fallback, updateWorkspace(newChat), executeIdea(space), and PavraSpaceService.buildProposal",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const stateDir = yield* Effect.promise(() => makeTempStateDir("pavra-p13-switch-"));
          yield* Effect.addFinalizer(() =>
            Effect.promise(() =>
              NodeFSP.rm(stateDir, { recursive: true, force: true }).catch(() => {}),
            ),
          );
          const providers = [
            // Provider A (settings default): DISABLED / unavailable!
            makeProvider(INSTANCE_A, "claudeAgent", "claude-sonnet-4-5", {
              enabled: false,
              status: "error",
            }),
            // Provider B (Main Chat switched): HEALTHY!
            makeProvider(INSTANCE_B, "antigravity", "gemini-2.5-pro", {
              enabled: true,
              status: "ready",
            }),
          ];
          const timelineByThread = new Map<ThreadId, readonly unknown[]>();
          const harness = makeFullTestHarness({
            stateDir,
            pavraAssistantModel: MODEL_A,
            providers,
            timelineByThread,
          });

          const digestCalls: Array<{
            readonly instanceId: ProviderInstanceId;
            readonly model: string;
            readonly prompt: string;
          }> = [];
          const bgCalls: Array<{
            readonly instanceId: ProviderInstanceId;
            readonly model: string;
          }> = [];

          const instanceA = {
            enabled: false,
            instanceId: INSTANCE_A,
            driverKind: ProviderDriverKind.make("claudeAgent"),
            textGeneration: {
              generateAssistantDigest: () => Effect.die("Disabled Provider A must never run"),
              generateBackgroundText: () => Effect.die("Disabled Provider A must never run"),
            },
          };
          const instanceB = {
            enabled: true,
            instanceId: INSTANCE_B,
            driverKind: ProviderDriverKind.make("antigravity"),
            textGeneration: {
              generateAssistantDigest: (input: {
                readonly modelSelection: ModelSelection;
                readonly prompt: string;
              }) =>
                Effect.sync(() => {
                  digestCalls.push({
                    instanceId: input.modelSelection.instanceId,
                    model: input.modelSelection.model,
                    prompt: input.prompt,
                  });
                  return {
                    entries: [
                      {
                        index: 0,
                        note: "User prefers concise release checklists on Mac",
                        headline: "preference|high|0.9|user",
                        update: "Concise release checklist update",
                        idea: "Build release checklist tracker",
                        reason: "prefers concise release checklists on Mac",
                      },
                    ],
                  };
                }),
              generateBackgroundText: (input: { readonly modelSelection: ModelSelection }) =>
                Effect.sync(() => {
                  bgCalls.push({
                    instanceId: input.modelSelection.instanceId,
                    model: input.modelSelection.model,
                  });
                  return {
                    text: JSON.stringify({
                      reflection: {
                        whatWorked: ["Concise release checklists on Mac."],
                        evolvingPatterns: [],
                      },
                      alignmentSynthesis: {
                        corePreferences: ["Prefers concise release checklists on Mac."],
                        boundaries: [],
                        activeThemes: [],
                        workingStyle: [],
                      },
                      relationships: [],
                      playbooks: [],
                    }),
                  };
                }),
            },
          };

          const registryLayer = Layer.succeed(ProviderInstanceRegistry, {
            getInstance: (id: ProviderInstanceId) =>
              Effect.succeed(
                id === INSTANCE_B
                  ? (instanceB as never)
                  : id === INSTANCE_A
                    ? (instanceA as never)
                    : undefined,
              ),
          } as unknown as ProviderInstanceRegistry["Service"]);

          const writerLayer = JournalWriter.layer.pipe(
            Layer.provide(Layer.mergeAll(harness.baseLayer, registryLayer)),
          );
          const runnerLayer = Layer.effect(
            PavraBackgroundRunner.PavraBackgroundRunner,
            PavraBackgroundRunner.make,
          ).pipe(
            Layer.provide(
              Layer.mergeAll(harness.baseLayer, ProviderInstallationGate.layer, registryLayer),
            ),
          );
          const assistantLayer = Layer.effect(
            PavraAssistant.PavraAssistant,
            PavraAssistant.make,
          ).pipe(Layer.provide(harness.baseLayer));
          const journalLayer = Layer.effect(
            PavraJournalService.PavraJournalService,
            PavraJournalService.make,
          ).pipe(Layer.provide(Layer.mergeAll(harness.baseLayer, assistantLayer, writerLayer)));
          const spaceLayer = PavraSpaceService.layer.pipe(
            Layer.provide(Layer.mergeAll(harness.baseLayer, assistantLayer, journalLayer)),
          );
          const memoryLayer = Layer.effect(
            PavraMemoryService.PavraMemoryService,
            PavraMemoryService.make,
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                harness.baseLayer,
                assistantLayer,
                journalLayer,
                spaceLayer,
                writerLayer,
                runnerLayer,
              ),
            ),
          );
          const fullLayer = Layer.mergeAll(
            harness.baseLayer,
            writerLayer,
            runnerLayer,
            assistantLayer,
            journalLayer,
            spaceLayer,
            memoryLayer,
          );

          yield* Effect.gen(function* () {
            const assistant = yield* PavraAssistant.PavraAssistant;
            const writer = yield* JournalWriter.JournalWriter;
            const journal = yield* PavraJournalService.PavraJournalService;
            const spaces = yield* PavraSpaceService.PavraSpaceService;
            const memory = yield* PavraMemoryService.PavraMemoryService;
            const opened = yield* assistant.request({ action: "open" });
            const binding = yield* assistant.resolve("personal");
            yield* TestClock.setTime(Date.parse(ISO));

            // Switch Main Chat's live thread modelSelection to healthy Provider B while
            // settings.pavraAssistantModel remains disabled Provider A!
            harness.threadMap.get(opened.threadId)!.modelSelection = MODEL_B;

            // 1. Direct JournalWriter check: fresh install (pavraAssistantModel = null) MUST return null!
            harness.setSettings({ pavraAssistantModel: null });
            const unconfiguredRes = yield* writer.write(
              binding.projectId,
              "Test unconfigured",
              binding.threadId,
            );
            expect(unconfiguredRes).toBeNull();
            expect(digestCalls).toHaveLength(0);

            // Restore disabled Provider A as settings.pavraAssistantModel -> passing mainThreadId
            // MUST resolve healthy Provider B!
            harness.setSettings({ pavraAssistantModel: MODEL_A });
            const switchedRes = yield* writer.write(
              binding.projectId,
              "Test switched provider B",
              binding.threadId,
            );
            expect(switchedRes).not.toBeNull();
            expect(digestCalls.at(-1)?.instanceId).toBe(INSTANCE_B);
            expect(digestCalls.at(-1)?.model).toBe("gemini-2.5-pro");

            // 2. Dreaming Stage 2 + Stage 2b Reflective Dreaming via PavraMemoryService ->
            //    passes binding.threadId and succeeds on Provider B!
            const baseTimeMs = DateTime.toEpochMillis(yield* DateTime.now) - 20 * 60_000;
            const mainThreadEntry = harness.threadMap.get(opened.threadId)!;
            mainThreadEntry.latestRunId = "run-dream-1";
            mainThreadEntry.latestUserAuthoredMessageAt = DateTime.makeUnsafe(baseTimeMs);
            mainThreadEntry.latestRunCompletedAt = DateTime.makeUnsafe(baseTimeMs + 5_000);
            timelineByThread.set(opened.threadId, [
              {
                position: 1,
                visibility: "local",
                sourceThreadId: opened.threadId,
                item: {
                  type: "user_message",
                  threadId: opened.threadId,
                  runId: "run-dream-1",
                  messageId: MessageId.make("m-dream-u1"),
                  text: "I prefer concise release checklists on Mac before every deploy.",
                  updatedAt: DateTime.makeUnsafe(baseTimeMs),
                  createdBy: "user",
                  streaming: false,
                },
              },
              {
                position: 2,
                visibility: "local",
                sourceThreadId: opened.threadId,
                item: {
                  type: "assistant_message",
                  threadId: opened.threadId,
                  runId: "run-dream-1",
                  messageId: MessageId.make("m-dream-a1"),
                  text: "Understood, I will keep your Mac release checklists concise.",
                  updatedAt: DateTime.makeUnsafe(baseTimeMs + 5_000),
                  createdBy: "agent",
                  streaming: false,
                  status: "completed",
                },
              },
            ]);
            const callsBeforeDream = digestCalls.length;
            const bgBeforeDream = bgCalls.length;
            yield* memory.tick;
            expect(digestCalls.length).toBeGreaterThan(callsBeforeDream);
            expect(digestCalls.at(-1)?.instanceId).toBe(INSTANCE_B);
            expect(bgCalls.length).toBeGreaterThan(bgBeforeDream);
            expect(bgCalls.at(-1)?.instanceId).toBe(INSTANCE_B);

            // 3. journalSchedule offline fallback (notes + editorial) passes binding.threadId
            //    and succeeds on Provider B!
            const callsBeforeSchedule = digestCalls.length;
            yield* journal.tick;
            expect(digestCalls.length).toBeGreaterThan(callsBeforeSchedule);
            expect(digestCalls.at(-1)?.instanceId).toBe(INSTANCE_B);

            // 4. updateWorkspace("newChat") inherits Provider B!
            const ws0 = yield* Effect.promise(() =>
              assistantWorkspaceStore(stateDir).read(binding),
            );
            yield* assistant.updateWorkspace({
              threadId: opened.threadId,
              revision: ws0.revision,
              change: {
                action: "newChat",
                id: UUID_1,
                title: "UI New Chat",
                spaceId: null,
              },
            });
            expect(harness.launchedInputs.at(-1)?.modelSelection).toEqual(MODEL_B);

            // 5. executeIdea("space") opens Space Editor inheriting Provider B!
            const convFile = conversationFile(stateDir, binding, opened.threadId);
            const curConv = yield* Effect.promise(() => convFile.read());
            const ideaId = sha256Hex("idea-space-p13");
            yield* Effect.promise(() =>
              convFile.write({
                ...curConv,
                sequence: curConv.sequence + 1,
                ideas: [
                  ...curConv.ideas,
                  {
                    id: ideaId,
                    title: "Release Tracker Space",
                    detail: "Track Mac release checks",
                    reason: "conversation",
                    source: {
                      kind: "message",
                      threadId: opened.threadId,
                      messageId: "m-dream-u1",
                    },
                    updatedAt: ISO,
                  },
                ],
              }),
            );
            const jView = Option.getOrThrow(
              yield* Stream.runHead(journal.subscribe(opened.threadId)),
            );
            yield* journal.update({
              threadId: opened.threadId,
              revision: jView.revision,
              change: { action: "executeIdea", itemId: ideaId, target: "space" },
            });
            expect(harness.launchedInputs.at(-1)?.modelSelection).toEqual(MODEL_B);

            // 6. PavraSpaceService.buildProposal creates Space + Space Editor inheriting Provider B!
            const propStore = spaceProposalsStore(stateDir);
            const { proposal: prop } = yield* Effect.promise(() =>
              propStore.propose(binding.id, {
                requestId: "req-prop-p13-space",
                originThreadId: opened.threadId,
                title: "Deploy Dashboard",
                description: "Interactive deploy dashboard",
                kind: "markdown",
                planPrompt: "Build a concise deploy checklist page",
                nowIso: ISO,
              }),
            );
            const built = yield* spaces.buildProposal({
              threadId: opened.threadId,
              proposalId: prop.proposalId,
            });
            expect(built.status).toBe("ready");
            expect(built.editorThreadId).toBeDefined();
            expect(harness.launchedInputs.at(-1)?.modelSelection).toEqual(MODEL_B);
          }).pipe(Effect.provide(fullLayer));
        }),
      ),
  );
});
