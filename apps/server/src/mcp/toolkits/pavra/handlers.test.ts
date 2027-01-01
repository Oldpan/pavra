import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import {
  PAVRA_ASSISTANT_THREAD_PREFIX,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  PAVRA_WORKER_THREAD_PREFIX,
} from "@t3tools/contracts/pavraAssistant";
import { PAVRA_SIDE_CHAT_PREFIX } from "@t3tools/contracts/pavraWorkspace";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { assistantHome, sideChatHome, sideChatProjectId } from "../../../pavra/assistantHome.ts";
import { assistantWorkspaceStore } from "../../../pavra/assistantWorkspace.ts";
import * as PavraChatService from "../../../pavra/PavraChatService.ts";
import * as PavraSpaceService from "../../../pavra/PavraSpaceService.ts";
import * as PavraDispatch from "../../../pavra/PavraDispatch.ts";
import * as PavraMemoryService from "../../../pavra/PavraMemoryService.ts";
import * as PavraPlanning from "../../../pavra/PavraPlanning.ts";
import { assistantTurnContext } from "../../../pavra/turnContext.ts";
import { makeMcpTestBaseLayer } from "../../../../testkit/McpToolkitSupport.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell, threadsLayerFor } from "../../McpToolAccess.testkit.ts";
import {
  PAVRA_AGENT_ALLOWED_TOOLS,
  PAVRA_BLOCKED_ORCHESTRATION_TOOLS,
  PAVRA_CHAT_TOOL_NAME,
  PAVRA_GOAL_TOOL_NAME,
  PAVRA_MEMORY_TOOL_NAME,
  PAVRA_REMINDER_TOOL_NAME,
  PAVRA_ROUTINE_TOOL_NAME,
  PAVRA_SPACE_TOOL_NAME,
  PAVRA_TASK_TOOL_NAME,
  PAVRA_WORKER_ALLOWED_TOOLS,
} from "../../pavraPolicy.ts";
import { threadNotFound } from "../../threadAccess.ts";
import { AttachmentToolkit } from "../attachment/tools.ts";
import { HomeWidgetToolkit } from "../homeWidgets/tools.ts";
import { EnvironmentToolkit } from "../environment/tools.ts";
import { FeedbackToolkit } from "../feedback/tools.ts";
import { OrchestratorToolkit } from "../orchestrator/tools.ts";
import { PreviewControlsToolkit } from "../previewControls/tools.ts";
import { ProjectToolkit } from "../project/tools.ts";
import { ThemeToolkit } from "../theme/tools.ts";
import { ThreadToolkit } from "../thread/tools.ts";
import { WorkflowToolkit } from "../workflow/tools.ts";
import { WorktreeToolkit } from "../worktree/tools.ts";
import * as PavraHandlers from "./handlers.ts";
import { PavraToolkit } from "./tools.ts";

