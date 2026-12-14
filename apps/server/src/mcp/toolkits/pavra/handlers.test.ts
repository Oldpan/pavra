import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  PAVRA_ASSISTANT_THREAD_PREFIX,
  PAVRA_SIDE_CHAT_PREFIX,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PavraDispatch from "../../../pavra/PavraDispatch.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell, threadsLayerFor } from "../../McpToolAccess.testkit.ts";
import { PAVRA_BLOCKED_ORCHESTRATION_TOOLS, PAVRA_TASK_TOOL_NAME } from "../../pavraPolicy.ts";
import { threadNotFound } from "../../threadAccess.ts";
import { AttachmentToolkit } from "../attachment/tools.ts";
import { EnvironmentToolkit } from "../environment/tools.ts";
import { OrchestratorToolkit } from "../orchestrator/tools.ts";
import { ProjectToolkit } from "../project/tools.ts";
import { ThreadToolkit } from "../thread/tools.ts";
import { WorkflowToolkit } from "../workflow/tools.ts";
import { WorktreeToolkit } from "../worktree/tools.ts";
import * as PavraHandlers from "./handlers.ts";
import { PavraToolkit } from "./tools.ts";

const localEnv = EnvironmentId.make("environment:pavra-local");
const remoteEnv = EnvironmentId.make("environment:pavra-remote");
const assistantThreadId = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}personal-1`);
const sideThreadId = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}bd1429ea-dd44-41dd-979d-9abb961cf49c`);
const supervisorThreadId = ThreadId.make(`${PAVRA_SUPERVISOR_THREAD_PREFIX}work-1`);
const devThreadId = ThreadId.make("thread:dev-1");
const targetThreadId = ThreadId.make("thread:target-1");
const endedAssistantThreadId = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}ended`);
const archivedSupervisorThreadId = ThreadId.make(`${PAVRA_SUPERVISOR_THREAD_PREFIX}archived`);
const deletedAssistantThreadId = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}deleted`);
const missingAssistantThreadId = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}missing`);
const linkedAssistantThreadId = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}linked-origin`);

