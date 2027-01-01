import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_ASSISTANT_THREAD_PREFIX,
  PAVRA_WORKER_THREAD_PREFIX,
} from "@t3tools/contracts/pavraAssistant";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentThemeService from "../environmentTheme.ts";
import * as HomeWidgets from "../homeWidgets.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerConnections from "../issue/IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  isPavraToolDeniedForScope,
  PAVRA_AGENT_ALLOWED_TOOLS,
  PAVRA_BLOCKED_ORCHESTRATION_TOOLS,
  PAVRA_CHAT_TOOL_NAME,
  PAVRA_MEMORY_TOOL_NAME,
  PAVRA_TASK_TOOL_NAME,
  PAVRA_WORKER_ALLOWED_TOOLS,
} from "../mcp/pavraPolicy.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import { assistantHome } from "../pavra/assistantHome.ts";
import {
  AssistantContextDeliveryTracker,
  assistantTurnContext,
  assistantTurnContextDelivery,
} from "../pavra/turnContext.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as PendingSettleScripts from "../orchestration-v2/PendingSettleScripts.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DesktopBrowserChannel from "../preview/DesktopBrowserChannel.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../pullRequest/PullRequestReadCache.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkflowForge from "../workflows/WorkflowForge.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import * as DocumentText from "./DocumentText.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import budget from "./agentContextBudget.json" with { type: "json" };

const layerOfflineHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
  ),
);

const layerEmptyProviderInstanceRegistry = Layer.succeed(
  ProviderInstanceRegistry.ProviderInstanceRegistry,
  {
    getInstance: () => Effect.undefined,
    listInstances: Effect.succeed([]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
  },
);

const layerHostPowerMonitor = Layer.succeed(
  HostPowerMonitor.HostPowerMonitor,
  HostPowerMonitor.HostPowerMonitor.of({
    snapshot: Effect.succeed({
      source: "unknown",
      idle: "unknown",
      idleSeconds: null,
      locked: "unknown",
      suspended: false,
      onBattery: "unknown",
      lowPowerMode: "unknown",
      thermalState: "unknown",
      stale: true,
      updatedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
    }),
    report: () => Effect.void,
    streamChanges: Stream.empty,
  }),
);

const layerCloudManagedEndpointRuntime = Layer.succeed(
  CloudManagedEndpointRuntime.CloudManagedEndpointRuntime,
  CloudManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
    applyConfig: () => Effect.succeed({ status: "disabled" }),
    inspectConnector: Effect.succeed(null),
    readinessChanged: Stream.empty,
    recoveryRequests: Stream.empty,
    requestRecovery: () => Effect.void,
    restartConnector: () => Effect.succeed(false),
    tunnelConnected: Stream.empty,
    tunnelWanted: Stream.empty,
    withLinkStateLock: (effect) => effect,
  }),
);

const layerRoot = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  layerOfflineHttpClient,
  FeatureFlags.layer,
  ManagedPolicy.layerTest(),
  ServerSettings.layerTest(),
  ModelManifest.layerTest,
  ProviderRegistry.layerEmpty,
  layerEmptyProviderInstanceRegistry,
  ProviderInstallationGate.layer,
  ThreadViewers.layer,
  MilestoneHub.layer,
  WorktreeSetupTracker.layer,
  PortScanner.layerTest,
  McpProviderSessions.layer,
  McpSessionRegistryTestkit.layer,
  NativeTelemetryClient.layerTest(),
  layerCloudManagedEndpointRuntime,
  Layer.succeed(WorkflowForge.WorkflowForge, WorkflowForge.unavailable),
);

const layerBase = Layer.mergeAll(
  ProcessRunner.layer,
  SqlitePersistence.layerMemory,
  BackgroundPolicy.layer.pipe(Layer.provide(layerHostPowerMonitor)),
  SecretResolverCore.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-context-budget-" }),
).pipe(Layer.provideMerge(layerRoot));

const layerSecrets = Layer.mergeAll(
  ServerSecretStore.layer,
  VcsProcess.layer,
  WorkspacePaths.layer,
  T3ProjectFileLoader.layer,
).pipe(Layer.provideMerge(layerBase));