const localEnv = EnvironmentId.make("environment:pavra-local");
const remoteEnv = EnvironmentId.make("environment:pavra-remote");
const assistantThreadId = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}personal-1`);
const sideThreadId = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}bd1429ea-dd44-41dd-979d-9abb961cf49c`);
const spaceEditorThreadId = ThreadId.make(
  `${PAVRA_SIDE_CHAT_PREFIX}57c1cc11-1834-4a34-b0b7-6bb75d5e1022`,
);
const supervisorThreadId = ThreadId.make(`${PAVRA_SUPERVISOR_THREAD_PREFIX}work-1`);
const workerPrefixThreadId = ThreadId.make(`${PAVRA_WORKER_THREAD_PREFIX}sandbox-1`);
const workerMetaThreadId = ThreadId.make("thread:pavra-worker-meta-1");
const devThreadId = ThreadId.make("thread:dev-1");
const targetThreadId = ThreadId.make("thread:target-1");
const endedAssistantThreadId = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}ended`);
const archivedAssistantThreadId = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}archived`);
const archivedSideThreadId = ThreadId.make(
  `${PAVRA_SIDE_CHAT_PREFIX}9d54e98b-90e5-4e92-8be8-0a99b8c7c111`,
);
const archivedSupervisorThreadId = ThreadId.make(`${PAVRA_SUPERVISOR_THREAD_PREFIX}archived`);
const deletedAssistantThreadId = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}deleted`);
const missingAssistantThreadId = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}missing`);
const linkedAssistantThreadId = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}linked-origin`);

const baseShells = new Map([
  [assistantThreadId, liveThreadShell(assistantThreadId, { runtimeMode: "approval-required" })],
  [sideThreadId, liveThreadShell(sideThreadId, { runtimeMode: "approval-required" })],
  [spaceEditorThreadId, liveThreadShell(spaceEditorThreadId, { runtimeMode: "approval-required" })],
  [supervisorThreadId, liveThreadShell(supervisorThreadId, { runtimeMode: "approval-required" })],
  [
    workerPrefixThreadId,
    liveThreadShell(workerPrefixThreadId, { runtimeMode: "approval-required" }),
  ],
  [workerMetaThreadId, liveThreadShell(workerMetaThreadId, { runtimeMode: "approval-required" })],
  [devThreadId, liveThreadShell(devThreadId, { runtimeMode: "full-access" })],
  [targetThreadId, liveThreadShell(targetThreadId, { runtimeMode: "approval-required" })],
  [
    endedAssistantThreadId,
    liveThreadShell(endedAssistantThreadId, {
      runtimeMode: "approval-required",
      activeRunId: null,
    }),
  ],
  [
    archivedAssistantThreadId,
    {
      ...liveThreadShell(archivedAssistantThreadId, { runtimeMode: "approval-required" }),
      archivedAt: liveThreadShell(archivedAssistantThreadId).updatedAt,
    },
  ],
  [
    archivedSideThreadId,
    {
      ...liveThreadShell(archivedSideThreadId, { runtimeMode: "approval-required" }),
      archivedAt: liveThreadShell(archivedSideThreadId).updatedAt,
    },
  ],
  [
    archivedSupervisorThreadId,
    {
      ...liveThreadShell(archivedSupervisorThreadId, { runtimeMode: "approval-required" }),
      archivedAt: liveThreadShell(archivedSupervisorThreadId).updatedAt,
    },
  ],
  [
    deletedAssistantThreadId,
    {
      ...liveThreadShell(deletedAssistantThreadId, { runtimeMode: "approval-required" }),
      deletedAt: liveThreadShell(deletedAssistantThreadId).updatedAt,
    },
  ],
  [
    linkedAssistantThreadId,
    {
      ...liveThreadShell(linkedAssistantThreadId, { runtimeMode: "approval-required" }),
      linkOrigin: { sessionId: "peer-session-1", label: "Other machine", access: "auto" as const },
    },
  ],
]);

const threadScope = (
  threadId: ThreadId,
  options?: {
    readonly subagent?: boolean;
    readonly pavraWorker?: boolean;
    readonly providerInstanceId?: ProviderInstanceId;
    readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
    readonly client?: McpInvocationContext.McpClientCaller;
  },
): McpInvocationContext.McpInvocationScope => ({
  environmentId: localEnv,
  requestNamespace: `session:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session:${threadId}`,
    providerInstanceId: options?.providerInstanceId ?? ProviderInstanceId.make("codex"),
    ...(options?.subagent === undefined ? {} : { subagent: options.subagent }),
    ...(options?.pavraWorker === undefined ? {} : { pavraWorker: options.pavraWorker }),
  },
  client: options?.client,
  capabilities: options?.capabilities ?? new Set(["orchestration"]),
  issuedAt: 1,
});

const clientScope = (options?: {
  readonly linked?: boolean;
  readonly access?: McpInvocationContext.McpClientCaller["access"];
}): McpInvocationContext.McpInvocationScope => ({
  environmentId: localEnv,
  requestNamespace: "client:session-1",
  thread: undefined,
  client: {
    sessionId: "client-session-1",
    label: options?.linked ? "Peer machine" : "Outside client",
    access: options?.access ?? "full-access",
    ...(options?.linked ? { linked: true } : {}),
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "pavra-mcp-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "pavra-mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const decodeOutcome = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ code: Schema.String, message: Schema.String }),
      Schema.Struct({ message: Schema.String }),
      Schema.Struct({ ran: Schema.String }),
    ]),
  ),
);

const probeConfig = {
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
  }),
  success: Schema.Struct({ ran: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
};

const blockedProbeTools = Array.from(PAVRA_BLOCKED_ORCHESTRATION_TOOLS)
  .filter((name) => name !== "t3_thread_organize")
  .map((name) =>
    Tool.make(name, {
      ...probeConfig,
      description: `Orchestration tool ${name}.`,
    }),
  );

const allowedReadTool = Tool.make("local_read_probe", {
  ...probeConfig,
  description: "Read local configuration.",
});

const allowedWriteThreadTool = Tool.make("t3_thread_organize", {
  ...probeConfig,
  description: "Organize a thread.",
});

const allowedOwnTool = Tool.make("send_to_user", {
  description: "Show a message to the user.",
  success: Schema.Struct({ ran: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
}).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const workerBrowserDeviceProbeNames = [
  "preview_status",
  "preview_open",
  "preview_snapshot",
  "device_list",
  "device_open",
  "device_screenshot",
  "device_close",
] as const;

const workerBrowserDeviceProbeTools = workerBrowserDeviceProbeNames.map((name) =>
  Tool.make(name, {
    description: `Browser/device probe tool ${name}.`,
    success: Schema.Struct({ ran: Schema.String }),
    failure: OrchestratorMcpFailure,
    failureMode: "return" as const,
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
  }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);

const ProbeToolkit = Toolkit.make(
  ...blockedProbeTools,
  allowedReadTool,
  allowedWriteThreadTool,
  allowedOwnTool,
  ...workerBrowserDeviceProbeTools,
);

const recordPeerCalls = (forwarded: Array<string>) =>
  Layer.effect(
    PeerForwarding.PeerForwarding,
    Effect.map(PeerForwarding.PeerForwarding, (real) =>
      PeerForwarding.PeerForwarding.of({
        ...real,
        call: (_scope, tool, environmentId) =>
          Effect.sync(() => {
            forwarded.push(`${tool.name}@${environmentId}`);
            return { ran: `forwarded:${tool.name}@${environmentId}` } as never;
          }),
      }),
    ),
  ).pipe(Layer.provide(makeMcpTestBaseLayer({ name: "pavra-peer-forwarding" })));

const makeProbeLayer = (executed: Array<string>, forwarded: Array<string>) => {
  const handlers: Record<string, unknown> = {
    local_read_probe: McpToolAccess.reads(() =>
      Effect.sync(() => {
        executed.push("local_read_probe");
        return { ran: "local_read_probe" };
      }),
    ),
    t3_thread_organize: McpToolAccess.writesThreads(
      (input: { readonly threadId?: ThreadId | undefined }) => [input.threadId],
      () =>
        Effect.sync(() => {
          executed.push("t3_thread_organize");
          return { ran: "t3_thread_organize" };
        }),
    ),
    send_to_user: McpToolAccess.actsAsCaller(() =>
      Effect.sync(() => {
        executed.push("send_to_user");
        return { ran: "send_to_user" };
      }),
    ),
  };
  for (const name of PAVRA_BLOCKED_ORCHESTRATION_TOOLS) {
    if (name === "t3_thread_organize") continue;
    handlers[name] = McpToolAccess.reads(() =>
      Effect.sync(() => {
        executed.push(name);
        return { ran: name };
      }),
    );
  }
  for (const name of workerBrowserDeviceProbeNames) {
    handlers[name] = McpToolAccess.actsAsCaller(() =>
      Effect.sync(() => {
        executed.push(name);
        return { ran: name };
      }),
    );
  }
  return McpHttpServer.toolkitRegistration(
    ProbeToolkit,
    McpToolAccess.toLayer(
      ProbeToolkit,
      handlers as McpToolAccess.Handlers<typeof ProbeToolkit.tools>,
    ),
  ).pipe(Layer.provide(recordPeerCalls(forwarded)));
};

it.effect("limits HTTP MCP discovery and calls to the right Pavra role", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const dispatchCalls: Array<{
        readonly callerThreadId: ThreadId;
        readonly input: PavraDispatch.PavraTaskInput;
      }> = [];
      const planCalls: Array<{
        readonly callerThreadId: ThreadId;
        readonly input: PavraPlanning.PavraPlanInput;
      }> = [];
      const routineCalls: Array<{ threadId: ThreadId; startAt: string }> = [];
      const executed: Array<string> = [];
      const forwarded: Array<string> = [];

      const clientScopes = new Map<string, McpInvocationContext.McpInvocationScope>([
        ["outsideToken", clientScope()],
        ["peerToken", clientScope({ linked: true })],
      ]);

      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const assistantCred = yield* registry.issue({
        threadId: assistantThreadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const sideCred = yield* registry.issue({
        threadId: sideThreadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const spaceEditorCred = yield* registry.issue({
        threadId: spaceEditorThreadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const supervisorCred = yield* registry.issue({
        threadId: supervisorThreadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const devCred = yield* registry.issue({
        threadId: devThreadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const subagentCred = yield* registry.issue({
        threadId: assistantThreadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        subagent: true,
      });
      const archivedAssistantCred = yield* registry.issue({
        threadId: archivedAssistantThreadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const endedAssistantCred = yield* registry.issue({
        threadId: endedAssistantThreadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const workerPrefixCred = yield* registry.issue({
        threadId: workerPrefixThreadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const workerMetaCred = yield* registry.issue({
        threadId: workerMetaThreadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        pavraWorker: true,
      });

      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.layerPavraToolkit,
          makeProbeLayer(executed, forwarded),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(threadsLayerFor(baseShells)),
        Layer.provide(
          Layer.succeed(
            PavraDispatch.PavraDispatch,
            PavraDispatch.PavraDispatch.of({
              run: (callerThreadId, input) =>
                Effect.sync(() => {
                  dispatchCalls.push({ callerThreadId, input });
                  return { message: `ok:${callerThreadId}:${input.action}` };
                }),
            }),
          ),
        ),
        Layer.provide(
          Layer.succeed(PavraPlanning.PavraRoutineProposals, {
            propose: (threadId, input) =>
              Effect.sync(() => {
                routineCalls.push({ threadId, startAt: input.schedule.startAt });
                return {
                  ...input,
                  id: "d".repeat(64),
                  machineName: "Test machine",
                  createdAt: "2030-01-01T00:00:00.000Z",
                };
              }),
          }),
        ),
        Layer.provide(
          Layer.succeed(
            PavraPlanning.PavraPlanning,
            PavraPlanning.PavraPlanning.of({
              run: (callerThreadId, input) =>
                Effect.sync(() => {
                  planCalls.push({ callerThreadId, input });
                  return { message: `plan:${callerThreadId}:${input.action}` };
                }),
            }),
          ),
        ),
        Layer.provide(
          Layer.succeed(
            PavraMemoryService.PavraMemoryMcp,
            PavraMemoryService.PavraMemoryMcp.of({
              query: (callerThreadId, input) =>
                Effect.succeed({ message: `memory:${callerThreadId}:${input.action}` }),
            }),
          ),
        ),
        Layer.provide(
          Layer.succeed(
            PavraChatService.PavraChatMcp,
            PavraChatService.PavraChatMcp.of({
              run: (callerThreadId, input) =>
                Effect.succeed({ message: `chat:${callerThreadId}:${input.action}` }),
            }),
          ),
        ),
        Layer.provide(
          Layer.succeed(
            PavraSpaceService.PavraSpaceMcp,
            PavraSpaceService.PavraSpaceMcp.of({
              run: (callerThreadId, input) =>
                Effect.succeed({ message: `space:${callerThreadId}:${input.action}` }),
            }),
          ),
        ),
        Layer.provide(
          Layer.succeed(
            McpHttpServer.McpClientAuthenticator,
            McpHttpServer.McpClientAuthenticator.of({
              authenticate: (request) => {
                const token = request.headers.authorization?.replace(/^Bearer /u, "") ?? "";
                return Effect.succeed(clientScopes.get(token));
              },
            }),
          ),
        ),
      );

      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;

      const openSession = (authorization: string, exposure?: "deferred" | "deferred-proxy") =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization,
            ...(exposure === undefined ? {} : { "t3-tool-exposure": exposure }),
          };
          const init = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const rpc = (method: string, params: object) =>
            httpClient
              .post("/mcp", {
                headers: {
                  ...headers,
                  "mcp-session-id": init.headers["mcp-session-id"]!,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: HttpBody.text(
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                  "application/json",
                ),
              })
              .pipe(
                Effect.flatMap((response) => response.text),
                Effect.map((text): unknown =>
                  text
                    .split("\n")
                    .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                    .map((line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number })
                    .find((message) => message.id === 2),
                ),
              );
          return {
            listTools: rpc("tools/list", {}).pipe(
              Effect.map(
                (body) =>
                  (
                    body as {
                      result: {
                        tools: ReadonlyArray<{
                          name: string;
                          description?: string;
                          inputSchema?: { properties?: Record<string, unknown> };
                        }>;
                      };
                    }
                  ).result.tools,
              ),
            ),
            call: (name: string, args: object) =>
              rpc("tools/call", { name, arguments: args }).pipe(
                Effect.map(
                  (body) =>
                    body as {
                      readonly result?: {
                        readonly isError?: boolean;
                        readonly structuredContent?: Record<string, unknown>;
                        readonly content?: ReadonlyArray<{
                          readonly type: string;
                          readonly text?: string;
                        }>;
                      };
                      readonly error?: { readonly message: string };
                    },
                ),
              ),
          };
        });

      const assistant = yield* openSession(assistantCred.config.authorizationHeader);
      const side = yield* openSession(sideCred.config.authorizationHeader);
      const spaceEditor = yield* openSession(spaceEditorCred.config.authorizationHeader);
      const sideTools = (yield* side.listTools).map((tool) => tool.name);
      const spaceEditorTools = (yield* spaceEditor.listTools).map((tool) => tool.name);
      for (const personalTools of [sideTools, spaceEditorTools]) {
        expect(personalTools).toContain(PAVRA_CHAT_TOOL_NAME);
        expect(personalTools).toContain(PAVRA_TASK_TOOL_NAME);
        expect(personalTools).toContain(PAVRA_GOAL_TOOL_NAME);
        expect(personalTools).toContain(PAVRA_REMINDER_TOOL_NAME);
        for (const blocked of PAVRA_BLOCKED_ORCHESTRATION_TOOLS) {
          expect(personalTools).not.toContain(blocked);
        }
      }
      const assistantDeferred = yield* openSession(
        assistantCred.config.authorizationHeader,
        "deferred",
      );
      const assistantProxy = yield* openSession(
        assistantCred.config.authorizationHeader,
        "deferred-proxy",
      );
      const supervisor = yield* openSession(supervisorCred.config.authorizationHeader);
      const supervisorProxy = yield* openSession(
        supervisorCred.config.authorizationHeader,
        "deferred-proxy",
      );
      const dev = yield* openSession(devCred.config.authorizationHeader);
      const devProxy = yield* openSession(devCred.config.authorizationHeader, "deferred-proxy");
      const outside = yield* openSession("Bearer outsideToken");
      const peer = yield* openSession("Bearer peerToken");
      const subagent = yield* openSession(subagentCred.config.authorizationHeader);
      const archivedAssistant = yield* openSession(
        archivedAssistantCred.config.authorizationHeader,
      );
      const endedAssistant = yield* openSession(endedAssistantCred.config.authorizationHeader);

      const assistantTools = yield* assistant.listTools;
      const assistantNames = assistantTools.map((tool) => tool.name);
      expect(assistantNames).toContain(PAVRA_CHAT_TOOL_NAME);
      expect(assistantNames).toContain(PAVRA_TASK_TOOL_NAME);
      expect(assistantNames).toContain(PAVRA_GOAL_TOOL_NAME);
      expect(assistantNames).toContain(PAVRA_REMINDER_TOOL_NAME);
      expect(assistantNames).toContain(PAVRA_ROUTINE_TOOL_NAME);
      expect(assistantNames).toContain("send_to_user");
      // Strict explicit allowlist: non-allowlisted tools (including local_read_probe and orchestration tools) are hidden.
      expect(assistantNames).not.toContain("local_read_probe");
      for (const name of assistantNames) {
        expect(PAVRA_AGENT_ALLOWED_TOOLS.has(name), name).toBe(true);
      }
      for (const tool of [
        "t3_thread_read",
        "t3_thread_wait",
        "t3_thread_search",
        "t3_queue",
        "t3_project_list",
        "schedule_task",
        "list_scheduled_tasks",
      ]) {
        expect(assistantNames).not.toContain(tool);
        expect(sideTools).not.toContain(tool);
      }
      for (const blocked of PAVRA_BLOCKED_ORCHESTRATION_TOOLS) {
        expect(assistantNames).not.toContain(blocked);
      }
      // Personal Assistant continues to hide and deny preview_* and device_* tools.
      for (const workerOnlyTool of workerBrowserDeviceProbeNames) {
        expect(assistantNames).not.toContain(workerOnlyTool);
        expect(sideTools).not.toContain(workerOnlyTool);
      }

      // Dedicated Worker MCP Policy: both prefix-based and metadata-tagged (`pavraWorker: true`) workers
      // allow session-scoped preview_* and device_* tools while still blocking ALL orchestration,
      // cross-project/thread, t3_preview_list/close, and pavra_* tools.
      for (const workerCred of [workerPrefixCred, workerMetaCred]) {
        const worker = yield* openSession(workerCred.config.authorizationHeader);
        const workerDeferred = yield* openSession(
          workerCred.config.authorizationHeader,
          "deferred",
        );
        const workerProxy = yield* openSession(
          workerCred.config.authorizationHeader,
          "deferred-proxy",
        );
        const workerNames = (yield* worker.listTools).map((tool) => tool.name);
        expect(workerNames).toContain("send_to_user");
        for (const allowedWorkerTool of workerBrowserDeviceProbeNames) {
          expect(workerNames).toContain(allowedWorkerTool);
        }
        for (const name of workerNames) {
          expect(PAVRA_WORKER_ALLOWED_TOOLS.has(name), name).toBe(true);
        }
        for (const forbidden of [
          PAVRA_CHAT_TOOL_NAME,
          PAVRA_TASK_TOOL_NAME,
          PAVRA_GOAL_TOOL_NAME,
          PAVRA_REMINDER_TOOL_NAME,
          PAVRA_ROUTINE_TOOL_NAME,
          "local_read_probe",
          ...PAVRA_BLOCKED_ORCHESTRATION_TOOLS,
        ]) {
          expect(workerNames).not.toContain(forbidden);
        }
        expect((yield* workerDeferred.listTools).map((t) => t.name).sort()).toEqual([
          "tool_search",
        ]);
        expect((yield* workerProxy.listTools).map((t) => t.name).sort()).toEqual([
          "tool_call",
          "tool_search",
        ]);
        const previewSearch = (yield* workerProxy.call("tool_search", {
          query: "preview_status device_open",
        })).result?.structuredContent as {
          readonly tools?: ReadonlyArray<{ readonly name: string }>;
        };
        expect(previewSearch?.tools?.map((t) => t.name)).toEqual(
          expect.arrayContaining(["preview_status", "device_open"]),
        );
        expect((yield* worker.call("preview_status", {})).result?.structuredContent).toEqual({
          ran: "preview_status",
        });
        expect(
          (yield* workerProxy.call("tool_call", { name: "device_open", arguments: {} })).result
            ?.structuredContent,
        ).toEqual({ ran: "device_open" });
        expect(
          (yield* workerProxy.call("tool_search", { query: "delegate_task project thread pavra" }))
            .result?.structuredContent,
        ).toEqual({ tools: [] });
        for (const denied of [
          PAVRA_CHAT_TOOL_NAME,
          PAVRA_TASK_TOOL_NAME,
          "delegate_task",
          "t3_project_list",
          "t3_thread_read",
          "t3_environment_links",
          "schedule_task",
          "t3_mcp_server_update",
          "t3_preview_list",
        ]) {
          const directCall = yield* worker.call(denied, {});
          expect(directCall.result?.isError === true || directCall.error !== undefined).toBe(true);
          const proxyCall = yield* workerProxy.call("tool_call", { name: denied, arguments: {} });
          expect(proxyCall.result?.isError === true || proxyCall.error !== undefined).toBe(true);
        }
        // Thread-scoped t3_preview_close is allowed for Pavra workers (and still denied for Personal Assistant).
        expect(PAVRA_WORKER_ALLOWED_TOOLS.has("t3_preview_close")).toBe(true);
        expect(assistantNames).not.toContain("t3_preview_close");
        const assistantPreviewClose = yield* assistant.call("t3_preview_close", {});
        expect(
          assistantPreviewClose.result?.isError === true ||
            assistantPreviewClose.error !== undefined,
        ).toBe(true);
      }

      const supervisorNames = (yield* supervisor.listTools).map((tool) => tool.name);
      expect(supervisorNames).toContain(PAVRA_TASK_TOOL_NAME);
      expect(supervisorNames).not.toContain(PAVRA_CHAT_TOOL_NAME);
      expect(supervisorNames).not.toContain(PAVRA_GOAL_TOOL_NAME);
      expect(supervisorNames).not.toContain(PAVRA_REMINDER_TOOL_NAME);
      expect(supervisorNames).not.toContain(PAVRA_ROUTINE_TOOL_NAME);

      const pavraTool = assistantTools.find((tool) => tool.name === PAVRA_TASK_TOOL_NAME);
      expect(pavraTool?.description).toContain("machines");
      expect(pavraTool?.description).toContain("projects");
      expect(pavraTool?.description).toContain("probe");
      expect(pavraTool?.description).toContain("readNotes");
      expect(pavraTool?.description).toContain("writeNotes");
      expect(pavraTool?.description).toContain("dispatch");
      expect(pavraTool?.description).toContain("send");
      expect(pavraTool?.description).toContain("notify");
      expect(pavraTool?.description).toContain("status");
      expect(pavraTool?.description).toContain("cancel");
      expect(pavraTool?.description).toContain("requestId");
      const properties = Object.keys(pavraTool?.inputSchema?.properties ?? {}).sort();
      expect(properties).toEqual([
        "acceptance",
        "action",
        "constraints",
        "content",
        "expectedRevision",
        "handoffMode",
        "machineId",
        "model",
        "projectId",
        "providerInstanceId",
        "requestId",
        "scope",
        "taskId",
        "text",
        "verbatimUserExcerpt",
        "workerName",
      ]);
      expect(properties).not.toContain("autonomy");
      expect(properties).not.toContain("fileNames");
      const routineTool = assistantTools.find((tool) => tool.name === PAVRA_ROUTINE_TOOL_NAME);
      expect(Object.keys(routineTool?.inputSchema?.properties ?? {})).toEqual(
        expect.arrayContaining(["autonomy", "projectId", "workerName"]),
      );

      expect((yield* assistantDeferred.listTools).map((t) => t.name).sort()).toEqual([
        PAVRA_CHAT_TOOL_NAME,
        PAVRA_GOAL_TOOL_NAME,
        PAVRA_MEMORY_TOOL_NAME,
        PAVRA_REMINDER_TOOL_NAME,
        PAVRA_ROUTINE_TOOL_NAME,
        PAVRA_SPACE_TOOL_NAME,
        PAVRA_TASK_TOOL_NAME,
        "tool_search",
      ]);
      expect((yield* assistantProxy.listTools).map((t) => t.name).sort()).toEqual([
        PAVRA_CHAT_TOOL_NAME,
        PAVRA_GOAL_TOOL_NAME,
        PAVRA_MEMORY_TOOL_NAME,
        PAVRA_REMINDER_TOOL_NAME,
        PAVRA_ROUTINE_TOOL_NAME,
        PAVRA_SPACE_TOOL_NAME,
        PAVRA_TASK_TOOL_NAME,
        "tool_call",
        "tool_search",
      ]);
      expect((yield* supervisorProxy.listTools).map((t) => t.name).sort()).toEqual([
        PAVRA_TASK_TOOL_NAME,
        "tool_call",
        "tool_search",
      ]);

      const personalPavraSearch = (yield* assistantProxy.call("tool_search", { query: "pavra" }))
        .result?.structuredContent as {
        readonly tools: ReadonlyArray<{
          readonly name: string;
          readonly inputSchema?: unknown;
        }>;
      };
      expect(personalPavraSearch.tools.map((t) => t.name).sort()).toEqual([
        PAVRA_CHAT_TOOL_NAME,
        PAVRA_GOAL_TOOL_NAME,
        PAVRA_MEMORY_TOOL_NAME,
        PAVRA_REMINDER_TOOL_NAME,
        PAVRA_ROUTINE_TOOL_NAME,
        PAVRA_SPACE_TOOL_NAME,
        PAVRA_TASK_TOOL_NAME,
      ]);
      for (const match of personalPavraSearch.tools) {
        expect(match.inputSchema).toMatchObject({ type: "object" });
      }
      expect(Buffer.byteLength(JSON.stringify(personalPavraSearch), "utf8")).toBeLessThanOrEqual(
        8_000,
      );

      const assistantRemindSearch = (yield* assistantProxy.call("tool_search", {
        query: "remind me tomorrow",
      })).result?.structuredContent as {
        readonly tools: ReadonlyArray<{ readonly name: string; readonly inputSchema?: unknown }>;
      };
      expect(assistantRemindSearch.tools[0]).toMatchObject({
        name: PAVRA_REMINDER_TOOL_NAME,
        inputSchema: expect.objectContaining({ type: "object" }),
      });
      expect(assistantRemindSearch.tools.map((t) => t.name)).not.toContain("schedule_task");
      expect(
        (yield* assistantDeferred.call("tool_search", { query: "reminders" })).result
          ?.structuredContent,
      ).toEqual({
        tools: expect.arrayContaining([
          expect.objectContaining({ name: PAVRA_REMINDER_TOOL_NAME }),
        ]),
      });
      const goalSearch = (yield* assistantProxy.call("tool_search", { query: "pavra_goal" })).result
        ?.structuredContent as {
        readonly tools: ReadonlyArray<{ readonly name: string }>;
      };
      expect(goalSearch.tools[0]?.name).toBe(PAVRA_GOAL_TOOL_NAME);
      expect(
        (yield* assistantProxy.call("tool_search", { query: "schedule_task" })).result
          ?.structuredContent,
      ).toEqual({ tools: [] });

      expect(
        (yield* supervisorProxy.call("tool_search", { query: "delegate_task" })).result
          ?.structuredContent,
      ).toEqual({ tools: [] });
      expect(
        (yield* supervisorProxy.call("tool_search", { query: "pavra_task" })).result
          ?.structuredContent,
      ).toEqual({
        tools: [expect.objectContaining({ name: PAVRA_TASK_TOOL_NAME })],
      });
      expect(
        (yield* supervisorProxy.call("tool_search", { query: "pavra" })).result?.structuredContent,
      ).toEqual({
        tools: [expect.objectContaining({ name: PAVRA_TASK_TOOL_NAME })],
      });
      expect(
        (yield* supervisorProxy.call("tool_search", { query: "pavra_goal" })).result
          ?.structuredContent,
      ).toEqual({ tools: [] });
      expect(
        (yield* supervisorProxy.call("tool_search", { query: "pavra_reminder" })).result
          ?.structuredContent,
      ).toEqual({ tools: [] });
      const supervisorRemindSearch = (yield* supervisorProxy.call("tool_search", {
        query: "remind me tomorrow",
      })).result?.structuredContent as {
        readonly tools: ReadonlyArray<{ readonly name: string }>;
      };
      expect(supervisorRemindSearch.tools.map((t) => t.name)).not.toContain(
        PAVRA_REMINDER_TOOL_NAME,
      );
      expect(supervisorRemindSearch.tools.map((t) => t.name)).not.toContain("schedule_task");

      const devNames = (yield* dev.listTools).map((tool) => tool.name);
      expect(devNames).not.toContain(PAVRA_CHAT_TOOL_NAME);
      expect(devNames).not.toContain(PAVRA_ROUTINE_TOOL_NAME);
      expect(devNames).not.toContain(PAVRA_TASK_TOOL_NAME);
      expect(devNames).not.toContain(PAVRA_GOAL_TOOL_NAME);
      expect(devNames).not.toContain(PAVRA_REMINDER_TOOL_NAME);
      expect(devNames).toContain("delegate_task");
      expect(devNames).toContain("t3_thread_launch");
      expect((yield* devProxy.listTools).map((t) => t.name).sort()).toEqual([
        "delegate_task",
        "orchestrator_capabilities",
        "t3_submit_output",
        "task_status",
        "tool_call",
        "tool_search",
      ]);
      expect(
        (yield* devProxy.call("tool_search", { query: "pavra" })).result?.structuredContent,
      ).toEqual({ tools: [] });
      const devRemindSearch = (yield* devProxy.call("tool_search", {
        query: "remind me tomorrow",
      })).result?.structuredContent as {
        readonly tools: ReadonlyArray<{ readonly name: string }>;
      };
      expect(devRemindSearch.tools[0]?.name).toBe("schedule_task");
      expect(devRemindSearch.tools.map((t) => t.name)).not.toContain(PAVRA_REMINDER_TOOL_NAME);
      for (const restricted of [outside, peer, subagent]) {
        const names = (yield* restricted.listTools).map((t) => t.name);
        expect(names).not.toContain(PAVRA_CHAT_TOOL_NAME);
        expect(names).not.toContain(PAVRA_TASK_TOOL_NAME);
        expect(names).not.toContain(PAVRA_GOAL_TOOL_NAME);
        expect(names).not.toContain(PAVRA_REMINDER_TOOL_NAME);
        expect(names).not.toContain(PAVRA_ROUTINE_TOOL_NAME);
      }

      const chatListRes = yield* assistant.call(PAVRA_CHAT_TOOL_NAME, { action: "list" });
      expect(chatListRes.result?.isError).not.toBe(true);
      expect(chatListRes.result?.structuredContent).toEqual({
        message: `chat:${assistantThreadId}:list`,
      });
      const chatReportRes = yield* side.call(PAVRA_CHAT_TOOL_NAME, {
        action: "report",
        requestId: "chat-rep-1",
        summary: "Found root cause in build cache",
      });
      expect(chatReportRes.result?.isError).not.toBe(true);
      expect(chatReportRes.result?.structuredContent).toEqual({
        message: `chat:${sideThreadId}:report`,
      });
      for (const forgedArgs of [
        { action: "list", role: "personal" },
        { action: "list", callerThreadId: sideThreadId },
        { action: "list", environmentId: remoteEnv },
      ]) {
        const forged = yield* assistant.call(PAVRA_CHAT_TOOL_NAME, forgedArgs);
        expect(forged.error?.message).toContain("Unknown argument");
      }
      for (const caller of [supervisor, dev, outside, peer, subagent]) {
        const chatRes = yield* caller.call(PAVRA_CHAT_TOOL_NAME, { action: "list" });
        expect(chatRes.error?.message).toContain("not found");
      }
      for (const staleCaller of [archivedAssistant, endedAssistant]) {
        const staleChat = yield* staleCaller.call(PAVRA_CHAT_TOOL_NAME, { action: "list" });
        expect(staleChat.result?.isError).toBe(true);
        expect(
          yield* decodeOutcome(
            (staleChat.result?.content ?? []).map((part) => part.text ?? "").join(""),
          ),
        ).toMatchObject({ code: "parent_not_active" });
      }

      const notifyRes = yield* assistant.call(PAVRA_TASK_TOOL_NAME, {
        action: "notify",
        machineId: "mac-studio",
        requestId: "req-1",
        text: "Build the release",
      });
      expect(notifyRes.result?.isError).not.toBe(true);
      expect(notifyRes.result?.structuredContent).toEqual({
        message: `ok:${assistantThreadId}:notify`,
      });

      // Legacy supervisor-only `assign`/`report`/`fileNames` actions are omitted from advertised pavra_task schema.
      const legacyAssignRes = yield* supervisorProxy.call("tool_call", {
        name: PAVRA_TASK_TOOL_NAME,
        arguments: {
          action: "assign",
          taskId: "task-42",
          projectId: "proj-1",
          requestId: "req-2",
          text: "Run tests",
        },
      });
      expect(legacyAssignRes.result?.isError === true || legacyAssignRes.error !== undefined).toBe(
        true,
      );

      const statusRes = yield* supervisorProxy.call("tool_call", {
        name: PAVRA_TASK_TOOL_NAME,
        arguments: {
          action: "status",
          taskId: "task-42",
        },
      });
      expect(statusRes.result?.isError).not.toBe(true);
      expect(statusRes.result?.structuredContent).toEqual({
        message: `ok:${supervisorThreadId}:status`,
      });

      expect(dispatchCalls).toEqual([
        {
          callerThreadId: assistantThreadId,
          input: {
            action: "notify",
            machineId: "mac-studio",
            requestId: "req-1",
            text: "Build the release",
          },
        },
        {
          callerThreadId: supervisorThreadId,
          input: {
            action: "status",
            taskId: "task-42",
          },
        },
      ]);

      const listGoalsRes = yield* assistant.call(PAVRA_GOAL_TOOL_NAME, {
        action: "list",
        query: "trip",
        offset: 20,
      });
      expect(listGoalsRes.result?.isError).not.toBe(true);
      expect(listGoalsRes.result?.structuredContent).toEqual({
        message: `plan:${assistantThreadId}:listGoals`,
      });

      const createGoalRes = yield* side.call(PAVRA_GOAL_TOOL_NAME, {
        action: "create",
        requestId: "goal-req-1",
        title: "Book train",
        detail: "Check morning departures",
        spaceId: "space-1",
        taskId: "task-1",
        startAt: "2026-12-16T09:00:00+08:00",
        timeZone: "Asia/Shanghai",
        repeat: "once",
      });
      expect(createGoalRes.result?.isError).not.toBe(true);
      expect(createGoalRes.result?.structuredContent).toEqual({
        message: `plan:${sideThreadId}:create`,
      });

      const listRemindersRes = yield* spaceEditor.call(PAVRA_REMINDER_TOOL_NAME, {
        action: "list",
        query: "train",
        offset: 0,
      });
      expect(listRemindersRes.result?.isError).not.toBe(true);
      expect(listRemindersRes.result?.structuredContent).toEqual({
        message: `plan:${spaceEditorThreadId}:listReminders`,
      });

      const setReminderRes = yield* assistantProxy.call("tool_call", {
        name: PAVRA_REMINDER_TOOL_NAME,
        arguments: {
          action: "set",
          requestId: "rem-req-1",
          goalId: "goal-1",
          startAt: "2026-12-16T01:00:00Z",
          timeZone: "UTC",
          repeat: "daily",
        },
      });
      expect(setReminderRes.result?.isError).not.toBe(true);
      expect(setReminderRes.result?.structuredContent).toEqual({
        message: `plan:${assistantThreadId}:setReminder`,
      });

      expect(planCalls).toEqual([
        {
          callerThreadId: assistantThreadId,
          input: { action: "listGoals", query: "trip", offset: 20 },
        },
        {
          callerThreadId: sideThreadId,
          input: {
            action: "create",
            requestId: "goal-req-1",
            title: "Book train",
            detail: "Check morning departures",
            spaceId: "space-1",
            taskId: "task-1",
            startAt: "2026-12-16T09:00:00+08:00",
            timeZone: "Asia/Shanghai",
            repeat: "once",
          },
        },
        {
          callerThreadId: spaceEditorThreadId,
          input: { action: "listReminders", query: "train", offset: 0 },
        },
        {
          callerThreadId: assistantThreadId,
          input: {
            action: "setReminder",
            requestId: "rem-req-1",
            goalId: "goal-1",
            startAt: "2026-12-16T01:00:00Z",
            timeZone: "UTC",
            repeat: "daily",
          },
        },
      ]);

      const checkSchedule = {
        requestId: "track-1",
        startAt: "2035-06-12T19:00:00+08:00",
        timeZone: "Asia/Shanghai",
        repeat: "daily",
        staleDays: 3,
      };
      const tracked = yield* side.call(PAVRA_GOAL_TOOL_NAME, {
        ...checkSchedule,
        action: "createTracked",
        title: "Android release",
      });
      expect(tracked.result?.structuredContent).toEqual({
        message: `plan:${sideThreadId}:createTracked`,
      });
      const monitor = yield* assistantProxy.call("tool_call", {
        name: PAVRA_GOAL_TOOL_NAME,
        arguments: { ...checkSchedule, action: "track", goalId: "goal-1", repeat: "weekly" },
      });
      expect(monitor.result?.structuredContent).toEqual({
        message: `plan:${assistantThreadId}:track`,
      });
      expect(planCalls.slice(-2)).toEqual([
        {
          callerThreadId: sideThreadId,
          input: { ...checkSchedule, action: "createTracked", title: "Android release" },
        },
        {
          callerThreadId: assistantThreadId,
          input: { ...checkSchedule, action: "track", goalId: "goal-1", repeat: "weekly" },
        },
      ]);
      for (const forgedArgs of [
        { action: "machines", role: "supervisor" },
        { action: "machines", threadId: supervisorThreadId },
        { action: "machines", callerThreadId: supervisorThreadId },
        { action: "machines", environmentId: remoteEnv },
      ]) {
        const forged = yield* assistant.call(PAVRA_TASK_TOOL_NAME, forgedArgs);
        expect(forged.error?.message).toContain("Unknown argument");
      }
      for (const forgedArgs of [
        { action: "list", role: "personal" },
        { action: "list", threadId: sideThreadId },
        { action: "list", callerThreadId: sideThreadId },
        { action: "list", environmentId: remoteEnv },
        { action: "create", requestId: "r-1", title: "X", confirm: true },
        { ...checkSchedule, action: "track", goalId: "goal-1", confirm: true },
      ]) {
        const forged = yield* assistant.call(PAVRA_GOAL_TOOL_NAME, forgedArgs);
        expect(forged.error?.message).toContain("Unknown argument");
      }
      for (const forgedArgs of [
        { action: "list", threadId: sideThreadId },
        { action: "set", requestId: "r-1", goalId: "g-1", title: "New goal" },
        { action: "set", requestId: "r-1", goalId: "g-1", confirm: true },
      ]) {
        const forged = yield* assistant.call(PAVRA_REMINDER_TOOL_NAME, forgedArgs);
        expect(forged.error?.message).toContain("Unknown argument");
      }

      for (const caller of [dev, outside, peer, subagent]) {
        const res = yield* caller.call(PAVRA_TASK_TOOL_NAME, { action: "machines" });
        expect(res.error?.message).toContain("not found");
      }
      for (const caller of [supervisor, dev, outside, peer, subagent]) {
        const goalRes = yield* caller.call(PAVRA_GOAL_TOOL_NAME, { action: "list" });
        expect(goalRes.error?.message).toContain("not found");
        const remRes = yield* caller.call(PAVRA_REMINDER_TOOL_NAME, { action: "list" });
        expect(remRes.error?.message).toContain("not found");
      }
      const supervisorProxyGoal = yield* supervisorProxy.call("tool_call", {
        name: PAVRA_GOAL_TOOL_NAME,
        arguments: { action: "list" },
      });
      expect(supervisorProxyGoal.error?.message).toContain("not found");

      for (const staleCaller of [archivedAssistant, endedAssistant]) {
        const staleGoal = yield* staleCaller.call(PAVRA_GOAL_TOOL_NAME, { action: "list" });
        expect(staleGoal.result?.isError).toBe(true);
        expect(
          yield* decodeOutcome(
            (staleGoal.result?.content ?? []).map((part) => part.text ?? "").join(""),
          ),
        ).toMatchObject({ code: "parent_not_active" });
        const staleRem = yield* staleCaller.call(PAVRA_REMINDER_TOOL_NAME, { action: "list" });
        expect(staleRem.result?.isError).toBe(true);
        expect(
          yield* decodeOutcome(
            (staleRem.result?.content ?? []).map((part) => part.text ?? "").join(""),
          ),
        ).toMatchObject({ code: "parent_not_active" });
      }

      expect(dispatchCalls).toHaveLength(2);
      expect(planCalls).toHaveLength(6);
      const sideNotify = yield* side.call(PAVRA_TASK_TOOL_NAME, {
        action: "notify",
        machineId: "mac-studio",
        requestId: "req-1",
        text: "Run the space tests",
      });
      expect(sideNotify.result?.structuredContent).toEqual({
        message: `ok:${sideThreadId}:notify`,
      });
      expect(dispatchCalls.at(-1)?.callerThreadId).toBe(sideThreadId);
      const routine = {
        requestId: "daily-regression",
        machineId: "a".repeat(64),
        text: "Run the approved test suite",
        startAt: "2031-04-06T21:30:00+08:00",
        timeZone: "Asia/Shanghai",
        repeat: "daily",
      };
      const beforeProposing = dispatchCalls.length;
      for (const scope of [supervisor, dev, peer, subagent, outside]) {
        const result = yield* scope.call(PAVRA_ROUTINE_TOOL_NAME, routine);
        expect(result.result?.structuredContent).not.toMatchObject({
          message: expect.stringContaining("awaiting user authorization"),
        });
      }
      for (const invalid of [
        { repeat: "once" },
        { startAt: "2031-04-06T21:30+01:00" },
        { startAt: "2031-02-30T10:00Z" },
      ]) {
        yield* assistant.call(PAVRA_ROUTINE_TOOL_NAME, { ...routine, ...invalid });
      }
      expect(routineCalls).toEqual([]);
      const proposed = yield* assistantProxy.call("tool_call", {
        name: PAVRA_ROUTINE_TOOL_NAME,
        arguments: routine,
      });
      expect(proposed.result?.isError).not.toBe(true);
      expect(routineCalls).toEqual([
        { threadId: assistantThreadId, startAt: "2031-04-06T13:30:00.000Z" },
      ]);
      yield* assistant.call(PAVRA_TASK_TOOL_NAME, {
        action: "notify",
        machineId: routine.machineId,
        requestId: "req-file",
        text: "test",
        fileNames: ["test.log"],
      });
      // Legacy supervisor-only `report` + `fileNames` are omitted from the advertised pavra_task schema.
      const legacyReportRes = yield* supervisor.call(PAVRA_TASK_TOOL_NAME, {
        action: "report",
        taskId: "task-42",
        text: "verified",
        fileNames: ["test.log"],
      });
      expect(legacyReportRes.result?.isError === true || legacyReportRes.error !== undefined).toBe(
        true,
      );
      expect(dispatchCalls).toHaveLength(beforeProposing);

      const proxyBlocked = yield* supervisorProxy.call("tool_call", {
        name: "delegate_task",
        arguments: {},
      });
      expect(proxyBlocked.result?.isError).toBe(true);
      expect(proxyBlocked.result?.structuredContent).toMatchObject({
        code: "capability_denied",
      });
      expect(proxyBlocked.result?.content?.[0]?.text).not.toContain("Expected inputSchema:");
      expect(executed).toEqual(["preview_status", "device_open", "preview_status", "device_open"]);
      expect(forwarded).toEqual([]);
    }),
  ).pipe(
    Effect.provide(
      McpSessionRegistry.layer.pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.succeed(
            ServerEnvironment.ServerEnvironment,
            ServerEnvironment.ServerEnvironment.of({
              getEnvironmentId: Effect.succeed(localEnv),
              getDescriptor: Effect.die("unused"),
            }),
          ),
        ),
      ),
    ),
  ),
);

it.effect(
  "enforces caller identity and live local thread checks behind discovery on pavra_task",
  () =>
    Effect.gen(function* () {
      const dispatchCalls: Array<ThreadId> = [];
      const envLayer = Layer.mergeAll(
        McpToolAccess.HandlersLayer.layer(PavraHandlers.layer),
        Layer.succeed(
          PavraDispatch.PavraDispatch,
          PavraDispatch.PavraDispatch.of({
            run: (callerThreadId, input) => {
              dispatchCalls.push(callerThreadId);
              if (input.action === "cancel" && input.taskId === "missing") {
                return Effect.fail(
                  new OrchestratorMcpFailure({ code: "task_not_found", message: "Unknown task." }),
                );
              }
              return Effect.succeed({ message: `handled:${callerThreadId}` });
            },
          }),
        ),
        Layer.succeed(PavraPlanning.PavraRoutineProposals, {
          propose: () => Effect.die("Unexpected routine proposal"),
        }),
        Layer.succeed(
          PavraPlanning.PavraPlanning,
          PavraPlanning.PavraPlanning.of({ run: () => Effect.die("unused") }),
        ),
        Layer.succeed(
          PavraMemoryService.PavraMemoryMcp,
          PavraMemoryService.PavraMemoryMcp.of({ query: () => Effect.die("unused") }),
        ),
        Layer.succeed(
          PavraChatService.PavraChatMcp,
          PavraChatService.PavraChatMcp.of({ run: () => Effect.die("unused") }),
        ),
        Layer.succeed(
          PavraSpaceService.PavraSpaceMcp,
          PavraSpaceService.PavraSpaceMcp.of({ run: () => Effect.die("unused") }),
        ),
        threadsLayerFor(baseShells),
      );

      const invokeDirect = (scope: McpInvocationContext.McpInvocationScope, input: object) =>
        PavraToolkit.pipe(
          Effect.flatMap((built) =>
            built
              .handle(PAVRA_TASK_TOOL_NAME, input as never)
              .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
          ),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provide(envLayer),
        );

      const rejectedCases: ReadonlyArray<
        readonly [string, McpInvocationContext.McpInvocationScope, string]
      > = [
        ["outside client", clientScope(), "thread_credential_required"],
        ["peer client", clientScope({ linked: true }), "thread_credential_required"],
        ["read-only client", clientScope({ access: "read-only" }), "thread_credential_required"],
        [
          "threadless scope",
          {
            environmentId: localEnv,
            requestNamespace: "none",
            thread: undefined,
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          },
          "thread_credential_required",
        ],
        [
          "mixed thread and client scope",
          threadScope(assistantThreadId, {
            client: { sessionId: "s", label: "peer", access: "full-access", linked: true },
          }),
          "capability_denied",
        ],
        [
          "subagent caller",
          threadScope(assistantThreadId, { subagent: true }),
          "capability_denied",
        ],
        [
          "side chat subagent caller",
          threadScope(sideThreadId, { subagent: true }),
          "capability_denied",
        ],
        ["ordinary dev thread", threadScope(devThreadId), "capability_denied"],
        ["peer-originated thread", threadScope(linkedAssistantThreadId), "capability_denied"],
        ["ended assistant thread", threadScope(endedAssistantThreadId), "parent_not_active"],
        [
          "archived supervisor thread",
          threadScope(archivedSupervisorThreadId),
          "parent_not_active",
        ],
        ["deleted assistant thread", threadScope(deletedAssistantThreadId), "thread_not_found"],
        ["missing assistant thread", threadScope(missingAssistantThreadId), "thread_not_found"],
        [
          "mismatched provider instance",
          threadScope(assistantThreadId, { providerInstanceId: ProviderInstanceId.make("claude") }),
          "parent_not_active",
        ],
        [
          "credential without orchestration capability",
          threadScope(assistantThreadId, { capabilities: new Set(["preview"]) }),
          "capability_denied",
        ],
      ];

      for (const [label, scope, expectedCode] of rejectedCases) {
        const { result } = yield* invokeDirect(scope, { action: "machines" });
        expect(result, label).toMatchObject({ code: expectedCode });
      }
      expect(dispatchCalls).toEqual([]);

      const okPersonal = yield* invokeDirect(threadScope(assistantThreadId), {
        action: "machines",
      });
      expect(okPersonal.result).toEqual({ message: `handled:${assistantThreadId}` });

      const okSideChat = yield* invokeDirect(threadScope(sideThreadId), {
        action: "notify",
        machineId: "mac-studio",
        requestId: "side-req-1",
        text: "Check Mac disk space",
      });
      expect(okSideChat.result).toEqual({ message: `handled:${sideThreadId}` });

      const okSupervisor = yield* invokeDirect(threadScope(supervisorThreadId), {
        action: "projects",
      });
      expect(okSupervisor.result).toEqual({ message: `handled:${supervisorThreadId}` });

      const propagated = yield* invokeDirect(threadScope(supervisorThreadId), {
        action: "cancel",
        taskId: "missing",
      });
      expect(propagated.result).toMatchObject({ code: "task_not_found", message: "Unknown task." });
      expect(dispatchCalls).toEqual([
        assistantThreadId,
        sideThreadId,
        supervisorThreadId,
        supervisorThreadId,
      ]);
    }),
);

it.effect("rejects invalid callers and ambiguous plans before invoking planning tools", () =>
  Effect.gen(function* () {
    const envLayer = Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(PavraHandlers.layer),
      Layer.succeed(
        PavraDispatch.PavraDispatch,
        PavraDispatch.PavraDispatch.of({ run: () => Effect.die("unused") }),
      ),
      Layer.succeed(PavraPlanning.PavraRoutineProposals, {
        propose: () => Effect.die("Unexpected routine proposal"),
      }),
      Layer.succeed(
        PavraPlanning.PavraPlanning,
        PavraPlanning.PavraPlanning.of({
          run: () => Effect.die("rejected calls must not reach the workspace"),
        }),
      ),
      Layer.succeed(
        PavraMemoryService.PavraMemoryMcp,
        PavraMemoryService.PavraMemoryMcp.of({
          query: () => Effect.die("rejected calls must not reach memory"),
        }),
      ),
      Layer.succeed(
        PavraChatService.PavraChatMcp,
        PavraChatService.PavraChatMcp.of({
          run: () => Effect.die("rejected calls must not reach chat hub"),
        }),
      ),
      Layer.succeed(
        PavraSpaceService.PavraSpaceMcp,
        PavraSpaceService.PavraSpaceMcp.of({
          run: () => Effect.die("rejected calls must not reach space"),
        }),
      ),
      threadsLayerFor(baseShells),
    );

    const invokeDirect = (
      toolName:
        | typeof PAVRA_CHAT_TOOL_NAME
        | typeof PAVRA_GOAL_TOOL_NAME
        | typeof PAVRA_REMINDER_TOOL_NAME,
      scope: McpInvocationContext.McpInvocationScope,
      input: object,
    ) =>
      PavraToolkit.pipe(
        Effect.flatMap((built) =>
          built
            .handle(toolName, input as never)
            .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
        ),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provide(envLayer),
      );

    const rejectedCallers: ReadonlyArray<
      readonly [string, McpInvocationContext.McpInvocationScope, string]
    > = [
      ["outside client", clientScope(), "thread_credential_required"],
      ["peer client", clientScope({ linked: true }), "thread_credential_required"],
      ["read-only client", clientScope({ access: "read-only" }), "thread_credential_required"],
      [
        "threadless scope",
        {
          environmentId: localEnv,
          requestNamespace: "none",
          thread: undefined,
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        },
        "thread_credential_required",
      ],
      [
        "mixed thread and client scope",
        threadScope(assistantThreadId, {
          client: { sessionId: "s", label: "peer", access: "full-access", linked: true },
        }),
        "capability_denied",
      ],
      [
        "main subagent caller",
        threadScope(assistantThreadId, { subagent: true }),
        "capability_denied",
      ],
      [
        "side chat subagent caller",
        threadScope(sideThreadId, { subagent: true }),
        "capability_denied",
      ],
      [
        "space editor subagent caller",
        threadScope(spaceEditorThreadId, { subagent: true }),
        "capability_denied",
      ],
      ["supervisor thread", threadScope(supervisorThreadId), "capability_denied"],
      ["ordinary dev thread", threadScope(devThreadId), "capability_denied"],
      ["peer-originated thread", threadScope(linkedAssistantThreadId), "capability_denied"],
      ["ended assistant thread", threadScope(endedAssistantThreadId), "parent_not_active"],
      ["archived assistant thread", threadScope(archivedAssistantThreadId), "parent_not_active"],
      ["archived side chat", threadScope(archivedSideThreadId), "parent_not_active"],
      ["deleted assistant thread", threadScope(deletedAssistantThreadId), "thread_not_found"],
      ["missing assistant thread", threadScope(missingAssistantThreadId), "thread_not_found"],
      [
        "mismatched provider instance",
        threadScope(assistantThreadId, { providerInstanceId: ProviderInstanceId.make("claude") }),
        "parent_not_active",
      ],
      [
        "credential without orchestration capability",
        threadScope(assistantThreadId, { capabilities: new Set(["preview"]) }),
        "capability_denied",
      ],
    ];

    for (const [label, scope, expectedCode] of rejectedCallers) {
      const chatList = yield* invokeDirect(PAVRA_CHAT_TOOL_NAME, scope, { action: "list" });
      expect(chatList.result, `chat:${label}`).toMatchObject({ code: expectedCode });
      const goalList = yield* invokeDirect(PAVRA_GOAL_TOOL_NAME, scope, { action: "list" });
      expect(goalList.result, `goal:${label}`).toMatchObject({ code: expectedCode });
      const remList = yield* invokeDirect(PAVRA_REMINDER_TOOL_NAME, scope, { action: "list" });
      expect(remList.result, `reminder:${label}`).toMatchObject({ code: expectedCode });
    }

    const personal = threadScope(assistantThreadId);
    const write = { requestId: "one", goalId: "goal-1" };
    for (const input of [
      { action: "list", requestId: "one" },
      { action: "create", title: "Ship" },
      { action: "create", requestId: "one", title: "Ship", startAt: "2027-01-15T12:00:00Z" },
      { action: "update", ...write, title: "Ship", spaceId: "other" },
      { action: "complete", ...write, taskId: "other" },
      { action: "linkTask", ...write },
      { action: "track", ...write },
      {
        action: "track",
        ...write,
        startAt: "2035-01-01T15:00:00Z",
        timeZone: "UTC",
        repeat: "once",
      },
      { action: "createTracked", title: "new", requestId: "x" },
      { action: "list", staleDays: 1 },
      { action: "create", title: "new", requestId: "x", staleDays: 7 },
    ]) {
      const { result } = yield* invokeDirect(PAVRA_GOAL_TOOL_NAME, personal, input);
      expect(result).toMatchObject({ code: "invalid_request" });
    }
    for (const input of [
      { action: "set", ...write, timeZone: "UTC", repeat: "daily" },
      { action: "set", ...write, startAt: "2027-01-15T12:00:00", timeZone: "UTC", repeat: "once" },
      { action: "acknowledge", goalId: "goal-1" },
      { action: "cancel", ...write, query: "another" },
    ]) {
      const { result } = yield* invokeDirect(PAVRA_REMINDER_TOOL_NAME, personal, input);
      expect(result).toMatchObject({ code: "invalid_request" });
    }
  }),
);

it.effect(
  "blocks Pavra roles from bypassing hierarchy while leaving normal dev threads unchanged",
  () => {
    const executed: Array<string> = [];
    const forwarded: Array<string> = [];

    const callTool = (
      name: string,
      scope: McpInvocationContext.McpInvocationScope,
      args: Record<string, unknown> = {},
    ) =>
      McpServer.McpServer.pipe(
        Effect.flatMap((server) => server.callTool({ name, arguments: args })),
        Effect.flatMap(({ content }) =>
          decodeOutcome(content.map((part) => (part.type === "text" ? part.text : "")).join("")),
        ),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );

    return Effect.gen(function* () {
      for (const roleScope of [
        threadScope(assistantThreadId),
        threadScope(supervisorThreadId),
        threadScope(sideThreadId),
      ]) {
        for (const toolName of PAVRA_BLOCKED_ORCHESTRATION_TOOLS) {
          const outcome = yield* callTool(toolName, roleScope, {});
          const serialized = JSON.stringify(outcome);
          expect(serialized).toContain(PAVRA_TASK_TOOL_NAME);
          if (roleScope.thread?.threadId === supervisorThreadId) {
            expect(serialized).not.toContain(PAVRA_GOAL_TOOL_NAME);
            expect(serialized).not.toContain(PAVRA_REMINDER_TOOL_NAME);
          } else {
            expect(serialized).toContain(PAVRA_GOAL_TOOL_NAME);
            expect(serialized).toContain(PAVRA_REMINDER_TOOL_NAME);
          }
          expect(outcome, `${roleScope.thread?.threadId}:${toolName}`).toMatchObject({
            code: "capability_denied",
          });
        }
        const crossMachineRead = yield* callTool("local_read_probe", roleScope, {
          environmentId: remoteEnv,
        });
        expect(crossMachineRead).toMatchObject({ code: "capability_denied" });

        const otherThreadWrite = yield* callTool("t3_thread_organize", roleScope, {
          threadId: targetThreadId,
        });
        expect(otherThreadWrite).toMatchObject({ code: "capability_denied" });
      }
      expect(
        yield* callTool("t3_thread_organize", threadScope(sideThreadId), {
          threadId: assistantThreadId,
        }),
      ).toMatchObject({ code: "capability_denied" });
      expect(executed).toEqual([]);
      expect(forwarded).toEqual([]);

      // Non-allowlisted tools (local_read_probe, t3_thread_organize) are denied on Pavra assistant/supervisor threads,
      // while explicitly allowlisted tools (send_to_user) remain permitted.
      expect(yield* callTool("local_read_probe", threadScope(assistantThreadId), {})).toMatchObject(
        { code: "capability_denied" },
      );
      expect(
        yield* callTool("local_read_probe", threadScope(assistantThreadId), {
          environmentId: localEnv,
        }),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* callTool("t3_thread_organize", threadScope(assistantThreadId), {}),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* callTool("t3_thread_organize", threadScope(supervisorThreadId), {
          threadId: supervisorThreadId,
        }),
      ).toMatchObject({ code: "capability_denied" });
      expect(yield* callTool("send_to_user", threadScope(assistantThreadId), {})).toEqual({
        ran: "send_to_user",
      });

      // Pavra workers (by prefix or pavraWorker credential metadata) are denied all orchestration and cross-thread tools.
      const workerScopes: ReadonlyArray<McpInvocationContext.McpInvocationScope> = [
        threadScope(workerPrefixThreadId),
        threadScope(workerMetaThreadId, { pavraWorker: true }),
      ];
      for (const workerScope of workerScopes) {
        for (const toolName of PAVRA_BLOCKED_ORCHESTRATION_TOOLS) {
          expect(yield* callTool(toolName, workerScope, {})).toMatchObject({
            code: "capability_denied",
          });
        }
        expect(yield* callTool("local_read_probe", workerScope, {})).toMatchObject({
          code: "capability_denied",
        });
        expect(yield* callTool("send_to_user", workerScope, {})).toEqual({
          ran: "send_to_user",
        });
        for (const allowedWorkerTool of workerBrowserDeviceProbeNames) {
          expect(yield* callTool(allowedWorkerTool, workerScope, {})).toEqual({
            ran: allowedWorkerTool,
          });
        }
      }
      for (const workerOnlyTool of workerBrowserDeviceProbeNames) {
        expect(yield* callTool(workerOnlyTool, threadScope(assistantThreadId), {})).toMatchObject({
          code: "capability_denied",
        });
      }

      const dev = threadScope(devThreadId);
      expect(yield* callTool("t3_thread_organize", dev, { threadId: sideThreadId })).toMatchObject({
        code: "capability_denied",
      });
      expect(yield* callTool("t3_thread_read", dev, { threadId: targetThreadId })).toEqual({
        ran: "t3_thread_read",
      });
      expect(yield* callTool("delegate_task", dev, {})).toEqual({ ran: "delegate_task" });
      expect(yield* callTool("t3_thread_launch", dev, {})).toEqual({ ran: "t3_thread_launch" });
      expect(yield* callTool("t3_thread_send", dev, {})).toEqual({ ran: "t3_thread_send" });
      expect(yield* callTool("create_threads", dev, {})).toEqual({ ran: "create_threads" });
      expect(yield* callTool("t3_thread_handoff", dev, {})).toEqual({ ran: "t3_thread_handoff" });
      expect(yield* callTool("t3_environment_links", dev, {})).toEqual({
        ran: "t3_environment_links",
      });
      expect(yield* callTool("t3_project_list", dev, { environmentId: remoteEnv })).toEqual({
        ran: `forwarded:t3_project_list@${remoteEnv}`,
      });
      expect(yield* callTool("t3_thread_organize", dev, { threadId: targetThreadId })).toEqual({
        ran: "t3_thread_organize",
      });
      expect(forwarded).toEqual([`t3_project_list@${remoteEnv}`]);
    }).pipe(
      Effect.provide(
        makeProbeLayer(executed, forwarded).pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(threadsLayerFor(baseShells)),
        ),
      ),
    );
  },
);

it("matches real registered T3 orchestration tool names in PAVRA_BLOCKED_ORCHESTRATION_TOOLS", () => {
  const realToolNames = new Set([
    ...Object.keys(OrchestratorToolkit.tools),
    ...Object.keys(ThreadToolkit.tools),
    ...Object.keys(ProjectToolkit.tools),
    ...Object.keys(AttachmentToolkit.tools),
    ...Object.keys(EnvironmentToolkit.tools),
    ...Object.keys(FeedbackToolkit.tools),
    ...Object.keys(HomeWidgetToolkit.tools),
    ...Object.keys(PreviewControlsToolkit.tools),
    ...Object.keys(ThemeToolkit.tools),
    ...Object.keys(WorktreeToolkit.tools),
    ...Object.keys(WorkflowToolkit.tools),
  ]);
  for (const name of Object.keys(HomeWidgetToolkit.tools)) {
    expect(PAVRA_BLOCKED_ORCHESTRATION_TOOLS.has(name), name).toBe(true);
  }
  for (const blocked of PAVRA_BLOCKED_ORCHESTRATION_TOOLS) {
    expect(realToolNames.has(blocked), blocked).toBe(true);
  }
  expect(PAVRA_BLOCKED_ORCHESTRATION_TOOLS.has(PAVRA_CHAT_TOOL_NAME)).toBe(false);
  expect(PAVRA_BLOCKED_ORCHESTRATION_TOOLS.has(PAVRA_TASK_TOOL_NAME)).toBe(false);
  expect(PAVRA_BLOCKED_ORCHESTRATION_TOOLS.has(PAVRA_GOAL_TOOL_NAME)).toBe(false);
  expect(PAVRA_BLOCKED_ORCHESTRATION_TOOLS.has(PAVRA_REMINDER_TOOL_NAME)).toBe(false);
});

it.effect(
  "injects goal and reminder guidance only into active personal chats without adding text to supervisor or ordinary threads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-turn-guidance-" });
        const personalHome = assistantHome(stateDir, "personal");
        const supervisorHome = assistantHome(stateDir, "supervisor");
        const personalBinding = {
          ...(yield* Effect.promise(personalHome.initialize)),
          launched: true,
        };
        yield* Effect.promise(() => personalHome.storeBinding(personalBinding));
        const supervisorBinding = yield* Effect.promise(supervisorHome.initialize);
        const activeSideId = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}11111111-1111-4111-8111-111111111111`,
        );
        const archivedSideId = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}22222222-2222-4222-8222-222222222222`,
        );
        const activeSideDir = yield* Effect.promise(() =>
          sideChatHome(stateDir, personalBinding, activeSideId, true),
        );
        const archivedSideDir = yield* Effect.promise(() =>
          sideChatHome(stateDir, personalBinding, archivedSideId, true),
        );
        const store = assistantWorkspaceStore(stateDir);
        const initialWorkspace = yield* Effect.promise(() => store.read(personalBinding));
        yield* Effect.promise(() =>
          store.write(personalBinding, {
            ...initialWorkspace,
            chats: [
              {
                threadId: activeSideId,
                title: "Trip",
                spaceId: null,
                archived: false,
                updatedAt: "2026-12-15T00:00:00.000Z",
              },
              {
                threadId: archivedSideId,
                title: "Old",
                spaceId: null,
                archived: true,
                updatedAt: "2026-12-15T00:00:00.000Z",
              },
            ],
          }),
        );

        const mainTurn = {
          stateDir,
          cwd: personalHome.directory(personalBinding),
          thread: {
            id: personalBinding.threadId,
            projectId: personalBinding.projectId,
            worktreePath: null,
          },
        };
        const activeSideTurn = {
          stateDir,
          cwd: activeSideDir,
          thread: {
            id: activeSideId,
            projectId: sideChatProjectId(personalBinding, activeSideId),
            worktreePath: null,
          },
        };
        const archivedSideTurn = {
          stateDir,
          cwd: archivedSideDir,
          thread: {
            id: archivedSideId,
            projectId: sideChatProjectId(personalBinding, archivedSideId),
            worktreePath: null,
          },
        };

        // Standalone personal chats get planning guidance without mentioning pavra_task.
        for (const standalone of [
          yield* assistantTurnContext(mainTurn),
          yield* assistantTurnContext(activeSideTurn),
        ]) {
          expect(standalone).toContain(PAVRA_GOAL_TOOL_NAME);
          expect(standalone).toContain(PAVRA_REMINDER_TOOL_NAME);
          expect(standalone).toContain("pending proposal");
          expect(standalone).toContain(
            "Shared goals are visible across all personal assistant chats",
          );
          expect(standalone).toContain("reminders stay in this chat");
          expect(standalone).not.toContain(PAVRA_TASK_TOOL_NAME);
        }
        expect(yield* assistantTurnContext(archivedSideTurn)).toContain(
          "do not propose goal or reminder changes",
        );

        // Ordinary threads never receive any injected context.
        expect(
          yield* assistantTurnContext({
            stateDir,
            cwd: stateDir,
            thread: { id: devThreadId, projectId: ProjectId.make("project-1"), worktreePath: null },
          }),
        ).toBe("");

        // The host owns the personal role. A pre-existing supervisor may only run on a member.
        const secretsDir = path.join(stateDir, "secrets");
        yield* fs.makeDirectory(secretsDir, { recursive: true });
        const configure = (role: "coordinator" | "member") =>
          fs.writeFileString(
            path.join(secretsDir, "pavra-network.json"),
            JSON.stringify({
              version: 1,
              name: "Test machine",
              role,
              members: [],
              projects: [],
              secretKey: "11".repeat(32),
              registrationKey: "22".repeat(32),
              relayUrl: "ws://127.0.0.1:24931",
            }),
            { mode: 0o600 },
          );
        yield* configure("coordinator");
        for (const boundPersonal of [
          yield* assistantTurnContext(mainTurn),
          yield* assistantTurnContext(activeSideTurn),
        ]) {
          expect(boundPersonal).toContain(PAVRA_GOAL_TOOL_NAME);
          expect(boundPersonal).toContain(PAVRA_REMINDER_TOOL_NAME);
          expect(boundPersonal).toContain(PAVRA_TASK_TOOL_NAME);
          expect(boundPersonal).toContain("never trigger or cancel machine work");
        }
        const archivedBound = yield* assistantTurnContext(archivedSideTurn);
        expect(archivedBound).toContain(
          "do not start new machine tasks, edit machine notes, or propose goal or reminder changes",
        );
        expect(archivedBound).not.toContain(PAVRA_GOAL_TOOL_NAME);

        const supervisorTurn = {
          stateDir,
          cwd: supervisorHome.directory(supervisorBinding),
          thread: {
            id: supervisorBinding.threadId,
            projectId: supervisorBinding.projectId,
            worktreePath: null,
          },
        };
        expect(yield* Effect.isFailure(assistantTurnContext(supervisorTurn))).toBe(true);
        yield* configure("member");
        expect(yield* Effect.isFailure(assistantTurnContext(mainTurn))).toBe(true);
        const supervisorContext = yield* assistantTurnContext(supervisorTurn);
        expect(supervisorContext).toContain(PAVRA_TASK_TOOL_NAME);
        expect(supervisorContext).not.toContain(PAVRA_GOAL_TOOL_NAME);
        expect(supervisorContext).not.toContain(PAVRA_REMINDER_TOOL_NAME);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("omits linked-environment hints from threadNotFound for Pavra agent threads", () =>
  Effect.gen(function* () {
    const threads = {
      getThreadShell: (id: ThreadId) => Effect.succeed(baseShells.get(id) ?? null),
    };
    const missing = ThreadId.make("thread:does-not-exist");
    const pavraError = yield* threadNotFound(
      threads,
      threadScope(assistantThreadId),
      missing,
      "The thread was not found.",
    ).pipe(Effect.flip);
    expect(pavraError.message).not.toContain("t3_environment_links");

    const devError = yield* threadNotFound(
      threads,
      threadScope(devThreadId),
      missing,
      "The thread was not found.",
    ).pipe(Effect.flip);
    expect(devError.message).toContain("t3_environment_links");
  }),
);