const baseShells = new Map([
  [assistantThreadId, liveThreadShell(assistantThreadId, { runtimeMode: "approval-required" })],
  [sideThreadId, liveThreadShell(sideThreadId, { runtimeMode: "approval-required" })],
  [supervisorThreadId, liveThreadShell(supervisorThreadId, { runtimeMode: "approval-required" })],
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

const blockedProbeTools = Array.from(PAVRA_BLOCKED_ORCHESTRATION_TOOLS, (name) =>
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

const ProbeToolkit = Toolkit.make(
  ...blockedProbeTools,
  allowedReadTool,
  allowedWriteThreadTool,
  allowedOwnTool,
);

const makePeerForwardingStub = (forwarded: Array<string>) =>
  Layer.succeed(
    PeerForwarding.PeerForwarding,
    PeerForwarding.PeerForwarding.of({
      call: (_scope, tool, environmentId) =>
        Effect.sync(() => {
          forwarded.push(`${tool.name}@${environmentId}`);
          return { ran: `forwarded:${tool.name}@${environmentId}` } as never;
        }),
      readThread: () => Effect.die("unused"),
      interruptThread: () => Effect.die("unused"),
      waitForThread: () => Effect.die("unused"),
      links: () => Effect.die("unused"),
    }),
  );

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
    handlers[name] = McpToolAccess.reads(() =>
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
  ).pipe(Layer.provide(makePeerForwardingStub(forwarded)));
};

it.effect("discovers and invokes pavra_task end-to-end over HTTP MCP only for Pavra threads", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const dispatchCalls: Array<{
        readonly callerThreadId: ThreadId;
        readonly input: PavraDispatch.PavraTaskInput;
      }> = [];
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
      const sideTools = (yield* side.listTools).map((tool) => tool.name);
      expect(sideTools).toContain(PAVRA_TASK_TOOL_NAME);
      for (const blocked of PAVRA_BLOCKED_ORCHESTRATION_TOOLS) {
        expect(sideTools).not.toContain(blocked);
      }
      const assistantDeferred = yield* openSession(
        assistantCred.config.authorizationHeader,
        "deferred",
      );
      const supervisorProxy = yield* openSession(
        supervisorCred.config.authorizationHeader,
        "deferred-proxy",
      );
      const dev = yield* openSession(devCred.config.authorizationHeader);
      const devProxy = yield* openSession(devCred.config.authorizationHeader, "deferred-proxy");
      const outside = yield* openSession("Bearer outsideToken");
      const peer = yield* openSession("Bearer peerToken");
      const subagent = yield* openSession(subagentCred.config.authorizationHeader);

      const assistantTools = yield* assistant.listTools;
      const assistantNames = assistantTools.map((tool) => tool.name);
      expect(assistantNames).toContain(PAVRA_TASK_TOOL_NAME);
      expect(assistantNames).toContain("local_read_probe");
      for (const tool of [
        "t3_thread_read",
        "t3_thread_wait",
        "t3_thread_search",
        "t3_queue",
        "t3_project_list",
      ]) {
        expect(assistantNames).not.toContain(tool);
        expect(sideTools).not.toContain(tool);
      }
      expect(assistantNames).toContain("send_to_user");
      for (const blocked of PAVRA_BLOCKED_ORCHESTRATION_TOOLS) {
        expect(assistantNames).not.toContain(blocked);
      }

      const pavraTool = assistantTools.find((tool) => tool.name === PAVRA_TASK_TOOL_NAME);
      expect(pavraTool?.description).toContain("machines");
      expect(pavraTool?.description).toContain("notify");
      expect(pavraTool?.description).toContain("projects");
      expect(pavraTool?.description).toContain("assign");
      expect(pavraTool?.description).toContain("report");
      expect(pavraTool?.description).toContain("status");
      expect(pavraTool?.description).toContain("cancel");
      expect(pavraTool?.description).toContain("requestId");
      expect(pavraTool?.description).toContain("never creates a supervisor");
      const properties = Object.keys(pavraTool?.inputSchema?.properties ?? {}).sort();
      expect(properties).toEqual([
        "action",
        "machineId",
        "projectId",
        "requestId",
        "taskId",
        "text",
      ]);

      expect((yield* assistantDeferred.listTools).map((t) => t.name).sort()).toEqual([
        PAVRA_TASK_TOOL_NAME,
        "tool_search",
      ]);
      expect((yield* supervisorProxy.listTools).map((t) => t.name).sort()).toEqual([
        PAVRA_TASK_TOOL_NAME,
        "tool_call",
        "tool_search",
      ]);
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

      const devNames = (yield* dev.listTools).map((tool) => tool.name);
      expect(devNames).not.toContain(PAVRA_TASK_TOOL_NAME);
      expect(devNames).toContain("delegate_task");
      expect(devNames).toContain("t3_thread_launch");
      expect((yield* devProxy.listTools).map((t) => t.name).sort()).toEqual([
        "delegate_task",
        "task_status",
        "tool_call",
        "tool_search",
      ]);
      expect(
        (yield* devProxy.call("tool_search", { query: "pavra" })).result?.structuredContent,
      ).toEqual({ tools: [] });
      expect((yield* outside.listTools).map((t) => t.name)).not.toContain(PAVRA_TASK_TOOL_NAME);
      expect((yield* peer.listTools).map((t) => t.name)).not.toContain(PAVRA_TASK_TOOL_NAME);
      expect((yield* subagent.listTools).map((t) => t.name)).not.toContain(PAVRA_TASK_TOOL_NAME);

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

      const assignRes = yield* supervisorProxy.call("tool_call", {
        name: PAVRA_TASK_TOOL_NAME,
        arguments: {
          action: "assign",
          taskId: "task-42",
          projectId: "proj-1",
          requestId: "req-2",
          text: "Run tests",
        },
      });
      expect(assignRes.result?.isError).not.toBe(true);
      expect(assignRes.result?.structuredContent).toEqual({
        message: `ok:${supervisorThreadId}:assign`,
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
            action: "assign",
            taskId: "task-42",
            projectId: "proj-1",
            requestId: "req-2",
            text: "Run tests",
          },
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

      for (const caller of [dev, outside, peer, subagent]) {
        const res = yield* caller.call(PAVRA_TASK_TOOL_NAME, { action: "machines" });
        expect(res.error?.message).toContain("not found");
      }
      expect(dispatchCalls).toHaveLength(2);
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

      const proxyBlocked = yield* supervisorProxy.call("tool_call", {
        name: "delegate_task",
        arguments: {},
      });
      expect(proxyBlocked.result?.isError).toBe(true);
      expect(proxyBlocked.result?.structuredContent).toMatchObject({
        code: "capability_denied",
      });
      expect(proxyBlocked.result?.content?.[0]?.text).not.toContain("Expected inputSchema:");
      expect(executed).toEqual([]);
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
          expect(JSON.stringify(outcome)).toContain(PAVRA_TASK_TOOL_NAME);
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

      expect(yield* callTool("local_read_probe", threadScope(assistantThreadId), {})).toEqual({
        ran: "local_read_probe",
      });
      expect(
        yield* callTool("local_read_probe", threadScope(assistantThreadId), {
          environmentId: localEnv,
        }),
      ).toEqual({ ran: "local_read_probe" });
      expect(yield* callTool("t3_thread_organize", threadScope(assistantThreadId), {})).toEqual({
        ran: "t3_thread_organize",
      });
      expect(
        yield* callTool("t3_thread_organize", threadScope(supervisorThreadId), {
          threadId: supervisorThreadId,
        }),
      ).toEqual({ ran: "t3_thread_organize" });
      expect(yield* callTool("send_to_user", threadScope(assistantThreadId), {})).toEqual({
        ran: "send_to_user",
      });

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
    ...Object.keys(WorktreeToolkit.tools),
    ...Object.keys(WorkflowToolkit.tools),
  ]);
  for (const blocked of PAVRA_BLOCKED_ORCHESTRATION_TOOLS) {
    expect(realToolNames.has(blocked), blocked).toBe(true);
  }
  expect(PAVRA_BLOCKED_ORCHESTRATION_TOOLS.has(PAVRA_TASK_TOOL_NAME)).toBe(false);
});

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
