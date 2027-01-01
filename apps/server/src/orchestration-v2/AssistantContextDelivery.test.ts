import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import { assistantHome } from "../pavra/assistantHome.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { layerThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as CommandOutputRecorder from "../../testkit/CommandOutputRecorder.ts";
import * as ProviderTurnStartServiceTestkit from "../../testkit/ProviderTurnStartFixtures.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

type FakeTurnBehavior = "normal" | "promptDropped" | "compaction";

interface RecordedTurn {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly runOrdinal: number;
  readonly nativeThreadId: string | null;
  readonly text: string;
}

interface FakeAdapterController {
  readonly turns: Array<RecordedTurn>;
  readonly rollbacks: Array<{ readonly nativeThreadId: string | null }>;
  nextBehavior: FakeTurnBehavior;
}

const makeFakeAdapter = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  controller: FakeAdapterController,
): ProviderAdapter.ProviderAdapter["Service"] => {
  let nativeCounter = 0;
  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (openInput) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
        return {
          instanceId,
          driver,
          providerSessionId: openInput.providerSessionId,
          providerSession: {
            id: openInput.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: openInput.runtimePolicy.cwd ?? process.cwd(),
            model: openInput.modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            openedAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: (input) =>
            Effect.gen(function* () {
              if (
                input.existingProviderThread !== undefined &&
                !input.forceNewNativeThread &&
                input.existingProviderThread.nativeThreadRef !== null
              ) {
                return input.existingProviderThread;
              }
              const at = yield* DateTime.now;
              nativeCounter += 1;
              const nativeId = `native-${driver}-${nativeCounter}`;
              const thread: OrchestrationV2ProviderThread = {
                id:
                  input.existingProviderThread?.id ??
                  ProviderThreadId.make(`provider-thread:${driver}:${nativeCounter}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: openInput.providerSessionId,
                appThreadId: input.threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId, strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: at,
                updatedAt: at,
              };
              return thread;
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              const at = yield* DateTime.now;
              const behavior = controller.nextBehavior;
              controller.nextBehavior = "normal";
              controller.turns.push({
                driver,
                threadId: turnInput.threadId,
                runOrdinal: turnInput.runOrdinal,
                nativeThreadId: turnInput.providerThread.nativeThreadRef?.nativeId ?? null,
                text: turnInput.message.text,
              });
              const providerTurnId = ProviderTurnId.make(
                `turn:${driver}:${turnInput.threadId}:${turnInput.runOrdinal}`,
              );
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                threadId: turnInput.threadId,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: turnInput.providerThread.id,
                  nodeId: turnInput.rootNodeId,
                  runAttemptId: turnInput.attemptId,
                  nativeTurnRef: {
                    driver,
                    nativeId: `native-turn-${turnInput.runOrdinal}`,
                    strength: "strong",
                  },
                  ordinal: turnInput.providerTurnOrdinal,
                  status: "running",
                  startedAt: at,
                  completedAt: null,
                },
              });
              if (behavior === "compaction") {
                yield* Queue.offer(events, {
                  type: "turn_item.updated",
                  driver,
                  turnItem: {
                    id: TurnItemId.make(`compact:${turnInput.threadId}:${turnInput.runOrdinal}`),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId,
                    nativeItemRef: {
                      driver,
                      nativeId: `native-compact-${turnInput.runOrdinal}`,
                      strength: "strong",
                    },
                    parentItemId: null,
                    ordinal: 1,
                    type: "compaction",
                    driver,
                    status: "completed",
                    title: "Context compacted",
                    startedAt: at,
                    completedAt: at,
                    updatedAt: at,
                  },
                });
              }
              yield* Queue.offer(events, {
                type: "turn.terminal",
                driver,
                providerThreadId: turnInput.providerThread.id,
                providerTurnId,
                runOrdinal: turnInput.runOrdinal,
                status: behavior === "promptDropped" ? "interrupted" : "completed",
                failure: null,
                threadDisposition: "reusable",
                ...(behavior === "promptDropped" ? { promptDropped: true as const } : {}),
              });
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("readThreadSnapshot unused"),
          // Preserve the exact same nativeThreadRef on conversation rollback (P1-B attack surface).
          rollbackThread: ({ providerThread }) =>
            Effect.sync(() => {
              controller.rollbacks.push({
                nativeThreadId: providerThread.nativeThreadRef?.nativeId ?? null,
              });
              return {
                providerThread,
                turns: [],
                messages: [],
                runtimeRequests: [],
              };
            }),
          forkThread: () => Effect.die("forkThread unused"),
        };
      }),
  };
};

const makeDeliveryTestLayer = (
  adapters: ReadonlyArray<{
    readonly adapter: ProviderAdapter.ProviderAdapter["Service"];
    readonly modelSelection: ModelSelection;
  }>,
  assistantModel: ModelSelection,
) => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-assistant-context-delivery-",
  }).pipe(Layer.provide(NodeServices.layer));
  const layerSettings = ServerSettings.layerTest({
    promptSuggestionsEnabled: false,
    responseStreamingMode: "turn",
    pavraAssistantModel: assistantModel,
    providerInstances: Object.fromEntries(
      adapters.map(({ adapter }) => [
        adapter.instanceId,
        { driver: adapter.driver, enabled: true },
      ]),
    ),
  });
  const catalogProviders: ReadonlyArray<ServerProvider> = adapters.map(
    ({ adapter, modelSelection }) => ({
      instanceId: adapter.instanceId,
      driver: adapter.driver,
      enabled: true,
      installed: true,
      version: null,
      checkedAt: "2026-12-20T00:00:00.000Z",
      status: "ready",
      auth: { status: "authenticated" },
      models: [{ slug: modelSelection.model, name: "Test", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    }),
  );
  const layerProviderRegistry = Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(ProviderRegistry.ProviderRegistry, (empty) => ({
      ...empty,
      getProviders: Effect.succeed(catalogProviders),
      refresh: () => Effect.succeed(catalogProviders),
    })),
  ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
  const layerMcpProviderSessions = Layer.effect(
    McpProviderSessions.McpProviderSessions,
    Effect.map(McpProviderSessions.McpProviderSessions, (sessions) => ({
      ...sessions,
      set: () => Effect.void,
    })),
  ).pipe(Layer.provide(McpProviderSessions.layer));
  const layerWorkspaceFolders = WorkspaceFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(ProjectStore.layer, TaskFolderStore.layer, GitVcsDriver.layer)),
  );
  const layerRuntimePolicy = RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(layerWorkspaceFolders),
    Layer.provide(ProjectStore.layer),
  );
  const layerLeaves = Layer.mergeAll(
    ProviderAdapterRegistry.layerFromAdapters(adapters.map(({ adapter }) => adapter)).pipe(
      Layer.provide(Layer.merge(ProviderContinuationRequests.layer, layerMcpProviderSessions)),
    ),
    ProviderContinuationRequests.layer,
    layerRuntimePolicy,
    ProjectionStore.layer,
    CommandOutputRecorder.layer.pipe(
      Layer.provide(Layer.merge(RuntimeLayer.layerEventSink, ProjectionStore.layer)),
    ),
    TextGeneration.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ProviderInstanceRegistry.layerEmpty,
          Layer.effect(
            SourceControlProviderRegistry.SourceControlProviderRegistry,
            SourceControlProviderRegistry.makeWithProviders([]),
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer)),
                TestSourceControlHost.layer(),
              ),
            ),
          ),
          ProviderInstallationGate.layer,
          FetchHttpClient.layer,
        ),
      ),
    ),
    layerThreadWorktreeRestore,
  );
  return Layer.mergeAll(
    RuntimeLayer.layerCore,
    RuntimeLayer.layerEventSink,
    ProjectStore.layer,
    EffectOutbox.layer,
    PreviewAgentActivity.layer,
    ThreadCommandExecutor.layer,
    WorktreeSetupTracker.layer,
  ).pipe(
    Layer.provideMerge(layerLeaves),
    Layer.provide(
      CheckpointStore.layer.pipe(
        Layer.provide(VcsDriverRegistry.layer),
        Layer.provide(VcsProcess.layer),
      ),
    ),
    Layer.provide(
      Layer.succeed(
        ProjectSetupScriptRunner.ProjectSetupScriptRunner,
        ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
          runForThread: () => Effect.succeed({ status: "no-script" as const }),
        }),
      ),
    ),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(
      Layer.mergeAll(
        ProviderInstanceRegistry.layerEmpty,
        layerProviderRegistry,
        layerMcpProviderSessions,
        McpSessionRegistryTestkit.layer,
        AgentSourceControlEnvironment.layerNone,
        layerSettings,
      ),
    ),
    Layer.provideMerge(layerConfig),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

const setupPersonalAssistantThread = (modelSelection: ModelSelection) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const home = assistantHome(config.stateDir, "personal");
    const binding = yield* Effect.promise(() => home.initialize());
    const workspaceRoot = home.directory(binding);
    const createdAt = "2026-12-20T00:00:00.000Z";
    yield* projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${binding.projectId}`),
      aggregateKind: "project",
      aggregateId: binding.projectId,
      occurredAt: createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: ProjectId.make(binding.projectId),
        title: "Personal Assistant",
        workspaceRoot,
        defaultModelSelection: modelSelection,
        scripts: [],
        createdAt,
        updatedAt: createdAt,
      },
    });
    yield* orchestrator
      .dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-pavra-personal"),
        createdBy: "user",
        creationSource: "server",
        threadId: binding.threadId,
        projectId: ProjectId.make(binding.projectId),
        title: "Pavra",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      })
      .pipe(Effect.provideService(Orchestrator.AllowPavraThreadCreate, true));
    yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
    return { binding, workspaceRoot };
  });