const layerIdentityAndStores = Layer.mergeAll(
  ServerEnvironment.layer,
  AssetSigner.layer,
  AnalyticsService.layer,
  DocumentText.layer,
  EnvironmentThemeService.layer,
  HomeWidgets.layer,
  HostResources.layer,
  ProjectStore.layer,
  ProjectionStoreV2.layer,
  PendingSettleScripts.layer,
  ThreadSearch.layer,
  PreviewManager.layer,
  PreviewBrowser.layer,
  PreviewAutomationBroker.layer,
  DesktopBrowserChannel.layer,
  PreviewAgentActivity.layer,
  VcsProjectConfig.layer,
  TaskFolderStore.layer,
  LayoutCommandApprovals.layer,
  SourceControlRateLimit.layer,
  PullRequestFilesViewed.layer,
  PullRequestReadCache.layer,
  PullRequestReviewGuides.layer,
  IssueTrackerBindings.layer,
  ProjectFaviconResolver.layer,
  RepositoryIdentityResolver.layer,
).pipe(Layer.provideMerge(layerSecrets));

const layerVcs = Layer.mergeAll(
  ServerBrowser.layer,
  GitVcsDriver.layer,
  VcsDriverRegistry.layer,
  Layer.effect(DeviceService.DeviceService, DeviceService.makeWithHosts(new Map())),
  Layer.effect(
    TerminalManager.TerminalManager,
    Effect.flatMap(ServerConfig.ServerConfig, (config) =>
      TerminalManager.makeWithOptions({
        logsDir: config.terminalLogsDir,
        ptyAdapter: { spawn: () => Effect.die("unused pty") },
      }),
    ),
  ),
).pipe(Layer.provideMerge(layerIdentityAndStores));

const layerSourceControlDrivers = Layer.mergeAll(
  SourceControlBuiltInDrivers.layer,
  ServerSourceControlHost.layer,
  CheckpointStore.layer,
  WorkspaceFolders.layer,
).pipe(Layer.provideMerge(layerVcs));

const layerSourceControl = Layer.mergeAll(
  SourceControlProviderRegistry.layer,
  PullRequestProviderRegistry.layer,
  IssueTrackerRegistry.layer,
  ProjectEnrichmentService.layer,
).pipe(Layer.provideMerge(layerSourceControlDrivers));

const layerRepos = Layer.mergeAll(
  SourceControlRepositoryService.layer,
  IssueTrackerConnections.layer,
  TextGeneration.layer,
).pipe(Layer.provideMerge(layerSourceControl));

const layerProjectsAndGit = Layer.mergeAll(
  ProjectCloneTracker.layer,
  RuntimeLayer.layerProjectSetupScriptRunner,
).pipe(Layer.provideMerge(layerRepos));

const layerGitAndProjectService = RuntimeLayer.layerProjectService.pipe(
  Layer.provideMerge(layerProjectsAndGit),
);

const layerPullRequestsAndIssues = Layer.mergeAll(
  PullRequestService.layer,
  IssueService.layer,
).pipe(Layer.provideMerge(layerGitAndProjectService));

const layerGit = Layer.mergeAll(GitManager.layer, PullRequestReviewGuideService.layer).pipe(
  Layer.provideMerge(layerPullRequestsAndIssues),
);

const layerGitWorkflow = GitWorkflowService.layer.pipe(Layer.provideMerge(layerGit));

const layerVcsStatusAndTasks = Layer.mergeAll(
  VcsStatusBroadcaster.layer.pipe(Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy)),
  TaskFolders.layer,
).pipe(Layer.provideMerge(layerGitWorkflow));

const layerRuntime = RuntimeLayer.layerProduction.pipe(Layer.provideMerge(layerVcsStatusAndTasks));

const layerPeerCore = Layer.mergeAll(PeerLinks.layer, HandoffGit.layer).pipe(
  Layer.provideMerge(layerRuntime),
);

const layerPeerClients = PeerMcpClient.layer.pipe(Layer.provideMerge(layerPeerCore));

const layerPeerForwarding = PeerForwarding.layer.pipe(Layer.provideMerge(layerPeerClients));