const dispatchAndDrain = (
  threadId: ThreadId,
  modelSelection: ModelSelection,
  id: string,
  text: string,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const messageId = MessageId.make(`msg-${id}`);
    const dispatched = yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`cmd-${id}`),
      createdBy: "user",
      creationSource: "web",
      threadId,
      messageId,
      text,
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
    });
    yield* orchestrator.streamDomainEventsFrom(dispatched.sequence).pipe(
      Stream.filter(
        (event) =>
          event.type === "run.updated" &&
          event.threadId === threadId &&
          event.payload.userMessageId === messageId &&
          (event.payload.status === "completed" ||
            event.payload.status === "interrupted" ||
            event.payload.status === "failed" ||
            event.payload.status === "cancelled"),
      ),
      Stream.runHead,
    );
    yield* worker.drain();
  });

describe("AssistantContextDelivery integration", () => {
  it.effect(
    "delivers full -> empty -> memory delta -> dropped-prompt full -> rollback full -> compaction full -> thread delete purge",
    () => {
      const codexInstanceId = ProviderInstanceId.make("codex");
      const codexDriver = ProviderDriverKind.make("codex");
      const modelSelection: ModelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };
      const controller: FakeAdapterController = {
        turns: [],
        rollbacks: [],
        nextBehavior: "normal",
      };
      const layer = makeDeliveryTestLayer(
        [{ adapter: makeFakeAdapter(codexInstanceId, codexDriver, controller), modelSelection }],
        modelSelection,
      );

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const { binding, workspaceRoot } = yield* setupPersonalAssistantThread(modelSelection);

        // Turn 1: full Pavra context delivered alongside user prompt.
        yield* dispatchAndDrain(binding.threadId, modelSelection, "t1", "Turn 1 hello");
        assert.equal(controller.turns.length, 1);
        const turn1 = controller.turns[0]!;
        assert.include(turn1.text, "You are Pavra's personal assistant.");
        assert.include(turn1.text, "Do not claim a change until it succeeds.");
        assert.isTrue(turn1.text.endsWith("Turn 1 hello"));
        const nativeThreadId = turn1.nativeThreadId;
        assert.isNotNull(nativeThreadId);

        // Turn 2: unchanged state delivers 0 B of Pavra context (exact user prompt only).
        yield* dispatchAndDrain(binding.threadId, modelSelection, "t2", "Turn 2 same state");
        assert.equal(controller.turns.length, 2);
        const turn2 = controller.turns[1]!;
        assert.equal(turn2.nativeThreadId, nativeThreadId);
        assert.equal(turn2.text, "Turn 2 same state");

        // Turn 3: editing MEMORY.md delivers compact delta (< 500 B), not full context.
        const memoryPath = path.join(workspaceRoot, "MEMORY.md");
        const existingMemory = yield* fs.readFileString(memoryPath);
        yield* fs.writeFileString(memoryPath, `${existingMemory}\n- Prefers concise diffs\n`);
        yield* dispatchAndDrain(binding.threadId, modelSelection, "t3", "Turn 3 after memory edit");
        assert.equal(controller.turns.length, 3);
        const turn3 = controller.turns[2]!;
        assert.equal(turn3.nativeThreadId, nativeThreadId);
        assert.include(turn3.text, "[Updated Pavra context]");
        assert.include(turn3.text, "Prefers concise diffs");
        assert.notInclude(turn3.text, "You are Pavra's personal assistant.");
        assert.isTrue(turn3.text.endsWith("Turn 3 after memory edit"));
        const deltaPrefixBytes = Buffer.byteLength(
          turn3.text.slice(0, turn3.text.length - "Turn 3 after memory edit".length),
        );
        assert.isBelow(deltaPrefixBytes, 500);

        // Turn 4: provider emits promptDropped: true -> Turn 5 MUST resend full context (P1-A).
        controller.nextBehavior = "promptDropped";
        yield* dispatchAndDrain(binding.threadId, modelSelection, "t4", "Turn 4 dropped");
        assert.equal(controller.turns.length, 4);
        assert.equal(controller.turns[3]!.text, "Turn 4 dropped");

        yield* dispatchAndDrain(binding.threadId, modelSelection, "t5", "Turn 5 retry after drop");
        assert.equal(controller.turns.length, 5);
        const turn5 = controller.turns[4]!;
        assert.equal(turn5.nativeThreadId, nativeThreadId);
        assert.include(turn5.text, "You are Pavra's personal assistant.");
        assert.include(turn5.text, "Prefers concise diffs");
        assert.isTrue(turn5.text.endsWith("Turn 5 retry after drop"));

        // Turn 6: unchanged steady turn returns to 0 B after recovery.
        yield* dispatchAndDrain(binding.threadId, modelSelection, "t6", "Turn 6 steady");
        assert.equal(controller.turns.length, 6);
        assert.equal(controller.turns[5]!.text, "Turn 6 steady");

        // Rollback in-place (preserving identical nativeThreadId) MUST force full resend (P1-B).
        const beforeRollback = yield* orchestrator.getThreadProjection(binding.threadId);
        const turn5Run = beforeRollback.runs.find((run) => run.userMessageId === "msg-t5")!;
        const turn5Checkpoint = beforeRollback.checkpoints.find(
          (checkpoint) => checkpoint.runId === turn5Run.id,
        )!;
        assert.isDefined(turn5Checkpoint);
        yield* orchestrator.dispatch({
          type: "checkpoint.rollback",
          commandId: CommandId.make("cmd-rollback-turn5"),
          threadId: binding.threadId,
          checkpointId: turn5Checkpoint.id,
          scopeId: turn5Checkpoint.scopeId,
          restoreFiles: false,
        });
        yield* worker.drain();
        const afterRollback = yield* orchestrator.getThreadProjection(binding.threadId);
        assert.isNull(afterRollback.thread.rollbackFailure);
        assert.equal(controller.rollbacks.length, 1);
        assert.equal(controller.rollbacks[0]!.nativeThreadId, nativeThreadId);
        assert.isAbove(afterRollback.runs.filter((run) => run.status === "rolled_back").length, 0);

        yield* dispatchAndDrain(binding.threadId, modelSelection, "t7", "Turn 7 after rollback");
        assert.equal(controller.turns.length, 7);
        const turn7 = controller.turns[6]!;
        assert.equal(turn7.nativeThreadId, nativeThreadId);
        assert.include(turn7.text, "You are Pavra's personal assistant.");
        assert.isTrue(turn7.text.endsWith("Turn 7 after rollback"));

        // Compaction turn item emitted on Turn 8 -> Turn 9 MUST resend full context.
        controller.nextBehavior = "compaction";
        yield* dispatchAndDrain(binding.threadId, modelSelection, "t8", "Turn 8 compacts");
        assert.equal(controller.turns.length, 8);
        assert.equal(controller.turns[7]!.text, "Turn 8 compacts");

        yield* dispatchAndDrain(binding.threadId, modelSelection, "t9", "Turn 9 after compaction");
        assert.equal(controller.turns.length, 9);
        const turn9 = controller.turns[8]!;
        assert.equal(turn9.nativeThreadId, nativeThreadId);
        assert.include(turn9.text, "You are Pavra's personal assistant.");
        assert.isTrue(turn9.text.endsWith("Turn 9 after compaction"));

        // Thread deletion purges content and invalidates tracker cleanly (P3-10).
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("cmd-delete-pavra"),
          threadId: binding.threadId,
        });
        yield* worker.drain();
        assert.isNull(yield* orchestrator.getThreadShell(binding.threadId));
      }).pipe(Effect.provide(layer), Effect.scoped);
    },
  );

  it.effect(
    "forces a periodic full context refresh every 8 turns for drivers without explicit compaction events (P2-4)",
    () => {
      const cursorInstanceId = ProviderInstanceId.make("cursor");
      const cursorDriver = ProviderDriverKind.make("cursor");
      const modelSelection: ModelSelection = { instanceId: cursorInstanceId, model: "composer-1" };
      const controller: FakeAdapterController = {
        turns: [],
        rollbacks: [],
        nextBehavior: "normal",
      };
      const layer = makeDeliveryTestLayer(
        [{ adapter: makeFakeAdapter(cursorInstanceId, cursorDriver, controller), modelSelection }],
        modelSelection,
      );

      return Effect.gen(function* () {
        const { binding } = yield* setupPersonalAssistantThread(modelSelection);

        for (let turn = 1; turn <= 10; turn += 1) {
          yield* dispatchAndDrain(
            binding.threadId,
            modelSelection,
            `cursor-${turn}`,
            `Cursor turn ${turn}`,
          );
        }

        assert.equal(controller.turns.length, 10);
        // Turn 1: full context.
        assert.include(controller.turns[0]!.text, "You are Pavra's personal assistant.");
        // Turns 2..8: unchanged 0 B delivery.
        for (let index = 1; index <= 7; index += 1) {
          assert.equal(controller.turns[index]!.text, `Cursor turn ${index + 1}`);
        }
        // Turn 9 (8 turns since full delivery on Turn 1): periodic full refresh fires.
        assert.include(controller.turns[8]!.text, "You are Pavra's personal assistant.");
        assert.isTrue(controller.turns[8]!.text.endsWith("Cursor turn 9"));
        // Turn 10: resets back to 0 B delivery.
        assert.equal(controller.turns[9]!.text, "Cursor turn 10");
      }).pipe(Effect.provide(layer), Effect.scoped);
    },
  );

  it.effect(
    "invalidates assistantContextTracker and re-delivers full fresh standing context on cross-provider switch",
    () => {
      const codexInstanceId = ProviderInstanceId.make("codex");
      const codexDriver = ProviderDriverKind.make("codex");
      const codexModel: ModelSelection = { instanceId: codexInstanceId, model: "gpt-5" };
      const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      const claudeModel: ModelSelection = { instanceId: claudeInstanceId, model: "claude-opus-4" };
      const controller: FakeAdapterController = {
        turns: [],
        rollbacks: [],
        nextBehavior: "normal",
      };
      const layer = makeDeliveryTestLayer(
        [
          {
            adapter: makeFakeAdapter(codexInstanceId, codexDriver, controller),
            modelSelection: codexModel,
          },
          {
            adapter: makeFakeAdapter(claudeInstanceId, claudeDriver, controller),
            modelSelection: claudeModel,
          },
        ],
        codexModel,
      );

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { binding, workspaceRoot } = yield* setupPersonalAssistantThread(codexModel);
        const memoryPath = path.join(workspaceRoot, "MEMORY.md");
        const existingMemory = yield* fs.readFileString(memoryPath);
        yield* fs.writeFileString(
          memoryPath,
          `${existingMemory}\n- Cross-provider anchor: prefers dark mode\n`,
        );

        // Turn 1 on Codex receives full standing context.
        yield* dispatchAndDrain(binding.threadId, codexModel, "switch-1", "Hello Codex");
        assert.equal(controller.turns.length, 1);
        assert.equal(controller.turns[0]!.driver, codexDriver);
        assert.include(controller.turns[0]!.text, "You are Pavra's personal assistant.");
        assert.include(controller.turns[0]!.text, "Cross-provider anchor: prefers dark mode");

        // Turn 2 on Codex steady-state delivers 0 B overhead.
        yield* dispatchAndDrain(binding.threadId, codexModel, "switch-2", "Second turn on Codex");
        assert.equal(controller.turns.length, 2);
        assert.equal(controller.turns[1]!.text, "Second turn on Codex");

        // Switch thread provider to Claude on the exact same Personal Assistant thread.
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("cmd-switch-to-claude"),
          threadId: binding.threadId,
          modelSelection: claudeModel,
        });
        // Turn 3 on Claude MUST receive full standing context (zero amnesia after provider switch).
        yield* dispatchAndDrain(binding.threadId, claudeModel, "switch-3", "Continue on Claude");
        assert.equal(controller.turns.length, 3);
        const claudeTurn = controller.turns[2]!;
        assert.equal(claudeTurn.driver, claudeDriver);
        assert.include(claudeTurn.text, "You are Pavra's personal assistant.");
        assert.include(claudeTurn.text, "Cross-provider anchor: prefers dark mode");
        assert.isTrue(claudeTurn.text.endsWith("Continue on Claude"));

        // Verify thread identity and workspace root stayed intact across the switch.
        const projection = yield* orchestrator.getThreadProjection(binding.threadId);
        assert.equal(projection.thread.id, binding.threadId);
        assert.equal(projection.thread.projectId, binding.projectId);
        assert.deepEqual(projection.thread.modelSelection, claudeModel);
        assert.isTrue(path.isAbsolute(memoryPath));

        // Turn 4 on Claude steady-state returns to 0 B overhead.
        yield* dispatchAndDrain(binding.threadId, claudeModel, "switch-4", "Steady Claude turn");
        assert.equal(controller.turns.length, 4);
        assert.equal(controller.turns[3]!.text, "Steady Claude turn");
      }).pipe(Effect.provide(layer), Effect.scoped);
    },
  );
});