const layerPeersAndHandoff = Layer.mergeAll(
  PeerLinkRequests.layer,
  RemoteDelegation.layer,
  ThreadHandoff.layer,
  HandoffImport.layer,
  ThreadIssueService.layer,
).pipe(Layer.provideMerge(layerPeerForwarding));

const layerAdvertisedTools = McpHttpServer.layerTools.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(PullRequestSyncReactor.layer),
  Layer.provide(layerPeersAndHandoff),
);

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

const claudeSystemAppend = () => {
  const { systemPrompt } = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "context-budget",
    resume: false,
    cwd: null,
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
  });
  return typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
};

const codexAdditionalContext = () =>
  Object.values(
    buildCodexAdditionalContext(
      { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
      { browser: true, device: true },
    ),
  )
    .map((entry) => entry.value)
    .join("");

it.layer(layerAdvertisedTools)("AgentContextBudget", (it) => {
  // Claude Code loads these tools up front instead of behind ToolSearch, outside this budget.
  it.effect(
    "only t3_background_wait, request_secret, and send_to_user ask Claude Code to load them up front",
    () =>
      Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;
        const alwaysLoad = mcp.tools
          .filter(({ tool }) => tool._meta?.["anthropic/alwaysLoad"] !== undefined)
          .map(({ tool }) => [tool.name, tool._meta]);
        expect(alwaysLoad).toEqual([
          ["t3_background_wait", { "anthropic/alwaysLoad": true }],
          ["request_secret", { "anthropic/alwaysLoad": true }],
          ["send_to_user", { "anthropic/alwaysLoad": true }],
        ]);
      }),
  );

  // CI rejects a PR that raises any value above main's agentContextBudget.json, so growth
  // needs the agent-context-increase label. Lower the values when the text shrinks.
  it.effect("agent context matches the committed budget", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const measured = {
        claudeSystemAppendBytes: utf8Bytes(claudeSystemAppend()),
        codexAdditionalContextBytes: utf8Bytes(codexAdditionalContext()),
        // The model sees these fields. outputSchema and annotations are protocol metadata.
        mcpToolListJsonBytes: utf8Bytes(
          JSON.stringify(
            mcp.tools
              // No agent in a thread is offered these, so they cost no agent any context.
              .filter(({ annotations }) => {
                const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
                return (
                  enabledWhen !== McpInvocationContext.hiddenFromThreads &&
                  enabledWhen !== McpInvocationContext.pavraAgentThreadsOnly &&
                  enabledWhen !== McpInvocationContext.pavraPersonalThreadsOnly &&
                  enabledWhen !== McpInvocationContext.linkedCallersOnly
                );
              })
              .map(({ tool }) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
              })),
          ),
        ),
      };

      expect(
        measured,
        "Set agentContextBudget.json to the measured values. Before you cut text to fit, run the evals that cover it (evals/README.md).",
      ).toEqual(budget);
    }),
  );

  // Guardrail for Pavra Personal Assistant & Worker context restraint so future edits cannot
  // silently leak coding/orchestration tools or re-bloat system prompts / turn context.
  it.effect(
    "enforces strict Pavra Personal Assistant context budget and Worker MCP orchestration isolation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const mcp = yield* McpServer.McpServer;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const makeBudgetScope = (
            threadId: ThreadId,
            options?: { readonly pavraWorker?: boolean },
          ): McpInvocationContext.McpInvocationScope => ({
            environmentId: EnvironmentId.make("environment:pavra-budget"),
            requestNamespace: `session:${threadId}`,
            thread: {
              threadId,
              providerSessionId: `session:${threadId}`,
              providerInstanceId: ProviderInstanceId.make("codex"),
              subagent: false,
              ...(options?.pavraWorker === true ? { pavraWorker: true } : {}),
            },
            client: undefined,
            capabilities: new Set([
              "preview",
              "orchestration",
              "worktree",
              "device",
              "pull-requests",
              "issues",
              "background-wait",
            ]),
            issuedAt: 1,
          });
          const personalScope = makeBudgetScope(
            ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}budget`),
          );
          const workerScopes: ReadonlyArray<McpInvocationContext.McpInvocationScope> = [
            makeBudgetScope(ThreadId.make(`${PAVRA_WORKER_THREAD_PREFIX}budget`)),
            makeBudgetScope(ThreadId.make("thread:ordinary-worker-meta-budget"), {
              pavraWorker: true,
            }),
          ];
          const enabledWhenClient = {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "t3-code", version: "0.0.0" },
          } as const;

          const isVisibleForScope = (
            entry: (typeof mcp.tools)[number],
            scope: McpInvocationContext.McpInvocationScope,
          ): Effect.Effect<boolean> => {
            if (isPavraToolDeniedForScope(scope, entry.tool.name)) return Effect.succeed(false);
            const enabledWhen = Context.getOrUndefined(entry.annotations, McpSchema.EnabledWhen);
            if (enabledWhen === undefined) return Effect.succeed(true);
            return Effect.sync(() => enabledWhen(enabledWhenClient)).pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            );
          };

          const personalVisible = yield* Effect.filter(mcp.tools, (entry) =>
            isVisibleForScope(entry, personalScope),
          );
          const personalNames = personalVisible.map(({ tool }) => tool.name);
          for (const name of personalNames) {
            expect(PAVRA_AGENT_ALLOWED_TOOLS.has(name), name).toBe(true);
          }
          for (const blocked of [
            ...PAVRA_BLOCKED_ORCHESTRATION_TOOLS,
            "preview_status",
            "device_open",
            "pull_request_list",
            "issue_list",
          ]) {
            expect(personalNames).not.toContain(blocked);
          }
          const pavraPersonalToolListJsonBytes = utf8Bytes(
            JSON.stringify(
              personalVisible.map(({ tool }) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
              })),
            ),
          );
          expect(pavraPersonalToolListJsonBytes).toBeLessThanOrEqual(12_000);

          const pavraMemoryTool = personalVisible.find(
            ({ tool }) => tool.name === PAVRA_MEMORY_TOOL_NAME,
          )?.tool;
          expect(pavraMemoryTool).toBeDefined();
          const pavraMemorySchemaBytes = utf8Bytes(
            JSON.stringify({
              name: pavraMemoryTool?.name,
              description: pavraMemoryTool?.description,
              inputSchema: pavraMemoryTool?.inputSchema,
            }),
          );
          expect(pavraMemorySchemaBytes).toBeLessThanOrEqual(1_200);
          const pavraMemorySchema = pavraMemoryTool?.inputSchema as {
            readonly properties?: Record<string, unknown>;
          };
          const memoryActionSchema = pavraMemorySchema?.properties?.action as
            | {
                readonly enum?: ReadonlyArray<unknown>;
                readonly anyOf?: ReadonlyArray<{
                  readonly const?: unknown;
                  readonly enum?: ReadonlyArray<unknown>;
                }>;
              }
            | undefined;
          const memoryActionValues = [
            ...(memoryActionSchema?.enum ?? []),
            ...(memoryActionSchema?.anyOf ?? []).flatMap((branch) => [
              ...(branch.const !== undefined ? [branch.const] : []),
              ...(branch.enum ?? []),
            ]),
          ];
          expect(memoryActionValues).toContain("search");
          expect(memoryActionValues).toContain("get");
          expect(memoryActionValues).toContain("explain");

          const pavraChatTool = personalVisible.find(
            ({ tool }) => tool.name === PAVRA_CHAT_TOOL_NAME,
          )?.tool;
          expect(pavraChatTool).toBeDefined();
          const pavraChatSchemaBytes = utf8Bytes(
            JSON.stringify({
              name: pavraChatTool?.name,
              description: pavraChatTool?.description,
              inputSchema: pavraChatTool?.inputSchema,
            }),
          );
          expect(pavraChatSchemaBytes).toBeLessThanOrEqual(1_000);
          const pavraChatSchema = pavraChatTool?.inputSchema as {
            readonly properties?: Record<string, unknown>;
          };
          const chatActionSchema = pavraChatSchema?.properties?.action as
            | {
                readonly enum?: ReadonlyArray<unknown>;
                readonly anyOf?: ReadonlyArray<{
                  readonly const?: unknown;
                  readonly enum?: ReadonlyArray<unknown>;
                }>;
              }
            | undefined;
          const chatActionValues = [
            ...(chatActionSchema?.enum ?? []),
            ...(chatActionSchema?.anyOf ?? []).flatMap((branch) => [
              ...(branch.const !== undefined ? [branch.const] : []),
              ...(branch.enum ?? []),
            ]),
          ];
          expect(chatActionValues).toContain("list");
          expect(chatActionValues).toContain("read");
          expect(chatActionValues).toContain("create");
          expect(chatActionValues).toContain("report");

          const pavraTaskTool = personalVisible.find(
            ({ tool }) => tool.name === PAVRA_TASK_TOOL_NAME,
          )?.tool;
          expect(pavraTaskTool).toBeDefined();
          const pavraTaskSchema = pavraTaskTool?.inputSchema as {
            readonly properties?: Record<string, unknown>;
          };
          const pavraTaskProps = Object.keys(pavraTaskSchema?.properties ?? {});
          expect(pavraTaskProps).not.toContain("fileNames");
          const actionSchema = pavraTaskSchema?.properties?.action as
            | {
                readonly enum?: ReadonlyArray<unknown>;
                readonly anyOf?: ReadonlyArray<{
                  readonly const?: unknown;
                  readonly enum?: ReadonlyArray<unknown>;
                }>;
              }
            | undefined;
          const actionValues = [
            ...(actionSchema?.enum ?? []),
            ...(actionSchema?.anyOf ?? []).flatMap((branch) => [
              ...(branch.const !== undefined ? [branch.const] : []),
              ...(branch.enum ?? []),
            ]),
          ];
          expect(actionValues).toContain("dispatch");
          expect(actionValues).toContain("send");
          expect(actionValues).toContain("machines");
          expect(actionValues).not.toContain("assign");
          expect(actionValues).not.toContain("report");

          // Zero orchestration / cross-project / cross-thread / Pavra assistant tools leak to workers.
          for (const workerScope of workerScopes) {
            const workerVisible = (yield* Effect.filter(mcp.tools, (entry) =>
              isVisibleForScope(entry, workerScope),
            )).map(({ tool }) => tool.name);
            const leaked = workerVisible.filter(
              (name) =>
                !PAVRA_WORKER_ALLOWED_TOOLS.has(name) ||
                PAVRA_BLOCKED_ORCHESTRATION_TOOLS.has(name) ||
                name.startsWith("pavra_"),
            );
            expect(leaked).toEqual([]);
          }

          // Bound Personal Assistant turn context (empty MEMORY.md) stays <= 3,000 B.
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-budget-" });
          yield* fs.makeDirectory(path.join(stateDir, "secrets"), { recursive: true, mode: 0o700 });
          yield* fs.writeFileString(
            path.join(stateDir, "secrets", "pavra-network.json"),
            JSON.stringify({
              version: 1,
              role: "coordinator",
              name: "BudgetHost",
              relayUrl: "wss://relay.example.com",
              secretKey: "11".repeat(32),
              registrationKey: "22".repeat(32),
              projects: [],
              members: [],
            }),
            { mode: 0o600 },
          );
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const turnInput = {
            stateDir,
            cwd: home.directory(binding),
            thread: { id: binding.threadId, projectId: binding.projectId, worktreePath: null },
          };
          const tracker = new AssistantContextDeliveryTracker();
          const sessionKey = {
            threadId: binding.threadId,
            sessionKey: "budget-session",
            compactionCount: 0,
            rollbackEpoch: 0,
            driver: "codex",
          };
          const emptyTurnContext = yield* assistantTurnContext(turnInput);
          expect(utf8Bytes(emptyTurnContext)).toBeLessThanOrEqual(3_000);

          // Turn 1 full -> Turn 2 unchanged (0 B) -> Turn 3 MEMORY.md edit delta (< 500 B).
          const turn1Delivery = yield* assistantTurnContextDelivery(turnInput, {
            previous: tracker.previousFor(sessionKey),
          });
          expect(turn1Delivery.kind).toBe("full");
          expect(utf8Bytes(turn1Delivery.text)).toBeLessThanOrEqual(3_000);
          tracker.record({
            ...sessionKey,
            isFull: true,
            fingerprint: turn1Delivery.fingerprint!,
          });

          const turn2Delivery = yield* assistantTurnContextDelivery(turnInput, {
            previous: tracker.previousFor(sessionKey),
          });
          expect(turn2Delivery.kind).toBe("empty");
          expect(utf8Bytes(turn2Delivery.text)).toBe(0);
          tracker.record({
            ...sessionKey,
            isFull: false,
            fingerprint: turn2Delivery.fingerprint!,
          });

          const initialMem = yield* Effect.promise(() => home.readMemory(binding));
          yield* Effect.promise(() =>
            home.saveMemory(binding, initialMem.revision, "Remember: prefer concise output."),
          );
          const turn3Delivery = yield* assistantTurnContextDelivery(turnInput, {
            previous: tracker.previousFor(sessionKey),
          });
          expect(turn3Delivery.kind).toBe("delta");
          expect(turn3Delivery.text).toContain("Remember: prefer concise output.");
          expect(utf8Bytes(turn3Delivery.text)).toBeLessThan(500);

          // Personal Assistant AND Pavra Worker provider system prompts suppress T3
          // orchestration/browser/device/PR-linking boilerplate while workers preserve workspace folders.
          const claudePersonal = makeClaudeQueryOptions({
            modelSelection: {
              instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
              model: "claude-opus-5-5",
            },
            nativeThreadId: "pavra-personal-budget",
            resume: false,
            cwd: null,
            mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
            browserToolsAvailable: true,
            deviceToolsAvailable: true,
            pavraAgent: true,
          }).systemPrompt;
          const claudePersonalAppend =
            typeof claudePersonal === "object" && "append" in claudePersonal
              ? claudePersonal.append
              : "";
          const codexPersonalAppend = Object.values(
            buildCodexAdditionalContext(
              { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
              { browser: true, device: true, pavraAgent: true },
            ),
          )
            .map((entry) => entry.value)
            .join("");
          const acpPersonalPrompt = t3AcpPromptWithInstructions({
            prompt: "hi",
            state: {
              interactionMode: "default",
              hasT3Mcp: true,
              hasDeviceTools: true,
              hasBrowserTools: true,
              toolExposure: "deferred-proxy",
              pavraAgent: true,
            },
          });

          const claudeWorker = makeClaudeQueryOptions({
            modelSelection: {
              instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
              model: "claude-opus-5-5",
            },
            nativeThreadId: "pavra-worker-budget",
            resume: false,
            cwd: "/workspace/repo",
            workspace: {
              folders: [{ name: "repo", path: "/workspace/repo", isGitRepository: true }],
              extraRoots: [],
            },
            mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
            browserToolsAvailable: true,
            deviceToolsAvailable: true,
            pavraWorker: true,
          }).systemPrompt;
          const claudeWorkerAppend =
            typeof claudeWorker === "object" && "append" in claudeWorker ? claudeWorker.append : "";
          const codexWorkerAppend = Object.values(
            buildCodexAdditionalContext(
              { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
              { browser: true, device: true, pavraWorker: true },
            ),
          )
            .map((entry) => entry.value)
            .join("");
          const acpWorkerPrompt = t3AcpPromptWithInstructions({
            prompt: "run tests",
            state: {
              interactionMode: "default",
              hasT3Mcp: true,
              hasDeviceTools: true,
              hasBrowserTools: true,
              toolExposure: "deferred-proxy",
              pavraWorker: true,
            },
          });
          const cursorWorkerPrompt = t3OrchestrationPrompt({
            prompt: "run tests",
            hasT3Mcp: true,
            hasDeviceTools: true,
            hasBrowserTools: true,
            orchestrationDelivered: false,
            deviceInstructionsDelivered: false,
            browserInstructionsDelivered: false,
            pavraWorker: true,
          });
          const openCodeWorkerPrompt = t3OrchestrationSystemPrompt(true, true, true, {
            pavraWorker: true,
          });
          const copilotWorkerPrompt = t3OrchestrationSystemPrompt(true, true, true, {
            pavraAgent: false,
            pavraWorker: true,
          });
          const copilotPersonalPrompt = t3OrchestrationSystemPrompt(true, true, true, {
            pavraAgent: true,
            pavraWorker: false,
          });

          // Verify every provider adapter wires Pavra worker browser/device instructions without
          // short-circuiting on `suppressT3Orchestration`.
          const repoRoot = path.resolve(
            path.dirname(new URL(import.meta.url).pathname),
            "../../../..",
          );
          const adapterFiles = [
            "packages/provider-acp/src/server/adapter.ts",
            "packages/provider-cursor/src/server/adapter.ts",
            "packages/provider-opencode/src/server/adapter.ts",
            "packages/provider-opencode/src/server/v2/adapter.ts",
            "packages/provider-copilot/src/server/adapter.ts",
          ] as const;
          for (const relPath of adapterFiles) {
            const source = yield* fs.readFileString(path.join(repoRoot, relPath));
            expect(source, relPath).toContain("pavraWorker");
            expect(source, relPath).toContain("pavraAgent");
            expect(source, relPath).not.toMatch(
              /hasDeviceTools:\s*!suppressT3Orchestration|hasBrowserTools:\s*!suppressT3Orchestration/,
            );
            expect(source, relPath).not.toMatch(
              /suppressT3Orchestration\s*\?\s*(?:undefined|messageWithAttachments)\s*:\s*t3Orchestration/,
            );
          }

          expect(utf8Bytes(claudePersonalAppend)).toBeLessThanOrEqual(1_200);
          expect(utf8Bytes(codexPersonalAppend)).toBeLessThanOrEqual(1_000);
          expect(utf8Bytes(acpPersonalPrompt)).toBeLessThanOrEqual(1_000);
          expect(utf8Bytes(claudeWorkerAppend)).toBeLessThanOrEqual(4_000);
          expect(utf8Bytes(codexWorkerAppend)).toBeLessThanOrEqual(3_500);
          expect(utf8Bytes(acpWorkerPrompt)).toBeLessThanOrEqual(3_500);
          expect(claudeWorkerAppend).toContain("<workspace_folders>");
          // Pavra workers receive browser/device instructions when enabled, without any T3 orchestration.
          expect(claudeWorkerAppend).toContain("preview_status");
          expect(claudeWorkerAppend).toContain("device_open");
          expect(codexWorkerAppend).toContain("preview_status");
          expect(codexWorkerAppend).toContain("device_open");
          expect(acpWorkerPrompt).toContain("preview_status");
          expect(acpWorkerPrompt).toContain("device_open");
          expect(cursorWorkerPrompt).toContain("preview_status");
          expect(cursorWorkerPrompt).toContain("device_open");
          expect(openCodeWorkerPrompt).toContain("preview_status");
          expect(openCodeWorkerPrompt).toContain("device_open");
          expect(copilotWorkerPrompt).toContain("preview_status");
          expect(copilotWorkerPrompt).toContain("device_open");
          expect(copilotPersonalPrompt).toBeUndefined();
          // Personal Assistant remains strictly free of browser/device/orchestration instructions.
          for (const promptText of [claudePersonalAppend, codexPersonalAppend, acpPersonalPrompt]) {
            expect(promptText).not.toContain("orchestrator_capabilities");
            expect(promptText).not.toContain("delegate_task");
            expect(promptText).not.toContain("preview_status");
            expect(promptText).not.toContain("device_open");
            expect(promptText).not.toContain("link_pull_request");
            expect(promptText).not.toContain("t3_background_wait");
          }
          // Pavra workers remain strictly free of T3 orchestration, delegation, PR-linking, and background-wait instructions.
          for (const promptText of [
            claudeWorkerAppend,
            codexWorkerAppend,
            acpWorkerPrompt,
            cursorWorkerPrompt,
            openCodeWorkerPrompt ?? "",
            copilotWorkerPrompt ?? "",
          ]) {
            expect(promptText).not.toContain("orchestrator_capabilities");
            expect(promptText).not.toContain("delegate_task");
            expect(promptText).not.toContain("link_pull_request");
            expect(promptText).not.toContain("t3_background_wait");
          }
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
