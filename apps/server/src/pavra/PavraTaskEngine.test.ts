// oxlint-disable effecttsgo/node-builtin-import -- Verify real atomic ledger writes, inodes and v1 file compatibility on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  IsoDateTime,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2PavraWorker,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PAVRA_TASK_HISTORY_MAX,
  PAVRA_WORK_REPORTS_PAGE_SIZE,
  PavraTaskDetails,
  PavraTaskSummary,
  PavraWorkOverview,
  type PavraTaskDelivery,
  type PavraTaskStatus,
  type PavraWorkerAutonomy,
} from "@t3tools/contracts/pavraAssistant";
import { PAVRA_SIDE_CHAT_PREFIX } from "@t3tools/contracts/pavraWorkspace";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { createAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import {
  ProviderRegistry,
  layerEmpty as layerEmptyProviders,
} from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { PavraAssistant, layer as layerPavraAssistant } from "./PavraAssistant.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as PavraRoutines from "./PavraRoutines.ts";
import * as PavraTaskEngine from "./PavraTaskEngine.ts";
import type { AgentRole, Binding } from "./assistantHome.ts";
import { directDelivery } from "./directDelivery.ts";
import {
  clampWorkerAutonomy,
  formatDirectWorkerPrompt,
  makeNativeTasks,
  sanitizeWorkerPendingRequest,
} from "./nativeTasks.ts";
import { parseNetwork, type PavraNetwork } from "./network.ts";
import { markPendingDispatch, routineDispatchRequestId } from "./routinesLogic.ts";
import {
  normalizeRoutineReplyDigest,
  routineReportModeStore,
  routinesPaths,
  routinesStore,
} from "./routinesStore.ts";
import { fingerprintMemoryContent, normalizeMemoryMatchText } from "./memoryRedaction.ts";
import { memoryVersionStore } from "./memoryVersioning.ts";
import { PAVRA_OUTPUT_DIR_NAME, encodeBase64, sha256Hex } from "./taskDelivery.ts";
import {
  MAX_CANCELLED_REQUEST_KEYS_PER_WORKER,
  MAX_ROOM_DELIVERY_RECEIPTS,
  roomWorkerDeliveriesStore,
  taskFencingStore,
  withCancelledRequestKey,
  withRoomWorkerDeliveryReceipt,
} from "./taskFencingStore.ts";
import { buildHubEventKey, taskHubStore } from "./taskHubStore.ts";
import { taskHandoffStore } from "./taskHandoffStore.ts";
import {
  PAVRA_TASK_DELIVERY_CHUNK_BYTES,
  type DirectWorkerRecord,
  type Inbox,
  type Outbox,
  pruneSettledDirectWorkers,
  taskKey,
} from "./taskLedger.ts";

const decodeSummary = Schema.decodeUnknownSync(PavraTaskSummary);
const decodeDetails = Schema.decodeUnknownSync(PavraTaskDetails);
const decodeOverview = Schema.decodeUnknownSync(PavraWorkOverview);
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isMcpFailure = Schema.is(OrchestratorMcpFailure);

function makeMemberOrigin(secretHex: string, relayUrl = "ws://127.0.0.1:24931") {
  const secretKey = Uint8Array.from(Buffer.from(secretHex, "hex"));
  return pavraRelayOrigin(relayUrl, noisePublicKey(secretKey));
}

function buildNetwork(options: {
  readonly role: "coordinator" | "member";
  readonly name: string;
  readonly secretHex?: string;
  readonly projects?: readonly string[];
  readonly coordinatorGrantsV2?: boolean;
  readonly members?: readonly { readonly name: string; readonly secretHex: string }[];
  readonly coordinatorDigest?: string;
}): PavraNetwork {
  const relayUrl = "ws://127.0.0.1:24931";
  return parseNetwork(
    JSON.stringify({
      version: 1,
      name: options.name,
      role: options.role,
      relayUrl,
      secretKey: options.secretHex ?? "11".repeat(32),
      registrationKey: "22".repeat(32),
      projects: [...(options.projects ?? [])],
      ...(options.coordinatorDigest ? { coordinatorDigest: options.coordinatorDigest } : {}),
      members: (options.members ?? []).map((member, index) => ({
        name: member.name,
        origin: makeMemberOrigin(member.secretHex, relayUrl),
        token: String(index + 3)
          .repeat(64)
          .slice(0, 64),
      })),
    }),
    options.coordinatorGrantsV2 === true ? { coordinatorGrantsV2: true } : undefined,
  );
}

interface FakeProject {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot?: string;
  deletedAt: string | null;
  archivedAt: string | null;
}

interface FakeThread {
  readonly id: ThreadId;
  projectId: ProjectId;
  title: string;
  runtimeMode?: PavraWorkerAutonomy;
  worktreePath: string | null;
  archivedAt: DateTime.Utc | null;
  deletedAt: DateTime.Utc | null;
  pendingRuntimeRequest: OrchestrationV2ThreadShell["pendingRuntimeRequest"];
  runtimeRequests?: OrchestrationV2RuntimeRequest[];
  turnItems?: OrchestrationV2TurnItem[];
  pavraWorker?: OrchestrationV2PavraWorker | undefined;
  runs: OrchestrationV2Run[];
  messages: OrchestrationV2ConversationMessage[];
}

function makeFakeProject(project: FakeProject): Project {
  const now = "2026-12-13T00:00:00.000Z";
  return {
    id: project.id,
    title: project.title,
    workspaceRoot: project.workspaceRoot ?? `/tmp/${project.id}`,
    defaultModelSelection: null,
    scripts: [],
    createdAt: now,
    updatedAt: now,
    archivedAt: project.archivedAt,
    deletedAt: project.deletedAt,
  };
}

function makeFakeThreadShell(thread: FakeThread): OrchestrationV2ThreadShell {
  const now = DateTime.makeUnsafe("2026-12-13T00:00:00.000Z");
  return {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: thread.runtimeMode ?? "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: thread.worktreePath,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: thread.id,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: thread.runs.at(-1)?.id ?? null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: thread.pendingRuntimeRequest,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: thread.archivedAt,
    settledOverride: null,
    settledAt: null,
    deletedAt: thread.deletedAt,
    createdBy: "agent",
    creationSource: "mcp",
    ...(thread.pavraWorker ? { pavraWorker: thread.pavraWorker } : {}),
  };
}

function makeFakeRun(
  threadId: ThreadId,
  messageId: MessageId,
  ordinal: number,
  status: OrchestrationV2Run["status"] = "running",
): OrchestrationV2Run {
  const now = DateTime.makeUnsafe("2026-12-13T00:00:00.000Z");
  return {
    id: RunId.make(`run-${threadId}-${ordinal}`),
    threadId,
    ordinal,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    providerThreadId: null,
    userMessageId: messageId,
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
}

interface HarnessOptions {
  readonly network: PavraNetwork | null;
  readonly personalBinding?: Binding | null;
  readonly supervisorBinding?: Binding | null;
  readonly legacyCoordinatorSupervisorFeature?: boolean;
  readonly projects?: readonly FakeProject[];
  readonly providers?: readonly ServerProvider[];
  readonly managedPolicy?: ManagedPolicySummary;
  readonly peerSender?: PavraTaskEngine.PavraPeerSender;
  readonly onSendToThread?: (input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly text: string;
  }) => Effect.Effect<void, OrchestrationDispatchCommandError>;
  readonly onResolvePersonalConversation?: (threadId: ThreadId) => Effect.Effect<void>;
  readonly onActiveSideChats?: () => Effect.Effect<void>;
  readonly onGetProject?: (projectId: ProjectId) => Effect.Effect<void>;
  readonly onHasReceipt?: (commandId: CommandId) => Effect.Effect<void>;
  readonly onGetThreadProjection?: (
    threadId: ThreadId,
  ) => Effect.Effect<void, OrchestrationDispatchCommandError>;
  readonly onLaunch?: (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
  }) => Effect.Effect<void, OrchestrationDispatchCommandError>;
  readonly onDispatch?: (
    command: Record<string, unknown> & { readonly type: string; readonly threadId: ThreadId },
  ) => Effect.Effect<void, OrchestrationDispatchCommandError>;
}

const makeHarness = Effect.fn("PavraTaskEngineTest.makeHarness")(function* (
  options: HarnessOptions,
) {
  const root = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-engine-"))),
    (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
  );
  const configLayer = ServerConfig.layerTest(root, root).pipe(Layer.provide(NodeServices.layer));
  const serverConfig = yield* Effect.gen(function* () {
    const config = yield* ServerConfig;
    yield* Effect.promise(() => NodeFSP.mkdir(config.secretsDir, { recursive: true, mode: 0o700 }));
    return config;
  }).pipe(Effect.provide(configLayer));
  const ledgerPath = NodePath.join(serverConfig.secretsDir, "pavra-tasks.json");

  let personalBinding: Binding | null =
    options.personalBinding !== undefined
      ? options.personalBinding
      : options.network?.role === "coordinator"
        ? {
            version: 1,
            launched: true,
            id: "11111111-1111-4111-8111-111111111111",
            projectId: ProjectId.make("pavra-home-personal"),
            threadId: ThreadId.make("pavra-assistant-current"),
          }
        : null;

  let supervisorBinding: Binding | null =
    options.supervisorBinding !== undefined
      ? options.supervisorBinding
      : options.network?.role === "member"
        ? {
            version: 1,
            launched: true,
            id: "22222222-2222-4222-8222-222222222222",
            projectId: ProjectId.make("pavra-home-supervisor"),
            threadId: ThreadId.make("pavra-supervisor-current"),
          }
        : null;

  const projectMap = new Map<ProjectId, FakeProject>();
  for (const project of options.projects ?? []) {
    projectMap.set(project.id, { ...project });
  }

  const threadMap = new Map<ThreadId, FakeThread>();
  const ensureThread = (
    id: ThreadId,
    projectId: ProjectId,
    title: string,
    worktreePath: string | null = null,
  ) => {
    const existing = threadMap.get(id);
    if (existing) return existing;
    const created: FakeThread = {
      id,
      projectId,
      title,
      worktreePath,
      archivedAt: null,
      deletedAt: null,
      pendingRuntimeRequest: null,
      runs: [],
      messages: [],
    };
    threadMap.set(id, created);
    return created;
  };
  if (personalBinding) {
    ensureThread(personalBinding.threadId, personalBinding.projectId, "Personal assistant");
  }
  if (supervisorBinding) {
    ensureThread(supervisorBinding.threadId, supervisorBinding.projectId, "Supervisor");
  }

  const receipts = new Set<CommandId>();
  const sentMessages: Array<{
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly messageId: MessageId;
    readonly text: string;
  }> = [];
  const sideChats = new Map<
    ThreadId,
    {
      readonly projectId: ProjectId;
      title: string;
      archived: boolean;
      deleted: boolean;
    }
  >();
  let personalArchived = false;
  let peerSender: PavraTaskEngine.PavraPeerSender =
    options.peerSender ??
    (() =>
      Effect.fail(
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Unexpected peer send in unit test.",
        }),
      ));

  const testBindings: Pick<
    PavraAssistant["Service"],
    | "network"
    | "features"
    | "retiredTaskOrigins"
    | "resolve"
    | "resolvePersonalConversation"
    | "activeSideChats"
  > = {
    network: options.network,
    features: () => {
      if (!options.network) return {};
      if (options.network.role === "coordinator") {
        return {
          pavraHost: {
            role: "coordinator" as const,
            id: options.network.id,
            name: options.network.name,
            relayOrigin: options.network.origin,
            taskProgress: true as const,
            sideChatTasks: true as const,
            routines: true as const,
            deliveries: true as const,
          },
          ...(options.legacyCoordinatorSupervisorFeature && supervisorBinding
            ? {
                pavraMachine: {
                  role: "coordinator" as const,
                  id: options.network.id,
                  name: options.network.name,
                  supervisorThreadId: supervisorBinding.threadId,
                  relayOrigin: options.network.origin,
                  taskProgress: true as const,
                  sideChatTasks: true as const,
                },
              }
            : {}),
        };
      }
      return supervisorBinding
        ? {
            pavraMachine: {
              role: "member" as const,
              id: options.network.id,
              name: options.network.name,
              supervisorThreadId: supervisorBinding.threadId,
              relayOrigin: options.network.origin,
              taskProgress: true as const,
              directDeliveries: true as const,
            },
          }
        : {};
    },
    retiredTaskOrigins: (ids) =>
      Effect.sync(
        () =>
          new Set(
            [...ids].filter(
              (id) =>
                id !== personalBinding?.threadId &&
                (!sideChats.has(id) || sideChats.get(id)?.deleted),
            ),
          ),
      ),
    resolve: (role: AgentRole) => {
      const binding = role === "personal" ? personalBinding : supervisorBinding;
      if (
        !binding ||
        (role === "personal" && options.network?.role === "member") ||
        (role === "supervisor" &&
          options.network?.role !== "member" &&
          !options.legacyCoordinatorSupervisorFeature)
      ) {
        return Effect.fail(
          new OrchestrationDispatchCommandError({
            message: "This machine has no active binding for that role.",
          }),
        );
      }
      return Effect.succeed(binding);
    },
    activeSideChats: () =>
      Effect.gen(function* () {
        if (options.onActiveSideChats) {
          yield* options.onActiveSideChats();
        }
        const map = new Map<ThreadId, { readonly title: string; readonly archived: boolean }>();
        for (const [tid, info] of sideChats) {
          if (!info.deleted) {
            map.set(tid, { title: info.title, archived: info.archived });
          }
        }
        return map;
      }),
    resolvePersonalConversation: (threadId: ThreadId) =>
      Effect.gen(function* () {
        if (options.onResolvePersonalConversation) {
          yield* options.onResolvePersonalConversation(threadId);
        }
        if (!personalBinding || options.network?.role === "member") {
          return yield* new OrchestrationDispatchCommandError({
            message: "This machine has no active personal binding.",
          });
        }
        if (threadId === personalBinding.threadId) {
          return {
            binding: personalBinding,
            projectId: personalBinding.projectId,
            archived: personalArchived,
          };
        }
        const side = sideChats.get(threadId);
        const thread = threadMap.get(threadId);
        if (
          !side ||
          side.deleted ||
          !thread ||
          thread.deletedAt !== null ||
          thread.projectId !== side.projectId ||
          thread.worktreePath !== null
        ) {
          return yield* new OrchestrationDispatchCommandError({
            message: "Unknown or unavailable personal conversation.",
          });
        }
        return {
          binding: personalBinding,
          projectId: side.projectId,
          archived: side.archived,
        };
      }),
  };

  const deletedProjects: Array<ProjectId> = [];
  const interruptedRunIds: Array<RunId> = [];
  const dispatchedCommands: Array<Record<string, unknown>> = [];

  const projectService: Pick<
    ProjectService["Service"],
    "getById" | "listShells" | "bootstrap" | "delete"
  > = {
    listShells: () =>
      Effect.sync(() =>
        [...projectMap.values()]
          .filter((project) => project.deletedAt === null)
          .map((project) => makeFakeProject(project)),
      ),
    getById: (projectId: ProjectId) =>
      Effect.gen(function* () {
        if (options.onGetProject) {
          yield* options.onGetProject(projectId);
        }
        const project = projectMap.get(projectId);
        return project && project.deletedAt === null
          ? Option.some(makeFakeProject(project))
          : Option.none<Project>();
      }),
    bootstrap: (input) =>
      Effect.sync(() => {
        const existing = projectMap.get(input.projectId);
        if (existing && existing.deletedAt === null) {
          return { project: makeFakeProject(existing), created: false };
        }
        const created: FakeProject = {
          id: input.projectId,
          title: input.title,
          workspaceRoot: input.workspaceRoot,
          deletedAt: null,
          archivedAt: null,
        };
        projectMap.set(input.projectId, created);
        return { project: makeFakeProject(created), created: true };
      }),
    delete: (input) =>
      Effect.sync(() => {
        const existing = projectMap.get(input.projectId);
        if (existing) {
          existing.deletedAt = "2026-12-20T00:00:00.000Z";
          deletedProjects.push(input.projectId);
          return makeFakeProject(existing);
        }
        return makeFakeProject({
          id: input.projectId,
          title: "",
          deletedAt: "2026-12-20T00:00:00.000Z",
          archivedAt: null,
        });
      }),
  };

  const threadService = {
    hasReceipt: (commandId: CommandId) =>
      Effect.gen(function* () {
        if (options.onHasReceipt) {
          yield* options.onHasReceipt(commandId);
        }
        return receipts.has(commandId);
      }),
    getThreadShell: (threadId: ThreadId) =>
      Effect.sync(() => {
        const thread = threadMap.get(threadId);
        if (!thread || thread.deletedAt !== null) return null;
        return makeFakeThreadShell(thread);
      }),
    getThreadRecords: (threadId: ThreadId) =>
      Effect.sync(() => ({
        runs: threadMap.get(threadId)?.runs ?? [],
      })),
    getThreadProjection: (threadId: ThreadId) =>
      Effect.gen(function* () {
        if (options.onGetThreadProjection) {
          yield* options.onGetThreadProjection(threadId);
        }
        const thread = threadMap.get(threadId);
        return {
          runs: thread?.runs ?? [],
          messages: thread?.messages ?? [],
          runtimeRequests: thread?.runtimeRequests ?? [],
          turnItems: thread?.turnItems ?? [],
        };
      }),
    dispatch: (
      command: Record<string, unknown> & { readonly type: string; readonly threadId: ThreadId },
    ) =>
      Effect.gen(function* () {
        if (options.onDispatch) {
          yield* options.onDispatch(command);
        }
        dispatchedCommands.push(command);
        const thread = threadMap.get(command.threadId);
        if (!thread) return;
        if (command.type === "thread.archive") {
          thread.archivedAt = DateTime.makeUnsafe("2026-12-20T00:00:00.000Z");
        } else if (command.type === "thread.unarchive") {
          thread.archivedAt = null;
        } else if (command.type === "thread.runtime-mode.set") {
          thread.runtimeMode = command.runtimeMode as PavraWorkerAutonomy;
        } else if (command.type === "runtime-request.respond") {
          const requestId = command.requestId as RuntimeRequestId;
          if (thread.pendingRuntimeRequest?.id === requestId) {
            thread.pendingRuntimeRequest = null;
          }
          if (thread.runtimeRequests) {
            thread.runtimeRequests = thread.runtimeRequests.map((req) =>
              req.id === requestId ? { ...req, status: "resolved" as const } : req,
            );
          }
        } else if (command.type === "thread.user-input.dismiss") {
          const requestId = command.requestId as RuntimeRequestId;
          if (thread.pendingRuntimeRequest?.id === requestId) {
            thread.pendingRuntimeRequest = null;
          }
          if (thread.runtimeRequests) {
            thread.runtimeRequests = thread.runtimeRequests.map((req) =>
              req.id === requestId ? { ...req, status: "resolved" as const } : req,
            );
          }
        }
      }),
    archiveThread: (input: { readonly threadId: ThreadId }) =>
      Effect.sync(() => {
        const thread = threadMap.get(input.threadId);
        if (thread) thread.archivedAt = DateTime.makeUnsafe("2026-12-20T00:00:00.000Z");
        return { archived: true };
      }),
    unarchiveThread: (input: { readonly threadId: ThreadId }) =>
      Effect.sync(() => {
        const thread = threadMap.get(input.threadId);
        if (thread) thread.archivedAt = null;
        return { archived: false };
      }),
    sendToThread: (input: {
      readonly commandId: CommandId;
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly messageId: MessageId;
      readonly text: string;
    }) =>
      Effect.gen(function* () {
        if (options.onSendToThread) {
          yield* options.onSendToThread({
            threadId: input.threadId,
            messageId: input.messageId,
            text: input.text,
          });
        }
        receipts.add(input.commandId);
        sentMessages.push({
          threadId: input.threadId,
          projectId: input.projectId,
          messageId: input.messageId,
          text: input.text,
        });
        const thread = ensureThread(input.threadId, input.projectId, "Thread");
        const run = makeFakeRun(input.threadId, input.messageId, thread.runs.length + 1, "running");
        thread.runs.push(run);
        return { run };
      }),
    interruptThread: (input: { readonly threadId: ThreadId; readonly runId?: RunId }) =>
      Effect.sync(() => {
        const thread = threadMap.get(input.threadId);
        if (!thread) return { type: "no_active_run" as const };
        const run = thread.runs.find((candidate) => candidate.id === input.runId);
        if (run) {
          interruptedRunIds.push(run.id);
          const index = thread.runs.indexOf(run);
          thread.runs[index] = { ...run, status: "cancelled" };
        }
        return { type: "interrupt_requested" as const };
      }),
  } as unknown as ThreadManagementService["Service"];

  const launchedWorkers: Array<{
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly runtimeMode: string;
    readonly modelSelection?: { readonly instanceId: string; readonly model: string } | undefined;
    readonly pavraWorker?: OrchestrationV2PavraWorker | undefined;
    readonly initialMessageText: string;
  }> = [];

  const launchService = {
    launch: (input: {
      readonly commandId: CommandId;
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly title: string;
      readonly runtimeMode: string;
      readonly modelSelection?: { readonly instanceId: string; readonly model: string };
      readonly pavraWorker?: OrchestrationV2PavraWorker;
      readonly initialMessage?: { readonly messageId: MessageId; readonly text: string };
    }) =>
      Effect.gen(function* () {
        if (options.onLaunch) {
          yield* options.onLaunch({ threadId: input.threadId, projectId: input.projectId });
        }
        receipts.add(input.commandId);
        launchedWorkers.push({
          threadId: input.threadId,
          projectId: input.projectId,
          runtimeMode: input.runtimeMode,
          ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
          ...(input.pavraWorker ? { pavraWorker: input.pavraWorker } : {}),
          initialMessageText: input.initialMessage?.text ?? "",
        });
        const thread = ensureThread(input.threadId, input.projectId, input.title);
        thread.runtimeMode = input.runtimeMode as PavraWorkerAutonomy;
        if (input.pavraWorker) {
          thread.pavraWorker = input.pavraWorker;
        }
        if (input.initialMessage) {
          thread.runs.push(
            makeFakeRun(
              input.threadId,
              input.initialMessage.messageId,
              thread.runs.length + 1,
              "running",
            ),
          );
        }
      }),
  } as unknown as ThreadLaunchService["Service"];

  const providerLayer = options.providers
    ? Layer.succeed(ProviderRegistry, {
        getProviders: Effect.succeed(options.providers),
        refresh: () => Effect.succeed(options.providers!),
        streamChanges: Stream.empty,
      } as unknown as ProviderRegistry["Service"])
    : layerEmptyProviders;

  let currentManagedPolicy: ManagedPolicySummary | undefined = options.managedPolicy;
  const baseSettings = yield* ServerSettingsService.pipe(
    Effect.provide(ServerSettingsService.layerTest(undefined, options.managedPolicy)),
  );
  const dynamicSettingsService = ServerSettingsService.of({
    ...baseSettings,
    get managedPolicy() {
      return currentManagedPolicy;
    },
  });

  const dependencies = Layer.mergeAll(
    Layer.succeed(ServerConfig, serverConfig),
    Layer.succeed(ServerSettingsService, dynamicSettingsService),
    Layer.succeed(ProjectService, projectService as ProjectService["Service"]),
    Layer.succeed(ThreadManagementService, threadService),
    Layer.succeed(ThreadLaunchService, launchService),
    providerLayer,
    Layer.succeed(PavraTaskEngine.PavraPeerSender, (peer, body) => peerSender(peer, body)),
  );

  const realAssistant = yield* PavraAssistant.pipe(
    Effect.provide(
      layerPavraAssistant.pipe(
        Layer.provide(dependencies),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
  );
  const assistantService = PavraAssistant.of({ ...realAssistant, ...testBindings });
  const layer = Layer.merge(dependencies, Layer.succeed(PavraAssistant, assistantService));
  const engine = yield* PavraTaskEngine.make.pipe(Effect.provide(layer));

  return {
    engine,
    assistantService,
    serverConfig,
    root,
    secretsDir: serverConfig.secretsDir,
    ledgerPath,
    attachmentsDir: serverConfig.attachmentsDir,
    launchedWorkers,
    deletedProjects,
    interruptedRunIds,
    dispatchedCommands,
    threads: threadMap,
    get personalBinding() {
      return personalBinding;
    },
    set personalBinding(next: Binding | null) {
      personalBinding = next;
      if (next) ensureThread(next.threadId, next.projectId, "Personal assistant");
    },
    get supervisorBinding() {
      return supervisorBinding;
    },
    set supervisorBinding(next: Binding | null) {
      supervisorBinding = next;
      if (next) ensureThread(next.threadId, next.projectId, "Supervisor");
    },
    set personalArchived(next: boolean) {
      personalArchived = next;
    },
    registerSideChat(
      id: ThreadId,
      projectId: ProjectId,
      opts?: { readonly archived?: boolean; readonly title?: string },
    ) {
      const title = opts?.title ?? "Side chat";
      const entry = { projectId, title, archived: opts?.archived ?? false, deleted: false };
      sideChats.set(id, entry);
      ensureThread(id, projectId, title);
      return entry;
    },
    sideChats,
    sentMessages,
    projects: projectMap,
    ensureThread,
    setPeerSender(next: PavraTaskEngine.PavraPeerSender) {
      peerSender = next;
    },
    setManagedPolicy(next: ManagedPolicySummary | undefined) {
      currentManagedPolicy = next;
    },
    writeRawLedger: (data: unknown) =>
      Effect.promise(() => NodeFSP.writeFile(ledgerPath, JSON.stringify(data), { mode: 0o600 })),
    readRawLedger: () =>
      Effect.promise(async () => decodeJson(await NodeFSP.readFile(ledgerPath, "utf8"))),
    recreateEngine: () => PavraTaskEngine.make.pipe(Effect.provide(layer)),
    makeNative: () => makeNativeTasks.pipe(Effect.provide(layer)),
    ledgerInode: () => Effect.promise(async () => (await NodeFSP.stat(ledgerPath)).ino),
    setRunStatus(
      threadId: ThreadId,
      messageKey: string,
      status: OrchestrationV2Run["status"],
      replyText?: string,
      attachments: readonly ChatAttachment[] = [],
    ) {
      const thread = threadMap.get(threadId);
      if (!thread) throw new Error(`Missing thread ${threadId}`);
      const targetMessageId = MessageId.make("pavra-message-" + messageKey);
      const index = thread.runs.findIndex((run) => run.userMessageId === targetMessageId);
      if (index === -1) throw new Error(`Missing run for ${messageKey} on ${threadId}`);
      const run = thread.runs[index]!;
      thread.runs[index] = { ...run, status };
      if (replyText !== undefined) {
        const now = DateTime.makeUnsafe("2026-12-13T00:00:00.000Z");
        thread.messages.push({
          id: MessageId.make(`reply-${run.id}`),
          threadId,
          runId: run.id,
          nodeId: null,
          role: "assistant",
          text: replyText,
          attachments: [...attachments],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: now,
          updatedAt: now,
        });
      }
    },
    addFollowUpRun(
      threadId: ThreadId,
      replyText: string,
      attachments: readonly ChatAttachment[] = [],
    ) {
      const thread = threadMap.get(threadId);
      if (!thread) throw new Error(`Missing thread ${threadId}`);
      const now = DateTime.makeUnsafe("2026-12-13T00:00:00.000Z");
      const userMsgId = MessageId.make(`followup-user-${thread.runs.length + 1}`);
      const run = makeFakeRun(threadId, userMsgId, thread.runs.length + 1, "completed");
      thread.runs.push(run);
      thread.messages.push({
        id: MessageId.make(`followup-reply-${run.id}`),
        threadId,
        runId: run.id,
        nodeId: null,
        role: "assistant",
        text: replyText,
        attachments: [...attachments],
        streaming: false,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: now,
        updatedAt: now,
      });
    },
  };
});

const startSubscriber = Effect.fn("PavraTaskEngineTest.startSubscriber")(function* (
  engine: PavraTaskEngine.PavraTaskEngine["Service"],
  threadId: ThreadId,
) {
  const queue = yield* Queue.unbounded<readonly PavraTaskSummary[]>();
  const failure = yield* Deferred.make<OrchestratorMcpFailure>();
  const fiber = yield* engine.subscribe(threadId).pipe(
    Stream.runForEach((batch) => {
      for (const item of batch) decodeSummary(item);
      return Queue.offer(queue, batch).pipe(Effect.asVoid);
    }),
    Effect.catch((error) => Deferred.succeed(failure, error).pipe(Effect.asVoid)),
    Effect.forkScoped,
  );
  const initial = yield* Effect.raceFirst(
    Queue.take(queue),
    Deferred.await(failure).pipe(Effect.flatMap(Effect.fail)),
  );
  return {
    initial,
    take: Queue.take(queue),
    pending: Queue.size(queue),
    failure: Deferred.await(failure),
    stop: Fiber.interrupt(fiber),
  };
});

it.effect("returns typed errors on subscribe and details when host is unbound", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({ network: null });
    const threadId = ThreadId.make("pavra-assistant-unbound");
    const taskId = taskKey("unbound", "1");
    expect(yield* Effect.isFailure(harness.engine.findRoutineTask(threadId, "missing"))).toBe(true);

    const subResult = yield* harness.engine.subscribe(threadId).pipe(Stream.runHead, Effect.result);
    expect(Result.isFailure(subResult)).toBe(true);
    if (Result.isFailure(subResult)) {
      expect(isMcpFailure(subResult.failure)).toBe(true);
      expect(subResult.failure.code).toBe("capability_denied");
    }

    const detailsResult = yield* harness.engine.details(threadId, taskId).pipe(Effect.result);
    expect(Result.isFailure(detailsResult)).toBe(true);
    if (Result.isFailure(detailsResult)) {
      expect(isMcpFailure(detailsResult.failure)).toBe(true);
      expect(detailsResult.failure.code).toBe("capability_denied");
    }

    const overviewResult = yield* harness.engine.overview({ threadId }).pipe(Effect.result);
    expect(Result.isFailure(overviewResult)).toBe(true);
    if (Result.isFailure(overviewResult)) {
      expect(isMcpFailure(overviewResult.failure)).toBe(true);
      expect(overviewResult.failure.code).toBe("capability_denied");
    }
  }),
);

it.effect(
  "enforces strict binding without trusting prefixes and isolates personal, supervisor, and legacy conversations",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("proj-alpha");
      const macSecret = "33".repeat(32);
      const coordinatorNetwork = buildNetwork({
        role: "coordinator",
        name: "Spark",
        members: [{ name: "Mac", secretHex: macSecret }],
      });
      const mac = coordinatorNetwork.members[0]!;
      const memberNetwork = buildNetwork({
        role: "member",
        name: "Mac",
        secretHex: macSecret,
        projects: [projectId],
        coordinatorDigest: "44".repeat(32),
      });
      const customSupervisorBinding: Binding = {
        version: 1,
        launched: true,
        id: "22222222-2222-4222-8222-222222222222",
        projectId: ProjectId.make("pavra-home-supervisor"),
        // Intentionally omit the pavra-supervisor- prefix to verify binding, not prefix, decides access.
        threadId: ThreadId.make("bound-supervisor-without-prefix"),
      };
      const member = yield* makeHarness({
        network: memberNetwork,
        supervisorBinding: customSupervisorBinding,
        projects: [{ id: projectId, title: "Alpha", deletedAt: null, archivedAt: null }],
      });
      const coordinator = yield* makeHarness({
        network: coordinatorNetwork,
        peerSender: (_peer, body) => member.engine.receive(body),
      });
      const personal = coordinator.personalBinding!;
      const supervisor = member.supervisorBinding!;
      const oldPersonal = ThreadId.make("pavra-assistant-legacy");
      const oldSupervisor = ThreadId.make("pavra-supervisor-legacy");
      const remoteTaskId = taskKey(coordinatorNetwork.id, personal.id, "remote-1");
      const unlinkedMachineId = taskKey("removed-member");
      const unlinkedTaskId = taskKey(coordinatorNetwork.id, personal.id, "unlinked-1");
      const legacyOutboxId = taskKey(coordinatorNetwork.id, "old-id", "legacy-out");
      const legacyInboxId = taskKey("legacy-in");

      const initialOutbox: Outbox[] = [
        {
          id: unlinkedTaskId,
          text: "Check removed machine",
          machineId: unlinkedMachineId,
          status: "completed",
          assistant: personal.threadId,
          attempted: true,
          returned: true,
          result: "Done before unlink",
        },
        {
          id: legacyOutboxId,
          text: "Old personal conversation task",
          machineId: mac.id,
          status: "working",
          assistant: oldPersonal,
          attempted: true,
          returned: false,
        },
      ];
      const initialMemberInbox: Inbox[] = [
        {
          id: legacyInboxId,
          text: "Old supervisor conversation task",
          status: "working",
          supervisor: oldSupervisor,
          notified: true,
          workers: [],
        },
      ];
      yield* coordinator.writeRawLedger({
        version: 1,
        machineId: coordinatorNetwork.id,
        inbox: [],
        outbox: initialOutbox,
      });
      yield* member.writeRawLedger({
        version: 1,
        machineId: memberNetwork.id,
        inbox: initialMemberInbox,
        outbox: [],
      });

      // Coordinator exposes BOTH local coordinator (isLocal: true) and bound members (isLocal: false), and rejects unknown machines.
      const machinesList = decodeJson(
        (yield* coordinator.engine.run(personal.threadId, { action: "machines" })).message,
      );
      expect(machinesList).toEqual([
        {
          machineId: coordinatorNetwork.id,
          name: "Spark",
          role: "coordinator",
          isLocal: true,
          reachable: true,
          directWorkers: true,
          machineNotes: true,
          probe: true,
        },
        {
          machineId: mac.id,
          name: "Mac",
          role: "member",
          isLocal: false,
          reachable: true,
          directWorkers: true,
          machineNotes: true,
          probe: true,
        },
      ]);
      const unknownNotify = yield* Effect.result(
        coordinator.engine.run(personal.threadId, {
          action: "notify",
          machineId: "0".repeat(64),
          requestId: "unknown-machine-forbidden",
          text: "Audit unknown host",
        }),
      );
      expect(Result.isFailure(unknownNotify)).toBe(true);
      if (Result.isFailure(unknownNotify))
        expect(unknownNotify.failure.code).toBe("invalid_request");

      // Spoofed prefixes, ordinary threads, supervisor threads, and old conversation IDs are rejected on coordinator.
      for (const unauthorized of [
        ThreadId.make("ordinary-thread"),
        ThreadId.make("pavra-assistant-impostor"),
        ThreadId.make("pavra-supervisor-impostor"),
        supervisor.threadId,
        oldPersonal,
        oldSupervisor,
      ]) {
        const sub = yield* coordinator.engine
          .subscribe(unauthorized)
          .pipe(Stream.runHead, Effect.result);
        expect(Result.isFailure(sub)).toBe(true);
        if (Result.isFailure(sub)) expect(sub.failure.code).toBe("capability_denied");

        const detail = yield* coordinator.engine
          .details(unauthorized, remoteTaskId)
          .pipe(Effect.result);
        expect(Result.isFailure(detail)).toBe(true);
        if (Result.isFailure(detail)) expect(detail.failure.code).toBe("capability_denied");
      }

      // Create a cross-machine task to Mac via 2-tier dispatch, and verify personal vs historical supervisor isolation.
      const macWorkerRes = decodeJson(
        (yield* coordinator.engine.run(personal.threadId, {
          action: "dispatch",
          machineId: mac.id,
          requestId: "remote-1",
          workerName: "mac-release",
          projectId,
          text: "Build Mac release\nInclude details",
        })).message,
      ) as { readonly taskId: string; readonly threadId: ThreadId };
      expect(macWorkerRes.taskId).toBe(remoteTaskId);

      // Seed a historical supervisor inbox task on Mac (read-only inspection) so we verify historical supervisor isolation.
      const historicalInboxId = taskKey("historical-sup-task");
      yield* member.writeRawLedger({
        version: 1,
        machineId: memberNetwork.id,
        inbox: [
          ...initialMemberInbox,
          {
            id: historicalInboxId,
            text: "Historical supervisor task",
            status: "working",
            supervisor: supervisor.threadId,
            notified: true,
            updatedAt: "1970-01-01T00:00:00.000Z",
            history: [
              { status: "received", at: "1970-01-01T00:00:00.000Z" },
              { status: "working", at: "1970-01-01T00:00:00.000Z" },
            ],
            workers: [
              {
                request: taskKey(historicalInboxId, "w1"),
                threadId: ThreadId.make("pavra-worker-" + taskKey(historicalInboxId, "w1")),
                projectId,
                text: "Run unit checks",
                started: true,
                returned: false,
              },
            ],
          },
        ],
        outbox: [],
        directWorkers: (
          (yield* member.readRawLedger()) as {
            readonly directWorkers?: ReadonlyArray<unknown>;
          }
        ).directWorkers,
      });
      const historicalWorkerThreadId = ThreadId.make(
        "pavra-worker-" + taskKey(historicalInboxId, "w1"),
      );
      member.threads.set(historicalWorkerThreadId, {
        id: historicalWorkerThreadId,
        projectId,
        title: "Run unit checks",
        worktreePath: null,
        deletedAt: null,
        archivedAt: null,
        pendingRuntimeRequest: null,
        runs: [],
        messages: [],
      });
      const memberAfterSeed = yield* member.recreateEngine();

      const personalSnap = yield* coordinator.engine
        .subscribe(personal.threadId)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      expect(personalSnap.map((item) => [item.id, item.machineName])).toEqual([
        [remoteTaskId, "Mac"],
        [unlinkedTaskId, null],
      ]);
      expect(personalSnap.find((item) => item.id === unlinkedTaskId)?.reportPreview).toBe(
        "Done before unlink",
      );
      expect(personalSnap.some((item) => item.id === legacyOutboxId)).toBe(false);
      expect(personalSnap.some((item) => item.id === legacyInboxId)).toBe(false);

      const supervisorSnap = yield* memberAfterSeed
        .subscribe(supervisor.threadId)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      expect(supervisorSnap).toHaveLength(1);
      expect(supervisorSnap[0]!.id).toBe(historicalInboxId);
      expect(supervisorSnap[0]!.machineId).toBe(memberNetwork.id);
      expect(supervisorSnap[0]!.machineName).toBe("Mac");
      expect(supervisorSnap[0]!.unreachable).toBe(false);
      expect(supervisorSnap[0]?.reportPreview).toBeUndefined();

      // Personal details always include machineId and direct worker metadata.
      const personalDetails = decodeDetails(
        yield* coordinator.engine.details(personal.threadId, remoteTaskId),
      );
      expect(personalDetails).toMatchObject({
        id: remoteTaskId,
        machineId: mac.id,
        machineName: "Mac",
        status: "working",
        workerName: "mac-release",
        workerKind: "project",
        text: "Build Mac release\nInclude details",
        result: null,
      });
      const unlinkedDetails = decodeDetails(
        yield* coordinator.engine.details(personal.threadId, unlinkedTaskId),
      );
      expect(unlinkedDetails).toEqual({
        id: unlinkedTaskId,
        machineId: unlinkedMachineId,
        machineName: null,
        status: "completed",
        updatedAt: null,
        text: "Check removed machine",
        result: "Done before unlink",
        workers: [],
      });
      expect("history" in unlinkedDetails).toBe(false);
      // Member supervisor details expose started authorized local worker links and omit machineId.
      const supervisorDetails = decodeDetails(
        yield* memberAfterSeed.details(supervisor.threadId, historicalInboxId),
      );
      expect("machineId" in supervisorDetails).toBe(false);
      expect(supervisorDetails.machineName).toBe("Mac");
      expect(supervisorDetails.status).toBe("working");
      expect(supervisorDetails.history).toEqual([
        { status: "received", at: "1970-01-01T00:00:00.000Z" },
        { status: "working", at: "1970-01-01T00:00:00.000Z" },
      ]);
      expect(supervisorDetails.text).toBe("Historical supervisor task");
      expect(supervisorDetails.workers).toHaveLength(1);
      expect(supervisorDetails.workers[0]!.threadId).toBe(historicalWorkerThreadId);

      // Cross-role and legacy task detail lookups fail.
      expect(
        yield* Effect.isFailure(memberAfterSeed.details(supervisor.threadId, unlinkedTaskId)),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(coordinator.engine.details(personal.threadId, legacyOutboxId)),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(memberAfterSeed.details(supervisor.threadId, legacyInboxId)),
      ).toBe(true);

      // Member host rejects personal threads even with pavra-assistant- prefix or a stale personal binding.
      const memberWithStalePersonal = yield* makeHarness({
        network: memberNetwork,
        personalBinding: personal,
      });
      const memberPersonalSub = yield* memberWithStalePersonal.engine
        .subscribe(personal.threadId)
        .pipe(Stream.runHead, Effect.result);
      expect(Result.isFailure(memberPersonalSub)).toBe(true);
      if (Result.isFailure(memberPersonalSub)) {
        expect(memberPersonalSub.failure.code).toBe("capability_denied");
      }
      const memberSupervisorSub = yield* memberWithStalePersonal.engine
        .subscribe(memberWithStalePersonal.supervisorBinding!.threadId)
        .pipe(Stream.runHead);
      expect(Option.getOrThrow(memberSupervisorSub)).toEqual([]);
    }),
);

it.effect(
  "restricts supervisor worker links to started local threads in currently authorized active projects",
  () =>
    Effect.gen(function* () {
      const authorizedProject = ProjectId.make("proj-ok");
      const archivedProject = ProjectId.make("proj-archived");
      const revokedProject = ProjectId.make("proj-revoked");
      const otherProject = ProjectId.make("proj-other");
      const network = buildNetwork({
        role: "member",
        name: "Mac",
        secretHex: "33".repeat(32),
        coordinatorDigest: "44".repeat(32),
        projects: [authorizedProject, archivedProject, otherProject],
      });
      const now = "2026-12-13T00:00:00.000Z";
      const harness = yield* makeHarness({
        network,
        projects: [
          { id: authorizedProject, title: "OK", deletedAt: null, archivedAt: null },
          { id: archivedProject, title: "Archived", deletedAt: null, archivedAt: now },
          { id: revokedProject, title: "Revoked", deletedAt: null, archivedAt: null },
          { id: otherProject, title: "Other", deletedAt: null, archivedAt: null },
        ],
      });
      const supervisor = harness.supervisorBinding!;
      const taskId = taskKey("worker-link-filter");

      const okWorkerId = ThreadId.make("pavra-worker-" + taskKey(taskId, "ok"));
      const unstartedWorkerId = ThreadId.make("pavra-worker-" + taskKey(taskId, "unstarted"));
      const archivedWorkerId = ThreadId.make("pavra-worker-" + taskKey(taskId, "archived"));
      const revokedWorkerId = ThreadId.make("pavra-worker-" + taskKey(taskId, "revoked"));
      const deletedThreadWorkerId = ThreadId.make("pavra-worker-" + taskKey(taskId, "deleted"));
      const wrongProjectWorkerId = ThreadId.make("pavra-worker-" + taskKey(taskId, "wrong-proj"));
      const worktreeWorkerId = ThreadId.make("pavra-worker-" + taskKey(taskId, "worktree"));

      const longTitle = "W".repeat(150);
      harness.ensureThread(okWorkerId, authorizedProject, longTitle);
      harness.ensureThread(unstartedWorkerId, authorizedProject, "Not started yet");
      harness.ensureThread(archivedWorkerId, archivedProject, "Archived project worker");
      harness.ensureThread(revokedWorkerId, revokedProject, "Revoked project worker");
      harness.ensureThread(wrongProjectWorkerId, otherProject, "Moved project worker");
      harness.ensureThread(worktreeWorkerId, authorizedProject, "Worktree worker", "/tmp/wt");

      yield* harness.writeRawLedger({
        version: 1,
        machineId: network.id,
        outbox: [],
        inbox: [
          {
            id: taskId,
            text: "Inspect workers",
            status: "working",
            supervisor: supervisor.threadId,
            notified: true,
            result: "Partial report",
            workers: [
              {
                request: taskKey(taskId, "ok"),
                threadId: okWorkerId,
                projectId: authorizedProject,
                text: "Original ok text",
                started: true,
                returned: false,
              },
              {
                request: taskKey(taskId, "unstarted"),
                threadId: unstartedWorkerId,
                projectId: authorizedProject,
                text: "Unstarted",
                started: false,
                returned: false,
              },
              {
                request: taskKey(taskId, "archived"),
                threadId: archivedWorkerId,
                projectId: archivedProject,
                text: "Archived",
                started: true,
                returned: false,
              },
              {
                request: taskKey(taskId, "revoked"),
                threadId: revokedWorkerId,
                projectId: revokedProject,
                text: "Revoked",
                started: true,
                returned: false,
              },
              {
                request: taskKey(taskId, "deleted"),
                threadId: deletedThreadWorkerId,
                projectId: authorizedProject,
                text: "Deleted thread",
                started: true,
                returned: false,
              },
              {
                request: taskKey(taskId, "wrong-proj"),
                threadId: wrongProjectWorkerId,
                projectId: authorizedProject,
                text: "Wrong project",
                started: true,
                returned: false,
              },
              {
                request: taskKey(taskId, "worktree"),
                threadId: worktreeWorkerId,
                projectId: authorizedProject,
                text: "Worktree",
                started: true,
                returned: false,
              },
            ],
          },
        ],
      });

      const details = decodeDetails(yield* harness.engine.details(supervisor.threadId, taskId));
      expect(details.result).toBe("Partial report");
      expect(details.workers).toHaveLength(1);
      expect(details.workers[0]!.threadId).toBe(okWorkerId);
      expect(details.workers[0]!.title.length).toBeLessThanOrEqual(120);
      expect(details.workers[0]!.title).toBe("W".repeat(119) + "…");

      // Deleting the project later removes the worker link immediately.
      harness.projects.get(authorizedProject)!.deletedAt = now;
      const afterDelete = decodeDetails(yield* harness.engine.details(supervisor.threadId, taskId));
      expect(afterDelete.workers).toEqual([]);
    }),
);

it.effect(
  "supports v1 ledgers without updatedAt, orders active then 8 newest terminal tasks, and stamps updatedAt only on real changes",
  () =>
    Effect.gen(function* () {
      const network = buildNetwork({
        role: "coordinator",
        name: "Spark",
        members: [{ name: "Mac", secretHex: "33".repeat(32) }],
      });
      const mac = network.members[0]!;
      const harness = yield* makeHarness({ network });
      const personal = harness.personalBinding!;

      const activeOld = taskKey("v1-active-0");
      const activeNew = taskKey("v1-active-1");
      const terminalIds = Array.from({ length: 10 }, (_, index) => taskKey(`v1-done-${index}`));
      const v1Outbox: Outbox[] = [
        ...terminalIds.map((id, index): Outbox => ({
          id,
          text: `Finished v1 task ${index}`,
          machineId: mac.id,
          status: "completed",
          assistant: personal.threadId,
          attempted: true,
          returned: true,
          result: `Result ${index}`,
        })),
        {
          id: activeOld,
          text: "Legacy active 0",
          machineId: mac.id,
          status: "working",
          assistant: personal.threadId,
          attempted: true,
          returned: false,
        },
        {
          id: activeNew,
          text: "Legacy active 1",
          machineId: mac.id,
          status: "working",
          assistant: personal.threadId,
          attempted: true,
          returned: false,
        },
      ];
      yield* harness.writeRawLedger({
        version: 1,
        machineId: network.id,
        inbox: [],
        outbox: v1Outbox,
      });
      const inodeBefore = yield* harness.ledgerInode();

      const initial = yield* harness.engine
        .subscribe(personal.threadId)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      // Subscribing to a v1 ledger never rewrites it or invents timestamps/history.
      expect(yield* harness.ledgerInode()).toBe(inodeBefore);
      expect(initial.every((item) => item.updatedAt === null)).toBe(true);
      expect(initial.every((item) => item.history === undefined)).toBe(true);
      expect(initial.map((item) => item.id)).toEqual([
        activeNew,
        activeOld,
        ...terminalIds.slice(2).reverse(),
      ]);
      expect(initial).toHaveLength(10);

      // A real change on activeOld stamps updatedAt and records only the observed transition
      // without guessing prior v1 history, moving it to the top of the terminal group once completed.
      yield* TestClock.adjust(Duration.seconds(10));
      harness.setPeerSender((_peer, body) =>
        Effect.sync(() => {
          const request = decodeJson(body) as { readonly id: string };
          if (request.id === activeOld) {
            return encodeJson({ id: request.id, status: "completed", result: "Finished later" });
          }
          return encodeJson({ id: request.id, status: "working" });
        }),
      );
      yield* harness.engine.tick;

      // Create a brand new active task at a later timestamp -> appears first in the active group.
      yield* TestClock.adjust(Duration.seconds(5));
      yield* harness.engine.run(personal.threadId, {
        action: "notify",
        machineId: mac.id,
        requestId: "brand-new",
        text: "Newest active task",
      });
      const newestActiveId = taskKey(network.id, personal.id, "brand-new");

      const updated = yield* harness.engine
        .subscribe(personal.threadId)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      expect(updated.map((item) => item.id)).toEqual([
        newestActiveId,
        activeNew,
        activeOld,
        ...terminalIds.slice(3).reverse(),
      ]);
      const newestActive = updated.find((item) => item.id === newestActiveId);
      const completedV1 = updated.find((item) => item.id === activeOld);
      expect(newestActive?.updatedAt).toBe("1970-01-01T00:00:15.000Z");
      expect(newestActive?.history).toEqual([
        { status: "pending", at: "1970-01-01T00:00:15.000Z" },
      ]);
      expect(completedV1?.updatedAt).toBe("1970-01-01T00:00:10.000Z");
      expect(completedV1?.history).toEqual([
        { status: "completed", at: "1970-01-01T00:00:10.000Z" },
      ]);
      // Untouched v1 rows keep null updatedAt and omit history.
      expect(updated.find((item) => item.id === activeNew)?.updatedAt).toBeNull();
      expect(updated.find((item) => item.id === activeNew)?.history).toBeUndefined();
      expect(updated.find((item) => item.id === terminalIds[9])?.updatedAt).toBeNull();
      expect(updated.find((item) => item.id === terminalIds[9])?.history).toBeUndefined();
      // An older v1 task evicted by the 8-recent-terminal cap remains readable via details without inventing history.
      expect(updated.some((item) => item.id === terminalIds[0])).toBe(false);
      const evictedV1Details = decodeDetails(
        yield* harness.engine.details(personal.threadId, terminalIds[0]!),
      );
      expect(evictedV1Details).toEqual({
        id: terminalIds[0],
        machineId: mac.id,
        machineName: "Mac",
        status: "completed",
        updatedAt: null,
        text: "Finished v1 task 0",
        result: "Result 0",
        workers: [],
      });
      expect("history" in evictedV1Details).toBe(false);
      const listed = yield* harness.engine.run(personal.threadId, { action: "status" });
      expect(listed.message).toContain(activeOld);
      expect(listed.message).not.toContain(terminalIds[2]!);
    }),
);

it.effect(
  "marks unreachable on a single failure, recovers cleanly, and avoids 4s repeated disk writes and duplicate snapshots",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const network = buildNetwork({
          role: "coordinator",
          name: "Spark",
          members: [{ name: "Mac", secretHex: "33".repeat(32) }],
        });
        const mac = network.members[0]!;
        const harness = yield* makeHarness({ network });
        const personal = harness.personalBinding!;

        const sub = yield* startSubscriber(harness.engine, personal.threadId);
        expect(sub.initial).toEqual([]);

        yield* harness.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "remote-health",
          text: "Run remote checks",
        });
        const taskId = taskKey(network.id, personal.id, "remote-health");
        const pendingSnap = yield* sub.take;
        expect(pendingSnap).toHaveLength(1);
        expect(pendingSnap[0]!.status).toBe("pending");
        expect(pendingSnap[0]!.unreachable).toBe(false);
        const pendingUpdatedAt = pendingSnap[0]!.updatedAt!;
        expect(pendingSnap[0]!.history).toEqual([{ status: "pending", at: pendingUpdatedAt }]);

        let mode: "working" | "offline" | "completed" = "working";
        harness.setPeerSender((_peer, body) => {
          if (mode === "offline") {
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Supervisor offline.",
              }),
            );
          }
          return Effect.sync(() => {
            const request = decodeJson(body) as { readonly id: string };
            if (mode === "completed") {
              return encodeJson({ id: request.id, status: "completed", result: "All green" });
            }
            return encodeJson({ id: request.id, status: "working" });
          });
        });

        // First tick transitions pending -> working.
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        const workingSnap = yield* sub.take;
        expect(workingSnap[0]!.status).toBe("working");
        expect(workingSnap[0]!.unreachable).toBe(false);
        const workingUpdatedAt = workingSnap[0]!.updatedAt!;
        const workingHistory = [
          { status: "pending", at: pendingUpdatedAt },
          { status: "working", at: workingUpdatedAt },
        ] as const;
        expect(workingSnap[0]!.history).toEqual(workingHistory);
        const workingInode = yield* harness.ledgerInode();

        // Repeated steady-state polls must neither rewrite disk nor emit duplicate snapshots.
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        expect(yield* harness.ledgerInode()).toBe(workingInode);
        expect(yield* sub.pending).toBe(0);

        // A single peer failure marks unreachable without writing to disk or appending history.
        mode = "offline";
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        const unreachableSnap = yield* sub.take;
        expect(unreachableSnap[0]!.status).toBe("working");
        expect(unreachableSnap[0]!.unreachable).toBe(true);
        expect(unreachableSnap[0]!.updatedAt).toBe(workingUpdatedAt);
        expect(unreachableSnap[0]!.history).toEqual(workingHistory);
        expect(yield* harness.ledgerInode()).toBe(workingInode);

        // Continued 4s failures do not rewrite disk or emit duplicate snapshots.
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        expect(yield* harness.ledgerInode()).toBe(workingInode);
        expect(yield* sub.pending).toBe(0);

        // Recovery with the same status clears unreachable without writing to disk or changing history.
        mode = "working";
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        const recoveredSnap = yield* sub.take;
        expect(recoveredSnap[0]!.status).toBe("working");
        expect(recoveredSnap[0]!.unreachable).toBe(false);
        expect(recoveredSnap[0]!.updatedAt).toBe(workingUpdatedAt);
        expect(recoveredSnap[0]!.history).toEqual(workingHistory);
        expect(yield* harness.ledgerInode()).toBe(workingInode);

        // Completion updates ledger once and emits once; follow-up personal delivery (returned=true) emits nothing extra.
        mode = "completed";
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        const completedSnap = yield* sub.take;
        expect(completedSnap[0]!.status).toBe("completed");
        expect(completedSnap[0]!.unreachable).toBe(false);
        expect(completedSnap[0]!.updatedAt).not.toBe(workingUpdatedAt);
        const completedHistory = [
          ...workingHistory,
          { status: "completed", at: completedSnap[0]!.updatedAt! },
        ];
        expect(completedSnap[0]!.history).toEqual(completedHistory);
        const completedInode = yield* harness.ledgerInode();
        expect(completedInode).not.toBe(workingInode);

        // Next tick delivers the report to the personal assistant thread (returned=true).
        yield* harness.engine.tick;
        // Repeated cancel on terminal task is a no-op (no disk write, no snapshot, no history change).
        const afterReturnInode = yield* harness.ledgerInode();
        yield* harness.engine.run(personal.threadId, { action: "cancel", taskId });
        expect(yield* harness.ledgerInode()).toBe(afterReturnInode);
        expect(yield* sub.pending).toBe(0);
        expect((yield* harness.engine.details(personal.threadId, taskId)).history).toEqual(
          completedHistory,
        );
        yield* sub.stop;
      }),
    ),
);

it.effect(
  "preserves cancel semantics: immediate pre-attempt cancel, pending confirmation, and late-reply ordering",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const network = buildNetwork({
          role: "coordinator",
          name: "Spark",
          members: [{ name: "Mac", secretHex: "33".repeat(32) }],
        });
        const mac = network.members[0]!;
        const harness = yield* makeHarness({ network });
        const personal = harness.personalBinding!;
        const sub = yield* startSubscriber(harness.engine, personal.threadId);

        // 1. Pre-attempt cancel becomes cancelled immediately without waiting for tick.
        yield* harness.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "pre-attempt",
          text: "Never sent",
        });
        const preId = taskKey(network.id, personal.id, "pre-attempt");
        yield* sub.take;
        yield* harness.engine.run(personal.threadId, { action: "cancel", taskId: preId });
        const preCancelled = yield* sub.take;
        expect(preCancelled.find((item) => item.id === preId)?.status).toBe("cancelled");
        expect(
          preCancelled.find((item) => item.id === preId)?.history?.map((entry) => entry.status),
        ).toEqual(["pending", "cancelled"]);

        // 2. Post-attempt cancel enters cancelling and ignores a late non-terminal working reply.
        yield* harness.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "late-nonterminal",
          text: "Running remotely",
        });
        const lateId = taskKey(network.id, personal.id, "late-nonterminal");
        yield* sub.take;
        harness.setPeerSender((_peer, body) =>
          Effect.sync(() => {
            const req = decodeJson(body) as { readonly id: string };
            return encodeJson({ id: req.id, status: "working" });
          }),
        );
        yield* harness.engine.tick;
        const workingSnap = yield* sub.take;
        expect(workingSnap.find((item) => item.id === lateId)?.status).toBe("working");

        const sent = yield* Deferred.make<void>();
        const releaseLateReply = yield* Deferred.make<string>();
        harness.setPeerSender(() =>
          Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(releaseLateReply))),
        );
        const inFlightTick = yield* Effect.forkChild(harness.engine.tick);
        yield* Deferred.await(sent);

        // Cancel while the status poll is still in flight.
        yield* harness.engine.run(personal.threadId, { action: "cancel", taskId: lateId });
        const cancellingSnap = yield* sub.take;
        expect(cancellingSnap.find((item) => item.id === lateId)?.status).toBe("cancelling");
        const cancellingInode = yield* harness.ledgerInode();
        // A duplicate cancel while already cancelling does not rewrite disk or re-emit.
        yield* harness.engine.run(personal.threadId, { action: "cancel", taskId: lateId });
        expect(yield* harness.ledgerInode()).toBe(cancellingInode);

        // Late non-terminal reply arrives -> must keep cancelling.
        yield* Deferred.succeed(releaseLateReply, encodeJson({ id: lateId, status: "working" }));
        yield* Fiber.join(inFlightTick);
        expect(yield* harness.ledgerInode()).toBe(cancellingInode);
        expect(yield* sub.pending).toBe(0);

        // Next tick delivers the cancel action and receives terminal confirmation.
        const actionsSeen: string[] = [];
        harness.setPeerSender((_peer, body) =>
          Effect.sync(() => {
            const req = decodeJson(body) as { readonly id: string; readonly action: string };
            actionsSeen.push(req.action);
            return encodeJson({ id: req.id, status: "cancelled" });
          }),
        );
        yield* harness.engine.tick;
        expect(actionsSeen).toContain("cancel");
        const confirmedCancel = yield* sub.take;
        expect(confirmedCancel.find((item) => item.id === lateId)?.status).toBe("cancelled");
        expect(
          confirmedCancel.find((item) => item.id === lateId)?.history?.map((entry) => entry.status),
        ).toEqual(["pending", "working", "cancelling", "cancelled"]);

        // 3. A late terminal completed reply while cancelling is accepted with its report.
        yield* harness.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "late-completed",
          text: "Almost done",
        });
        const doneId = taskKey(network.id, personal.id, "late-completed");
        yield* sub.take;
        harness.setPeerSender((_peer, body) =>
          Effect.sync(() => {
            const req = decodeJson(body) as { readonly id: string };
            return encodeJson({ id: req.id, status: "working" });
          }),
        );
        yield* harness.engine.tick;
        yield* sub.take;

        const sentDone = yield* Deferred.make<void>();
        const releaseDoneReply = yield* Deferred.make<string>();
        harness.setPeerSender(() =>
          Deferred.succeed(sentDone, undefined).pipe(
            Effect.andThen(Deferred.await(releaseDoneReply)),
          ),
        );
        const doneTick = yield* Effect.forkChild(harness.engine.tick);
        yield* Deferred.await(sentDone);
        yield* harness.engine.run(personal.threadId, { action: "cancel", taskId: doneId });
        yield* sub.take;
        yield* Deferred.succeed(
          releaseDoneReply,
          encodeJson({ id: doneId, status: "completed", result: "Finished before cancel" }),
        );
        yield* Fiber.join(doneTick);
        const lateCompletedSnap = yield* sub.take;
        expect(lateCompletedSnap.find((item) => item.id === doneId)?.status).toBe("completed");
        expect(
          lateCompletedSnap
            .find((item) => item.id === doneId)
            ?.history?.map((entry) => entry.status),
        ).toEqual(["pending", "working", "cancelling", "completed"]);
        expect((yield* harness.engine.details(personal.threadId, doneId)).result).toBe(
          "Finished before cancel",
        );
        yield* sub.stop;
      }),
    ),
);

it.effect(
  "prevents direct worker status oscillation and handles waiting-to-working recovery without disk churn",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const projectId = ProjectId.make("proj-multi");
        const macSecret = "33".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          members: [{ name: "Mac", secretHex: macSecret }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          projects: [projectId],
          coordinatorDigest: "44".repeat(32),
        });
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [{ id: projectId, title: "Multi", deletedAt: null, archivedAt: null }],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        const personal = coordinator.personalBinding!;
        const personalSub = yield* startSubscriber(coordinator.engine, personal.threadId);
        expect(personalSub.initial).toEqual([]);

        const dispatched = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: mac.id,
            requestId: "multi-1",
            workerName: "steady-worker",
            projectId,
            text: "Run checks",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };
        const taskId = dispatched.taskId;
        const workerKey = taskKey("direct-start", taskId);
        const workingSnap = yield* personalSub.take;
        expect(workingSnap[0]!.status).toBe("working");

        // Transition worker to waiting -> single update, repeated ticks do NOT rewrite disk or duplicate snapshots.
        member.setRunStatus(dispatched.threadId, workerKey, "waiting");
        yield* TestClock.adjust(Duration.seconds(4));
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        const waitingSnap = yield* personalSub.take;
        expect(waitingSnap[0]!.status).toBe("waiting");
        const stableMemberInode = yield* member.ledgerInode();
        const stableCoordInode = yield* coordinator.ledgerInode();

        for (let i = 0; i < 3; i += 1) {
          yield* TestClock.adjust(Duration.seconds(4));
          yield* member.engine.tick;
          yield* coordinator.engine.tick;
        }
        expect(yield* member.ledgerInode()).toBe(stableMemberInode);
        expect(yield* coordinator.ledgerInode()).toBe(stableCoordInode);
        expect(yield* personalSub.pending).toBe(0);

        // Resume to running -> recovers cleanly to working.
        member.setRunStatus(dispatched.threadId, workerKey, "running");
        yield* TestClock.adjust(Duration.seconds(4));
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        const backToWorking = yield* personalSub.take;
        expect(backToWorking[0]!.status).toBe("working");

        // Completion delivers report cleanly.
        member.setRunStatus(dispatched.threadId, workerKey, "completed", "Combined summary");
        yield* TestClock.adjust(Duration.seconds(4));
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        const doneSnap = yield* personalSub.take;
        expect(doneSnap[0]!.status).toBe("completed");
        const coordDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, taskId),
        );
        expect(coordDetails.machineId).toBe(mac.id);
        expect(coordDetails.status).toBe("completed");
        expect(coordDetails.result).toBe("Combined summary");
        yield* personalSub.stop;
      }),
    ),
);

it.effect(
  "delivers real-time updates without dropping events in the snapshot-subscribe window and closes revoked streams",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const macSecret = "33".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          members: [{ name: "Mac", secretHex: macSecret }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          coordinatorDigest: "44".repeat(32),
        });
        const enterTell = yield* Deferred.make<void>();
        const releaseTell = yield* Deferred.make<void>();
        let gateNextTell = false;

        const member = yield* makeHarness({
          network: memberNetwork,
          onSendToThread: () =>
            gateNextTell
              ? Deferred.succeed(enterTell, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseTell)),
                )
              : Effect.void,
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        const personal = coordinator.personalBinding!;
        const supervisor = member.supervisorBinding!;

        // Hold the member engine lock inside advance (during native.tell) while subscribe registers its PubSub subscription and waits on the lock.
        yield* coordinator.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "window-1",
          text: "Window race test",
        });
        const windowTaskId = taskKey(coordinatorNetwork.id, personal.id, "window-1");
        yield* coordinator.engine.tick;

        gateNextTell = true;
        const blockedTick = yield* Effect.forkChild(member.engine.tick);
        yield* Deferred.await(enterTell);

        // Start subscribing while the lock is held; queue a real change immediately after releasing the lock.
        const supSubFiber = yield* Effect.forkChild(
          startSubscriber(member.engine, supervisor.threadId),
        );
        yield* Deferred.succeed(releaseTell, undefined);
        yield* Fiber.join(blockedTick);
        const supSub = yield* Fiber.join(supSubFiber);
        expect(supSub.initial.map((item) => [item.id, item.status])).toEqual([
          [windowTaskId, "received"],
        ]);
        expect(yield* supSub.pending).toBe(0);

        // Back-to-back mutations on the personal stream arrive in exact order without waiting for tick.
        const personalSub = yield* startSubscriber(coordinator.engine, personal.threadId);
        expect(personalSub.initial.map((item) => item.id)).toEqual([windowTaskId]);
        yield* TestClock.adjust(Duration.seconds(1));
        yield* coordinator.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "burst-1",
          text: "Burst task",
        });
        const burstId = taskKey(coordinatorNetwork.id, personal.id, "burst-1");
        yield* TestClock.adjust(Duration.seconds(1));
        yield* coordinator.engine.run(personal.threadId, { action: "cancel", taskId: burstId });
        const afterNotify = yield* personalSub.take;
        const afterCancel = yield* personalSub.take;
        expect(afterNotify.find((item) => item.id === burstId)?.status).toBe("pending");
        expect(afterCancel.find((item) => item.id === burstId)?.status).toBe("cancelled");

        // Rotating the personal binding terminates the old subscriber with a typed error on the next change.
        const rotatedBinding: Binding = {
          ...personal,
          threadId: ThreadId.make("pavra-assistant-rotated"),
        };
        coordinator.personalBinding = rotatedBinding;
        yield* coordinator.engine.run(rotatedBinding.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "burst-1",
          text: "New conversation task",
        });
        // Old personal subscriber does not see new conversation's task (summaries unchanged for old threadId).
        expect(yield* personalSub.pending).toBe(0);
        // Trigger a change on the old conversation's task (windowTaskId) -> old stream fails with capability_denied.
        coordinator.setPeerSender((_peer, body) => {
          const req = decodeJson(body) as { readonly id?: string };
          if (req.id === windowTaskId) {
            return Effect.succeed(
              encodeJson({
                id: windowTaskId,
                status: "completed",
                result: "Completed after rotation",
              }),
            );
          }
          return member.engine.receive(body);
        });
        yield* coordinator.engine.tick;
        const streamFailure = yield* personalSub.failure;
        expect(isMcpFailure(streamFailure)).toBe(true);
        expect(streamFailure.code).toBe("capability_denied");

        yield* supSub.stop;
        yield* personalSub.stop;
      }),
    ),
);

it.effect(
  "dispatches and isolates side-chat tasks, avoids requestId collisions with v1 main chat, and delivers reports only to the originating chat",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const projectId = ProjectId.make("proj-mac-auth");
        const macSecret = "33".repeat(32);
        const miniSecret = "55".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          members: [
            { name: "Mac", secretHex: macSecret },
            { name: "Mini", secretHex: miniSecret },
          ],
        });
        const mac = coordinatorNetwork.members[0]!;
        const mini = coordinatorNetwork.members[1]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          projects: [projectId],
          coordinatorDigest: "44".repeat(32),
        });
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [{ id: projectId, title: "Mac Auth", deletedAt: null, archivedAt: null }],
        });
        const coordinator = yield* makeHarness({ network: coordinatorNetwork });
        const personal = coordinator.personalBinding!;
        const sideA = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
        );
        const sideB = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
        );
        const sideAProject = ProjectId.make(`pavra-home-side-${personal.id}-aaaaaaaa`);
        const sideBProject = ProjectId.make(`pavra-home-side-${personal.id}-bbbbbbbb`);
        coordinator.registerSideChat(sideA, sideAProject);
        coordinator.registerSideChat(sideB, sideBProject);

        const mainSub = yield* startSubscriber(coordinator.engine, personal.threadId);
        const sideASub = yield* startSubscriber(coordinator.engine, sideA);
        const sideBSub = yield* startSubscriber(coordinator.engine, sideB);

        // Side chats reject unknown machines.
        expect(
          yield* Effect.isFailure(
            coordinator.engine.run(sideA, {
              action: "notify",
              machineId: "0".repeat(64),
              requestId: "forbid-unknown",
              text: "Must fail on unknown host",
            }),
          ),
        ).toBe(true);

        // Main chat and two side chats all use the same requestId without collision or existence leak.
        yield* coordinator.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "shared-req",
          text: "Main chat work",
        });
        yield* coordinator.engine.run(sideA, {
          action: "notify",
          machineId: mac.id,
          requestId: "shared-req",
          text: "Side A Mac work",
        });
        yield* coordinator.engine.run(sideB, {
          action: "notify",
          machineId: mac.id,
          requestId: "shared-req",
          text: "Side B remote work",
        });

        const mainTaskId = taskKey(coordinatorNetwork.id, personal.id, "shared-req");
        const sideATaskId = taskKey(coordinatorNetwork.id, personal.id, sideA, "shared-req");
        const sideBTaskId = taskKey(coordinatorNetwork.id, personal.id, sideB, "shared-req");
        expect(new Set([mainTaskId, sideATaskId, sideBTaskId]).size).toBe(3);

        // Duplicate retry with same requestId/machine/text on sideA deduplicates; conflicting body fails.
        const retryRes = yield* coordinator.engine.run(sideA, {
          action: "notify",
          machineId: mac.id,
          requestId: "shared-req",
          text: "Side A Mac work",
        });
        expect(decodeJson(retryRes.message)).toMatchObject({ taskId: sideATaskId });
        expect(
          yield* Effect.isFailure(
            coordinator.engine.run(sideA, {
              action: "notify",
              machineId: mac.id,
              requestId: "shared-req",
              text: "Different side A work",
            }),
          ),
        ).toBe(true);

        // Side chats can dispatch to multiple members; verify peer payload contains only id, action and text.
        yield* coordinator.engine.run(sideA, {
          action: "notify",
          machineId: mini.id,
          requestId: "side-a-remote",
          text: "Build Mini artifact",
        });
        const sideARemoteId = taskKey(coordinatorNetwork.id, personal.id, sideA, "side-a-remote");

        // Main chat acts as the personal task hub across main + active side chats; side chats stay
        // strictly scoped to their own tasks.
        let mainSnap: readonly PavraTaskSummary[] = [];
        for (let i = 0; i < 10 && mainSnap.length < 4; i += 1) {
          mainSnap = yield* mainSub.take;
        }
        expect(new Set(mainSnap.map((item) => item.id))).toEqual(
          new Set([mainTaskId, sideATaskId, sideARemoteId, sideBTaskId]),
        );
        expect(mainSnap.find((item) => item.id === mainTaskId)?.originChatId).toBeUndefined();
        expect(mainSnap.find((item) => item.id === sideATaskId)?.originChatId).toBe(sideA);
        expect(mainSnap.find((item) => item.id === sideBTaskId)?.originChatId).toBe(sideB);
        expect((yield* sideASub.take).map((item) => item.id)).toEqual([sideATaskId]);
        expect((yield* sideASub.take).map((item) => item.id)).toEqual([sideARemoteId, sideATaskId]);
        expect((yield* sideBSub.take).map((item) => item.id)).toEqual([sideBTaskId]);
        expect(yield* sideBSub.pending).toBe(0);

        // Main chat CAN read status/details of active side-chat tasks (with originChatId).
        // Side chats STILL cannot inspect or cancel each other's or main chat's tasks.
        for (const sideTask of [sideATaskId, sideARemoteId] as const) {
          const hubStatus = decodeJson(
            (yield* coordinator.engine.run(personal.threadId, {
              action: "status",
              taskId: sideTask,
            })).message,
          ) as { readonly taskId: string; readonly originChatId?: string };
          expect(hubStatus.taskId).toBe(sideTask);
          expect(hubStatus.originChatId).toBe(sideA);
          const hubDetails = decodeDetails(
            yield* coordinator.engine.details(personal.threadId, sideTask),
          );
          expect(hubDetails.originChatId).toBe(sideA);
        }
        for (const [caller, foreignTask] of [
          [sideB, sideATaskId],
          [sideB, mainTaskId],
          [sideA, mainTaskId],
          [sideA, sideBTaskId],
        ] as const) {
          expect(
            yield* Effect.isFailure(
              coordinator.engine.run(caller, { action: "status", taskId: foreignTask }),
            ),
          ).toBe(true);
          expect(
            yield* Effect.isFailure(
              coordinator.engine.run(caller, { action: "cancel", taskId: foreignTask }),
            ),
          ).toBe(true);
          expect(yield* Effect.isFailure(coordinator.engine.details(caller, foreignTask))).toBe(
            true,
          );
        }
        expect(yield* Effect.isFailure(coordinator.engine.run(sideA, { action: "projects" }))).toBe(
          true,
        );

        // Pre-attempt cancel from sideB stops immediately without affecting sideA or main.
        yield* coordinator.engine.run(sideB, { action: "cancel", taskId: sideBTaskId });
        expect((yield* sideBSub.take).find((item) => item.id === sideBTaskId)?.status).toBe(
          "cancelled",
        );

        const peerBodies: Array<Record<string, unknown>> = [];
        let miniDone = false;
        coordinator.setPeerSender((peer, body) => {
          const parsed = decodeJson(body) as Record<string, unknown>;
          peerBodies.push(parsed);
          if (peer.id === mac.id) {
            return member.engine.receive(body);
          }
          return Effect.sync(() => {
            if (parsed.id === sideARemoteId && miniDone) {
              return encodeJson({
                id: parsed.id,
                status: "completed",
                result: "Mini build ready",
              });
            }
            return encodeJson({ id: parsed.id, status: "working" });
          });
        });

        // Tick delivers sideA tasks to Mac member and Mini member.
        yield* coordinator.engine.tick;
        yield* member.engine.tick;
        const sideAPeerNotify = peerBodies.find(
          (body) => body.id === sideARemoteId && body.action === "notify",
        );
        expect(sideAPeerNotify).toEqual({
          id: sideARemoteId,
          action: "notify",
          text: "Build Mini artifact",
        });

        // Mac executes sideATaskId as a 2-tier direct worker and settles deterministically.
        const sideAMacDetails = decodeDetails(
          yield* coordinator.engine.details(sideA, sideATaskId),
        );
        expect(sideAMacDetails.machineId).toBe(mac.id);
        const sideAWorkerThread = ThreadId.make("pavra-worker-" + sideATaskId);
        const sideAWorkerKey = taskKey("direct-start", sideATaskId);
        member.setRunStatus(sideAWorkerThread, sideAWorkerKey, "completed", "Mac checks succeeded");
        yield* member.engine.tick;
        miniDone = true;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        // Full result reports for sideA's tasks go ONLY to sideA with sideA's projectId;
        // Main chat receives concise hub briefings (never raw side-chat result deliveries), and sideB receives neither.
        const sideAReports = coordinator.sentMessages.filter(
          (msg) =>
            msg.messageId === MessageId.make("pavra-message-result-" + sideATaskId) ||
            msg.messageId === MessageId.make("pavra-message-result-" + sideARemoteId),
        );
        expect(sideAReports).toHaveLength(2);
        expect(sideAReports.every((msg) => msg.threadId === sideA)).toBe(true);
        expect(sideAReports.every((msg) => msg.projectId === sideAProject)).toBe(true);
        const mainHubBriefings = coordinator.sentMessages.filter(
          (msg) => msg.threadId === personal.threadId,
        );
        expect(mainHubBriefings).toHaveLength(2);
        expect(
          mainHubBriefings.every(
            (msg) =>
              String(msg.messageId).startsWith("pavra-message-hub-") &&
              msg.text.includes("Pavra main-chat hub update"),
          ),
        ).toBe(true);
        expect(
          coordinator.sentMessages.some(
            (msg) =>
              msg.threadId === sideB &&
              msg.messageId !== MessageId.make("pavra-message-result-" + sideBTaskId),
          ),
        ).toBe(false);

        expect((yield* coordinator.engine.details(sideA, sideATaskId)).result).toBe(
          "Mac checks succeeded",
        );
        expect((yield* coordinator.engine.details(sideA, sideARemoteId)).result).toBe(
          "Mini build ready",
        );

        yield* mainSub.stop;
        yield* sideASub.stop;
        yield* sideBSub.stop;
      }),
    ),
);

it.effect(
  "never falls back to main chat for invalid or deleted side chats, and preserves reports while blocking new tasks on archived chats until restored",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const network = buildNetwork({
          role: "coordinator",
          name: "Spark",
          members: [{ name: "Mac", secretHex: "33".repeat(32) }],
        });
        const mac = network.members[0]!;
        const harness = yield* makeHarness({ network });
        const personal = harness.personalBinding!;

        const unregisteredSide = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}99999999-9999-4999-8999-999999999999`,
        );
        const deletedSide = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}dddddddd-dddd-4ddd-8ddd-dddddddddddd`,
        );
        const archivedSide = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}cccccccc-cccc-4ccc-8ccc-cccccccccccc`,
        );
        const deletedSideProject = ProjectId.make(`pavra-home-side-${personal.id}-dddddddd`);
        const archivedSideProject = ProjectId.make(`pavra-home-side-${personal.id}-cccccccc`);
        const deletedEntry = harness.registerSideChat(deletedSide, deletedSideProject);
        const archivedEntry = harness.registerSideChat(archivedSide, archivedSideProject);

        // Unregistered side chat cannot notify, subscribe, or inspect details.
        for (const call of [
          harness.engine.run(unregisteredSide, { action: "machines" }).pipe(Effect.asVoid),
          harness.engine.subscribe(unregisteredSide).pipe(Stream.runHead, Effect.asVoid),
          harness.engine.details(unregisteredSide, taskKey("any")).pipe(Effect.asVoid),
        ]) {
          const outcome = yield* Effect.result(call);
          expect(Result.isFailure(outcome)).toBe(true);
          if (Result.isFailure(outcome)) expect(outcome.failure.code).toBe("capability_denied");
        }

        // Start one task in deletedSide and two tasks in archivedSide (one completes, one can be cancelled while archived).
        let completeAll = false;
        harness.setPeerSender((_peer, body) =>
          Effect.sync(() => {
            const req = decodeJson(body) as { readonly id: string; readonly action: string };
            if (req.action === "cancel") return encodeJson({ id: req.id, status: "cancelled" });
            return encodeJson({
              id: req.id,
              status: completeAll ? "completed" : "working",
              ...(completeAll ? { result: "Finished report" } : {}),
            });
          }),
        );

        yield* harness.engine.run(deletedSide, {
          action: "notify",
          machineId: mac.id,
          requestId: "del-1",
          text: "Task from deleted side chat",
        });
        yield* harness.engine.run(archivedSide, {
          action: "notify",
          machineId: mac.id,
          requestId: "arch-report",
          text: "Task completing while archived",
        });
        yield* harness.engine.run(archivedSide, {
          action: "notify",
          machineId: mac.id,
          requestId: "arch-cancel",
          text: "Task cancelled while archived",
        });
        const deletedTaskId = taskKey(network.id, personal.id, deletedSide, "del-1");
        const archivedReportId = taskKey(network.id, personal.id, archivedSide, "arch-report");
        const archivedCancelId = taskKey(network.id, personal.id, archivedSide, "arch-cancel");

        const deletedSub = yield* startSubscriber(harness.engine, deletedSide);
        const archivedSub = yield* startSubscriber(harness.engine, archivedSide);
        yield* harness.engine.tick;
        yield* deletedSub.take;
        yield* archivedSub.take;
        yield* archivedSub.take;

        // Delete deletedSide and soft-archive archivedSide.
        deletedEntry.deleted = true;
        archivedEntry.archived = true;

        // Archived side chat cannot initiate new tasks.
        const blockedNotify = yield* Effect.result(
          harness.engine.run(archivedSide, {
            action: "notify",
            machineId: mac.id,
            requestId: "arch-new",
            text: "Must be blocked while archived",
          }),
        );
        expect(Result.isFailure(blockedNotify)).toBe(true);
        if (Result.isFailure(blockedNotify)) {
          expect(blockedNotify.failure.code).toBe("capability_denied");
        }

        // Archived side chat can still cancel an active task it owns.
        yield* harness.engine.run(archivedSide, { action: "cancel", taskId: archivedCancelId });
        const afterCancel = yield* archivedSub.take;
        expect(afterCancel.find((item) => item.id === archivedCancelId)?.status).toBe("cancelling");

        // Complete remote tasks -> deletedSub closes with capability_denied; archivedSub receives completed report.
        completeAll = true;
        yield* harness.engine.tick;
        const deletedFailure = yield* deletedSub.failure;
        expect(deletedFailure.code).toBe("capability_denied");

        const archivedCompleted = yield* archivedSub.take;
        const reportSummary = archivedCompleted.find((item) => item.id === archivedReportId);
        expect(reportSummary?.status).toBe("completed");
        expect(reportSummary?.reportPreview).toBe("Finished report");
        expect((yield* harness.engine.details(archivedSide, archivedReportId)).result).toBe(
          "Finished report",
        );

        // Next tick tries to deliver terminal reports:
        // - deletedSide MUST NOT deliver to deletedSide or fall back to main chat.
        // - archivedSide MUST hold report delivery while archived (no surprise run, no fallback to main chat).
        yield* harness.engine.tick;
        expect(harness.sentMessages).toEqual([]);
        expect(yield* Effect.isFailure(harness.engine.details(deletedSide, deletedTaskId))).toBe(
          true,
        );
        expect(
          yield* Effect.isFailure(harness.engine.details(personal.threadId, deletedTaskId)),
        ).toBe(true);

        // Restoring archivedSide recovers pending report delivery to archivedSide (with its projectId)
        // and sends a concise hub briefing to main chat for archivedReportId, while deletedSide gets zero
        // deliveries and main chat gets zero deliveries for deletedTaskId.
        archivedEntry.archived = false;
        yield* harness.engine.tick;
        const delivered = harness.sentMessages.filter(
          (msg) => msg.messageId === MessageId.make("pavra-message-result-" + archivedReportId),
        );
        expect(delivered).toHaveLength(1);
        expect(delivered[0]?.threadId).toBe(archivedSide);
        expect(delivered[0]?.projectId).toBe(archivedSideProject);
        const mainHubNotices = harness.sentMessages.filter(
          (msg) => msg.threadId === personal.threadId,
        );
        expect(mainHubNotices).toHaveLength(1);
        expect(String(mainHubNotices[0]?.messageId).startsWith("pavra-message-hub-")).toBe(true);
        expect(mainHubNotices[0]?.text).toContain(archivedReportId);
        expect(mainHubNotices[0]?.text).not.toContain(deletedTaskId);
        expect(harness.sentMessages.some((msg) => msg.threadId === deletedSide)).toBe(false);

        const resumedNotify = yield* harness.engine.run(archivedSide, {
          action: "notify",
          machineId: mac.id,
          requestId: "arch-restored",
          text: "Allowed after restore",
        });
        expect(decodeJson(resumedNotify.message)).toMatchObject({
          taskId: taskKey(network.id, personal.id, archivedSide, "arch-restored"),
          status: "pending",
        });

        yield* deletedSub.stop;
        yield* archivedSub.stop;
      }),
    ),
);

it.effect(
  "persists bounded history across restarts, deduplicates retries and disconnect cancels, and restricts evicted task details to the owner",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const projectId = ProjectId.make("proj-mac");
        const memberSecret = "33".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          members: [{ name: "Mac", secretHex: memberSecret }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: memberSecret,
          projects: [projectId],
          coordinatorDigest: coordinatorNetwork.id,
        });
        const coordinator = yield* makeHarness({ network: coordinatorNetwork });
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [{ id: projectId, title: "Mac App", deletedAt: null, archivedAt: null }],
        });
        const personal = coordinator.personalBinding!;

        // 1. Retried notify after a dropped reply records once on member and once on coordinator.
        let transportMode: "drop-after-receive" | "live" | "offline" = "drop-after-receive";
        coordinator.setPeerSender((_peer, body) => {
          if (transportMode === "offline") {
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Supervisor offline.",
              }),
            );
          }
          if (transportMode === "drop-after-receive") {
            return member.engine.receive(body).pipe(
              Effect.andThen(
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Reply dropped after delivery.",
                  }),
                ),
              ),
            );
          }
          return member.engine.receive(body);
        });

        const sub = yield* startSubscriber(coordinator.engine, personal.threadId);
        yield* coordinator.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "retry-disconnect",
          text: "Check Mac build",
        });
        const retryTaskId = taskKey(coordinatorNetwork.id, personal.id, "retry-disconnect");
        const createdSnap = yield* sub.take;
        const t0 = "1970-01-01T00:00:00.000Z";
        expect(createdSnap[0]!.history).toEqual([{ status: "pending", at: t0 }]);

        // Identical personal notify retry does not duplicate history.
        yield* TestClock.adjust(Duration.seconds(2));
        yield* coordinator.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "retry-disconnect",
          text: "Check Mac build",
        });
        expect(yield* sub.pending).toBe(0);

        // Member receives at T=2s, reply drops -> coordinator marks unreachable without advancing status.
        yield* coordinator.engine.tick;
        const droppedSnap = yield* sub.take;
        expect(droppedSnap[0]!.status).toBe("pending");
        expect(droppedSnap[0]!.unreachable).toBe(true);
        expect(droppedSnap[0]!.history).toEqual([{ status: "pending", at: t0 }]);

        // Retry succeeds at T=5s -> member preserves original T=2s working entry, coordinator records working at T=5s.
        transportMode = "live";
        yield* TestClock.adjust(Duration.seconds(3));
        yield* coordinator.engine.tick;
        const workingSnap = yield* sub.take;
        expect(workingSnap[0]!.status).toBe("working");
        expect(workingSnap[0]!.unreachable).toBe(false);
        expect(workingSnap[0]!.history).toEqual([
          { status: "pending", at: t0 },
          { status: "working", at: "1970-01-01T00:00:05.000Z" },
        ]);

        // Coordinator disconnects at T=9s and cancels while offline at T=13s.
        transportMode = "offline";
        yield* TestClock.adjust(Duration.seconds(4));
        yield* coordinator.engine.tick;
        const offlineSnap = yield* sub.take;
        expect(offlineSnap[0]!.unreachable).toBe(true);

        yield* TestClock.adjust(Duration.seconds(4));
        yield* coordinator.engine.run(personal.threadId, { action: "cancel", taskId: retryTaskId });
        const cancellingSnap = yield* sub.take;
        expect(cancellingSnap[0]!.status).toBe("cancelling");

        // Offline cancel retries do not duplicate cancelling.
        yield* TestClock.adjust(Duration.seconds(4));
        yield* coordinator.engine.tick;
        expect(yield* sub.pending).toBe(0);

        // Reconnect: member interrupts direct worker on directCancel (staying cancelling), then settles to cancelled on tick.
        transportMode = "live";
        yield* TestClock.adjust(Duration.seconds(4));
        yield* coordinator.engine.tick;
        const reconnectedCancelling = yield* sub.take;
        expect(reconnectedCancelling[0]!.status).toBe("cancelling");
        expect(reconnectedCancelling[0]!.unreachable).toBe(false);

        yield* TestClock.adjust(Duration.seconds(4));
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        const cancelledSnap = yield* sub.take;
        expect(cancelledSnap[0]!.history).toEqual([
          { status: "pending", at: t0 },
          { status: "working", at: "1970-01-01T00:00:05.000Z" },
          { status: "cancelling", at: "1970-01-01T00:00:13.000Z" },
          { status: "cancelled", at: "1970-01-01T00:00:25.000Z" },
        ]);

        // Cancel arriving at member before delivery returns cancelled deterministically.
        const unknownTaskId = taskKey("cancel-before-delivery");
        yield* TestClock.adjust(Duration.seconds(3));
        const preCancelReply1 = decodeJson(
          yield* member.engine.receive(encodeJson({ id: unknownTaskId, action: "cancel" })),
        );
        expect(preCancelReply1).toEqual({ id: unknownTaskId, status: "cancelled" });
        yield* TestClock.adjust(Duration.seconds(3));
        const preCancelReply2 = decodeJson(
          yield* member.engine.receive(encodeJson({ id: unknownTaskId, action: "cancel" })),
        );
        expect(preCancelReply2).toEqual({ id: unknownTaskId, status: "cancelled" });

        // 2. Cap history at 12 entries (oldest to newest) and persist across engine restart.
        let syntheticStatus: PavraTaskStatus = "received";
        let syntheticResult: string | undefined;
        coordinator.setPeerSender((_peer, body) =>
          Effect.sync(() => {
            const req = decodeJson(body) as { readonly id: string };
            return encodeJson({
              id: req.id,
              status: syntheticStatus,
              ...(syntheticResult ? { result: syntheticResult } : {}),
            });
          }),
        );

        yield* TestClock.adjust(Duration.seconds(12));
        yield* coordinator.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "capped-history",
          text: "Long oscillating task",
        });
        const cappedId = taskKey(coordinatorNetwork.id, personal.id, "capped-history");
        const expectedEntries: Array<{ readonly status: PavraTaskStatus; readonly at: string }> = [
          { status: "pending", at: "1970-01-01T00:00:43.000Z" },
        ];
        const statusSequence: readonly PavraTaskStatus[] = [
          "received",
          "working",
          "waiting",
          "working",
          "waiting",
          "working",
          "waiting",
          "working",
          "waiting",
          "working",
          "waiting",
          "working",
          "waiting",
          "completed",
        ];
        for (const [index, nextStatus] of statusSequence.entries()) {
          syntheticStatus = nextStatus;
          syntheticResult = nextStatus === "completed" ? "Finished after 15 states" : undefined;
          yield* TestClock.adjust(Duration.seconds(1));
          yield* coordinator.engine.tick;
          expectedEntries.push({
            status: nextStatus,
            at: `1970-01-01T00:00:${String(44 + index).padStart(2, "0")}.000Z`,
          });
        }
        const expectedCapped = expectedEntries.slice(-PAVRA_TASK_HISTORY_MAX);
        expect(expectedCapped).toHaveLength(PAVRA_TASK_HISTORY_MAX);

        // Also leave one in-flight task before restart to verify post-restart appends cleanly.
        syntheticStatus = "working";
        syntheticResult = undefined;
        yield* TestClock.adjust(Duration.seconds(2));
        yield* coordinator.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "survives-restart",
          text: "Continue after restart",
        });
        const restartId = taskKey(coordinatorNetwork.id, personal.id, "survives-restart");
        yield* TestClock.adjust(Duration.seconds(2));
        yield* coordinator.engine.tick;

        // Verify disk ledger stays v1 with exact bounded history persisted.
        const rawDisk = (yield* coordinator.readRawLedger()) as {
          readonly version: number;
          readonly outbox: readonly { readonly id: string; readonly history?: unknown }[];
        };
        expect(rawDisk.version).toBe(1);
        expect(rawDisk.outbox.find((row) => row.id === cappedId)?.history).toEqual(expectedCapped);

        yield* sub.stop;
        const inodeBeforeRestart = yield* coordinator.ledgerInode();
        const restarted = yield* coordinator.recreateEngine();
        const afterRestartSnap = yield* restarted
          .subscribe(personal.threadId)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        expect(yield* coordinator.ledgerInode()).toBe(inodeBeforeRestart);
        expect(afterRestartSnap.find((item) => item.id === cappedId)?.history).toEqual(
          expectedCapped,
        );
        const restartedDetails = decodeDetails(
          yield* restarted.details(personal.threadId, cappedId),
        );
        expect(restartedDetails.history).toEqual(expectedCapped);
        expect(restartedDetails.machineId).toBe(mac.id);
        expect(restartedDetails.machineName).toBe("Mac");
        expect(restartedDetails.status).toBe("completed");
        expect(restartedDetails.updatedAt).toBe(expectedCapped.at(-1)?.at);

        // Post-restart transition appends onto persisted history.
        syntheticStatus = "completed";
        syntheticResult = "Done after restart";
        yield* TestClock.adjust(Duration.seconds(3));
        yield* restarted.tick;
        const postRestartDetails = decodeDetails(
          yield* restarted.details(personal.threadId, restartId),
        );
        expect(postRestartDetails.history).toEqual([
          { status: "pending", at: "1970-01-01T00:00:59.000Z" },
          { status: "working", at: "1970-01-01T00:01:01.000Z" },
          { status: "completed", at: "1970-01-01T00:01:04.000Z" },
        ]);

        // 3. Side chat with >8 terminal tasks keeps subscribe capped at 8, serves evicted task details only to owner.
        const sideA = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}11111111-1111-4111-8111-111111111111`,
        );
        const sideB = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}22222222-2222-4222-8222-222222222222`,
        );
        coordinator.registerSideChat(
          sideA,
          ProjectId.make(`pavra-home-side-${personal.id}-11111111`),
        );
        coordinator.registerSideChat(
          sideB,
          ProjectId.make(`pavra-home-side-${personal.id}-22222222`),
        );

        const sideTaskIds: string[] = [];
        for (let index = 0; index < 10; index += 1) {
          yield* TestClock.adjust(Duration.seconds(1));
          yield* restarted.run(sideA, {
            action: "notify",
            machineId: mac.id,
            requestId: `evict-${index}`,
            text: `Side task ${index}\nPrivate detail ${index}`,
          });
          const taskId = taskKey(coordinatorNetwork.id, personal.id, sideA, `evict-${index}`);
          sideTaskIds.push(taskId);
          syntheticStatus = "completed";
          syntheticResult = `Report ${index}`;
          yield* TestClock.adjust(Duration.seconds(1));
          yield* restarted.tick;
        }

        const sideSnap = yield* restarted
          .subscribe(sideA)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        expect(sideSnap).toHaveLength(8);
        expect(sideSnap.map((item) => item.id)).toEqual(sideTaskIds.slice(2).reverse());
        for (const summary of sideSnap) {
          expect("text" in summary).toBe(false);
          expect("result" in summary).toBe(false);
          expect("workers" in summary).toBe(false);
          for (const entry of summary.history ?? []) {
            expect(Object.keys(entry).sort()).toEqual(["at", "status"]);
          }
        }

        // Oldest evicted task is absent from subscribe, yet its owner can read status/time/machine/history via details.
        const evictedId = sideTaskIds[0]!;
        expect(sideSnap.some((item) => item.id === evictedId)).toBe(false);
        const evictedDetails = decodeDetails(yield* restarted.details(sideA, evictedId));
        expect(evictedDetails.machineId).toBe(mac.id);
        expect(evictedDetails.machineName).toBe("Mac");
        expect(evictedDetails.status).toBe("completed");
        expect(evictedDetails.updatedAt).toBe(evictedDetails.history?.at(-1)?.at);
        expect(evictedDetails.history?.map((entry) => entry.status)).toEqual([
          "pending",
          "completed",
        ]);
        expect(evictedDetails.result).toBe("Report 0");
        expect(evictedDetails.workers).toEqual([]);

        // Main chat hub can inspect evicted sideA details with originChatId; unauthorized callers cannot.
        const mainEvictedDetails = decodeDetails(
          yield* restarted.details(personal.threadId, evictedId),
        );
        expect(mainEvictedDetails.originChatId).toBe(sideA);
        for (const unauthorized of [
          sideB,
          ThreadId.make("pavra-supervisor-current"),
          ThreadId.make("pavra-assistant-impostor"),
        ]) {
          expect(yield* Effect.isFailure(restarted.details(unauthorized, evictedId))).toBe(true);
        }
      }),
    ),
);

it.effect(
  "serves per-conversation work overview with real sync reachability, privacy isolation, archived read-only access, and restart reset",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const macProject = ProjectId.make("proj-mac-secret");
        const macSecret = "44".repeat(32);
        const miniSecret = "55".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          members: [
            { name: "Mac", secretHex: macSecret },
            { name: "Mini", secretHex: miniSecret },
          ],
        });
        const mac = coordinatorNetwork.members[0]!;
        const mini = coordinatorNetwork.members[1]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          projects: [macProject],
          coordinatorDigest: coordinatorNetwork.id,
        });

        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
        });
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [{ id: macProject, title: "Secret Repo", deletedAt: null, archivedAt: null }],
        });
        const personal = coordinator.personalBinding!;
        const fakeSupervisorThreadId = ThreadId.make("pavra-supervisor-current");
        const sideChat = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}33333333-3333-4333-8333-333333333333`,
        );
        const spaceChat = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}44444444-4444-4444-8444-444444444444`,
        );
        const deletedSide = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}55555555-5555-4555-8555-555555555555`,
        );
        const sideEntry = coordinator.registerSideChat(
          sideChat,
          ProjectId.make(`pavra-home-side-${personal.id}-33333333`),
        );
        coordinator.registerSideChat(
          spaceChat,
          ProjectId.make(`pavra-home-side-${personal.id}-44444444`),
        );
        const deletedEntry = coordinator.registerSideChat(
          deletedSide,
          ProjectId.make(`pavra-home-side-${personal.id}-55555555`),
        );
        deletedEntry.deleted = true;

        // Member hosts, supervisors, ordinary threads, impostors, and deleted side chats are denied.
        for (const call of [
          member.engine.overview({ threadId: fakeSupervisorThreadId }),
          member.engine.overview({ threadId: personal.threadId }),
          coordinator.engine.overview({ threadId: fakeSupervisorThreadId }),
          coordinator.engine.overview({ threadId: ThreadId.make("ordinary-thread") }),
          coordinator.engine.overview({ threadId: ThreadId.make("pavra-assistant-impostor") }),
          coordinator.engine.overview({
            threadId: ThreadId.make(
              `${PAVRA_SIDE_CHAT_PREFIX}99999999-9999-4999-8999-999999999999`,
            ),
          }),
          coordinator.engine.overview({ threadId: deletedSide }),
        ]) {
          const outcome = yield* Effect.result(call);
          expect(Result.isFailure(outcome)).toBe(true);
          if (Result.isFailure(outcome)) {
            expect(isMcpFailure(outcome.failure)).toBe(true);
            expect(outcome.failure.code).toBe("capability_denied");
          }
        }

        let peerCalls = 0;
        let macOnline = true;
        let miniMode: "offline" | "completed" = "offline";
        coordinator.setPeerSender((peer, body) =>
          Effect.gen(function* () {
            peerCalls += 1;
            const req = decodeJson(body) as { readonly id: string };
            if (peer.id === mac.id) {
              if (!macOnline) {
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Supervisor offline.",
                });
              }
              return yield* member.engine.receive(body);
            }
            if (miniMode === "offline") {
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Supervisor offline.",
              });
            }
            return encodeJson({
              id: req.id,
              status: "completed",
              result: "Mini build ready\nDetailed private log output",
            });
          }),
        );

        // Fresh coordinator: overview triggers zero network calls and lists local coordinator + bound members with zero secrets.
        const initialMain = decodeOverview(
          yield* coordinator.engine.overview({ threadId: personal.threadId }),
        );
        expect(peerCalls).toBe(0);
        expect(initialMain).toEqual({
          threadId: personal.threadId,
          machines: [
            { id: coordinatorNetwork.id, name: "Spark", state: "local", lastContactAt: null },
            { id: mac.id, name: "Mac", state: "unknown", lastContactAt: null },
            { id: mini.id, name: "Mini", state: "unknown", lastContactAt: null },
          ],
          reports: [],
          nextBeforeTaskId: null,
        });
        const initialJson = JSON.stringify(initialMain);
        for (const secret of [
          mac.token,
          mac.origin,
          mini.token,
          mini.origin,
          coordinatorNetwork.relayUrl,
          coordinatorNetwork.registrationKey,
          macProject,
        ]) {
          expect(initialJson).not.toContain(secret);
        }

        // Queue tasks to Mac (two tasks: one completes via real member worker, one stays active) and Mini (offline): before tick, no member has been contacted.
        yield* coordinator.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "mac-audit",
          text: "Audit Mac repo\nPrivate mac details",
        });
        yield* coordinator.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "mac-work",
          text: "Build Mac client\nPrivate mac prompt",
        });
        yield* coordinator.engine.run(personal.threadId, {
          action: "notify",
          machineId: mini.id,
          requestId: "mini-work",
          text: "Check Mini host",
        });
        const macAuditTaskId = taskKey(coordinatorNetwork.id, personal.id, "mac-audit");
        const macWorkTaskId = taskKey(coordinatorNetwork.id, personal.id, "mac-work");

        const beforeTick = decodeOverview(
          yield* coordinator.engine.overview({ threadId: personal.threadId }),
        );
        expect(beforeTick.machines.map((m) => [m.name, m.state, m.lastContactAt])).toEqual([
          ["Spark", "local", null],
          ["Mac", "unknown", null],
          ["Mini", "unknown", null],
        ]);
        expect(peerCalls).toBe(0);

        const mainSub = yield* startSubscriber(coordinator.engine, personal.threadId);

        // T1: Mac succeeds (received), Mini fails before any success.
        yield* TestClock.adjust(Duration.seconds(10));
        yield* coordinator.engine.tick;
        const t1 = "1970-01-01T00:00:10.000Z";
        const afterT1 = decodeOverview(
          yield* coordinator.engine.overview({ threadId: personal.threadId }),
        );
        expect(afterT1.machines).toEqual([
          { id: coordinatorNetwork.id, name: "Spark", state: "local", lastContactAt: null },
          { id: mac.id, name: "Mac", state: "contacted", lastContactAt: t1 },
          { id: mini.id, name: "Mini", state: "unreachable", lastContactAt: null },
        ]);
        expect(afterT1.reports).toEqual([]);

        // Side chat and space chat remain completely isolated from main chat's observed contact state.
        for (const isolatedThread of [sideChat, spaceChat]) {
          const isolated = decodeOverview(
            yield* coordinator.engine.overview({ threadId: isolatedThread }),
          );
          expect(isolated.machines).toEqual([
            { id: coordinatorNetwork.id, name: "Spark", state: "local", lastContactAt: null },
            { id: mac.id, name: "Mac", state: "unknown", lastContactAt: null },
            { id: mini.id, name: "Mini", state: "unknown", lastContactAt: null },
          ]);
          expect(isolated.reports).toEqual([]);
        }

        // Complete macAuditTaskId via Mac 2-tier direct worker and verify report preview & private detail redaction.
        const macAuditWorkerId = ThreadId.make("pavra-worker-" + macAuditTaskId);
        member.setRunStatus(
          macAuditWorkerId,
          taskKey("direct-start", macAuditTaskId),
          "completed",
          "Mac audit clean\nFull private supervisor report",
        );
        yield* member.engine.tick;
        yield* TestClock.adjust(Duration.seconds(5));
        yield* coordinator.engine.tick;
        const tAuditSync = "1970-01-01T00:00:15.000Z";
        // Drain pending subscription batches before steady-state poll check.
        while ((yield* mainSub.pending) > 0) {
          yield* mainSub.take;
        }
        // Deliver the terminal audit report so only mac-work (active on Mac) and mini-work (offline) remain open.
        yield* coordinator.engine.tick;
        while ((yield* mainSub.pending) > 0) {
          yield* mainSub.take;
        }

        // T2: steady-state poll on Mac (status unchanged) refreshes lastContactAt in memory without rewriting ledger or spamming subscribers.
        const inodeBeforeSteady = yield* coordinator.ledgerInode();
        yield* TestClock.adjust(Duration.seconds(5));
        const t2 = "1970-01-01T00:00:20.000Z";
        yield* coordinator.engine.tick;
        expect(yield* coordinator.ledgerInode()).toBe(inodeBeforeSteady);
        expect(yield* mainSub.pending).toBe(0);
        const afterT2 = decodeOverview(
          yield* coordinator.engine.overview({ threadId: personal.threadId }),
        );
        expect(afterT2.machines[1]).toEqual({
          id: mac.id,
          name: "Mac",
          state: "contacted",
          lastContactAt: t2,
        });
        expect(afterT2.reports).toHaveLength(1);
        expect(afterT2.reports[0]!.id).toBe(macAuditTaskId);
        expect(afterT2.reports[0]!.reportPreview).toBe("Mac audit clean");
        expect(afterT2.reports[0]!.updatedAt).toBe(tAuditSync);
        expect("text" in afterT2.reports[0]!).toBe(false);
        expect("result" in afterT2.reports[0]!).toBe(false);
        expect("workers" in afterT2.reports[0]!).toBe(false);
        expect(JSON.stringify(afterT2)).not.toContain("Full private supervisor report");

        // T3: Mac disconnects -> state becomes unreachable while preserving T2 as lastContactAt.
        macOnline = false;
        yield* TestClock.adjust(Duration.seconds(5));
        yield* coordinator.engine.tick;
        const afterDisconnect = decodeOverview(
          yield* coordinator.engine.overview({ threadId: personal.threadId }),
        );
        expect(afterDisconnect.machines[1]).toEqual({
          id: mac.id,
          name: "Mac",
          state: "unreachable",
          lastContactAt: t2,
        });

        // T4: Mac recovers and completes mac-work -> state returns to contacted at T4 and report appears newest first.
        macOnline = true;
        const macWorkWorkerId = ThreadId.make("pavra-worker-" + macWorkTaskId);
        member.setRunStatus(
          macWorkWorkerId,
          taskKey("direct-start", macWorkTaskId),
          "completed",
          "Mac build ready\nDetailed private log output",
        );
        yield* member.engine.tick;
        yield* TestClock.adjust(Duration.seconds(5));
        const t4 = "1970-01-01T00:00:30.000Z";
        yield* coordinator.engine.tick;
        const afterRecover = decodeOverview(
          yield* coordinator.engine.overview({ threadId: personal.threadId }),
        );
        expect(afterRecover.machines[1]).toEqual({
          id: mac.id,
          name: "Mac",
          state: "contacted",
          lastContactAt: t4,
        });
        expect(afterRecover.reports.map((item) => item.id)).toEqual([
          macWorkTaskId,
          macAuditTaskId,
        ]);
        expect(afterRecover.reports[0]!.reportPreview).toBe("Mac build ready");
        expect(JSON.stringify(afterRecover)).not.toContain("Detailed private log output");

        // T5: local delivery tick for completed Mac task does not contact Mac or advance Mac's lastContactAt.
        const peerCallsBeforeDelivery = peerCalls;
        yield* TestClock.adjust(Duration.seconds(5));
        yield* coordinator.engine.tick;
        // Only Mini's still-pending task calls peerSender (1 call); Mac tasks are already terminal and delivered locally.
        expect(peerCalls).toBe(peerCallsBeforeDelivery + 1);
        const afterDelivery = decodeOverview(
          yield* coordinator.engine.overview({ threadId: personal.threadId }),
        );
        expect(afterDelivery.machines[1]).toEqual({
          id: mac.id,
          name: "Mac",
          state: "contacted",
          lastContactAt: t4,
        });

        // Details remains the on-demand path for full request/report with machineId and never exposes member workers to personal chats.
        const auditDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, macAuditTaskId),
        );
        expect(auditDetails.machineId).toBe(mac.id);
        expect(auditDetails.result).toBe("Mac audit clean\nFull private supervisor report");
        expect(auditDetails.workers).toEqual([]);

        // Archived personal main and side chats retain read-only overview access with zero peer calls or disk writes.
        coordinator.personalArchived = true;
        sideEntry.archived = true;
        const callsBeforeArchivedRead = peerCalls;
        const inodeBeforeArchivedRead = yield* coordinator.ledgerInode();
        const archivedMain = decodeOverview(
          yield* coordinator.engine.overview({ threadId: personal.threadId }),
        );
        const archivedSide = decodeOverview(
          yield* coordinator.engine.overview({ threadId: sideChat }),
        );
        expect(archivedMain.reports.map((item) => item.id)).toEqual([
          macWorkTaskId,
          macAuditTaskId,
        ]);
        expect(archivedSide.machines[1]).toEqual({
          id: mac.id,
          name: "Mac",
          state: "unknown",
          lastContactAt: null,
        });
        expect(peerCalls).toBe(callsBeforeArchivedRead);
        expect(yield* coordinator.ledgerInode()).toBe(inodeBeforeArchivedRead);

        // Restart resets in-memory contact state to unknown without fabricating timestamps from persisted reports.
        yield* mainSub.stop;
        coordinator.personalArchived = false;
        const restarted = yield* coordinator.recreateEngine();
        const inodeAfterRestart = yield* coordinator.ledgerInode();
        const afterRestart = decodeOverview(
          yield* restarted.overview({ threadId: personal.threadId }),
        );
        expect(yield* coordinator.ledgerInode()).toBe(inodeAfterRestart);
        expect(afterRestart.machines).toEqual([
          { id: coordinatorNetwork.id, name: "Spark", state: "local", lastContactAt: null },
          { id: mac.id, name: "Mac", state: "unknown", lastContactAt: null },
          { id: mini.id, name: "Mini", state: "unknown", lastContactAt: null },
        ]);
        expect(afterRestart.reports.map((item) => item.id)).toEqual([
          macWorkTaskId,
          macAuditTaskId,
        ]);
        miniMode = "completed";
      }),
    ),
);

it.effect(
  "paginates v1 and timestamped reports stably beyond 8 items and rejects cross-chat or retired cursors",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const network = buildNetwork({
          role: "coordinator",
          name: "Spark",
          members: [{ name: "Mac", secretHex: "66".repeat(32) }],
        });
        const mac = network.members[0]!;
        const harness = yield* makeHarness({ network });
        const personal = harness.personalBinding!;
        const spoofedSupervisor = ThreadId.make("pavra-supervisor-current");
        const sideA = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}66666666-6666-4666-8666-666666666666`,
        );
        const sideB = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}77777777-7777-4777-8777-777777777777`,
        );
        const oldMain = ThreadId.make("pavra-assistant-replaced-main");
        harness.registerSideChat(sideA, ProjectId.make(`pavra-home-side-${personal.id}-66666666`));
        harness.registerSideChat(sideB, ProjectId.make(`pavra-home-side-${personal.id}-77777777`));

        const unlinkedMachineId = taskKey("removed-member");
        // 30 legacy v1 rows with no updatedAt/history + 2 tied-timestamp rows + 18 distinct-timestamp rows = 50 reports for sideA.
        const v1Rows: Outbox[] = Array.from({ length: 30 }, (_, index) => ({
          id: taskKey("sideA-v1", String(index)),
          text: `Legacy v1 task ${index}\nPrivate body ${index}`,
          machineId: index === 0 ? unlinkedMachineId : mac.id,
          status: "completed",
          assistant: sideA,
          attempted: true,
          returned: true,
          result: `Legacy summary ${index}\nFull private output ${index}`,
        }));
        const tiedFirst: Outbox = {
          id: taskKey("sideA-tied-1"),
          text: "Tied task 1",
          machineId: mac.id,
          status: "completed",
          assistant: sideA,
          attempted: true,
          returned: true,
          result: "Tied summary 1",
          updatedAt: "2026-12-15T00:00:10.000Z",
        };
        const tiedSecond: Outbox = {
          id: taskKey("sideA-tied-2"),
          text: "Tied task 2",
          machineId: mac.id,
          status: "failed",
          assistant: sideA,
          attempted: true,
          returned: true,
          result: "Tied summary 2",
          updatedAt: "2026-12-15T00:00:10.000Z",
        };
        const timedRows: Outbox[] = Array.from({ length: 18 }, (_, index) => ({
          id: taskKey("sideA-timed", String(index)),
          text: `Timed task ${index}`,
          machineId: mac.id,
          status: "completed",
          assistant: sideA,
          attempted: true,
          returned: true,
          result: `Timed summary ${index}`,
          updatedAt: `2026-12-15T00:01:${String(index).padStart(2, "0")}.000Z`,
          history: [
            { status: "completed", at: `2026-12-15T00:01:${String(index).padStart(2, "0")}.000Z` },
          ],
        }));
        const activeSideA: Outbox = {
          id: taskKey("sideA-active"),
          text: "Still working",
          machineId: mac.id,
          status: "working",
          assistant: sideA,
          attempted: true,
          returned: false,
          updatedAt: "2026-12-15T00:05:00.000Z",
        };
        const cancelledNoResult: Outbox = {
          id: taskKey("sideA-cancelled"),
          text: "Cancelled task",
          machineId: mac.id,
          status: "cancelled",
          assistant: sideA,
          attempted: false,
          returned: true,
          updatedAt: "2026-12-15T00:04:00.000Z",
        };
        const sideBReport: Outbox = {
          id: taskKey("sideB-report"),
          text: "Side B secret",
          machineId: mac.id,
          status: "completed",
          assistant: sideB,
          attempted: true,
          returned: true,
          result: "Side B result",
          updatedAt: "2026-12-15T00:03:00.000Z",
        };
        const mainReport: Outbox = {
          id: taskKey("main-report"),
          text: "Main chat report",
          machineId: mac.id,
          status: "completed",
          assistant: personal.threadId,
          attempted: true,
          returned: true,
          result: "Main result",
          updatedAt: "2026-12-15T00:03:30.000Z",
        };
        const legacyMainReport: Outbox = {
          id: taskKey("old-main-report"),
          text: "Replaced main secret",
          machineId: mac.id,
          status: "completed",
          assistant: oldMain,
          attempted: true,
          returned: true,
          result: "Old main result",
          updatedAt: "2026-12-15T00:03:45.000Z",
        };

        yield* harness.writeRawLedger({
          version: 1,
          machineId: network.id,
          inbox: [],
          outbox: [
            ...v1Rows,
            tiedFirst,
            tiedSecond,
            ...timedRows,
            activeSideA,
            cancelledNoResult,
            sideBReport,
            mainReport,
            legacyMainReport,
          ],
        });
        const inodeBefore = yield* harness.ledgerInode();

        const expectedSideAOrder = [
          ...timedRows.slice().reverse(),
          tiedSecond,
          tiedFirst,
          ...v1Rows.slice().reverse(),
        ].map((row) => row.id);
        expect(expectedSideAOrder).toHaveLength(50);

        // Existing subscribe behavior stays capped at active + 8 newest terminal rows.
        const subSnap = yield* harness.engine
          .subscribe(sideA)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        expect(subSnap).toHaveLength(9);

        // Page 1 of overview does not rewrite the v1 ledger or invent timestamps/contact times.
        const page1 = decodeOverview(yield* harness.engine.overview({ threadId: sideA }));
        expect(yield* harness.ledgerInode()).toBe(inodeBefore);
        expect(page1.machines).toEqual([
          { id: network.id, name: "Spark", state: "local", lastContactAt: null },
          { id: mac.id, name: "Mac", state: "unknown", lastContactAt: null },
        ]);
        expect(page1.reports).toHaveLength(PAVRA_WORK_REPORTS_PAGE_SIZE);
        expect(page1.reports.map((item) => item.id)).toEqual(expectedSideAOrder.slice(0, 24));
        expect(page1.nextBeforeTaskId).toBe(expectedSideAOrder[23]);

        // Add a brand-new completed report to sideA between page 1 and page 2: page 2 stays anchored cleanly.
        harness.setPeerSender((_peer, body) =>
          Effect.sync(() => {
            const req = decodeJson(body) as { readonly id: string };
            if (req.id === activeSideA.id) {
              return encodeJson({ id: req.id, status: "working" });
            }
            return encodeJson({
              id: req.id,
              status: "completed",
              result: "Arrived while paginating",
            });
          }),
        );
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-15T00:10:00.000Z")),
        );
        yield* harness.engine.run(sideA, {
          action: "notify",
          machineId: mac.id,
          requestId: "mid-scroll",
          text: "Mid-scroll task",
        });
        yield* harness.engine.tick;

        const page2 = decodeOverview(
          yield* harness.engine.overview({
            threadId: sideA,
            beforeTaskId: page1.nextBeforeTaskId!,
          }),
        );
        expect(page2.reports).toHaveLength(PAVRA_WORK_REPORTS_PAGE_SIZE);
        expect(page2.reports.map((item) => item.id)).toEqual(expectedSideAOrder.slice(24, 48));
        expect(page2.nextBeforeTaskId).toBe(expectedSideAOrder[47]);

        const page3 = decodeOverview(
          yield* harness.engine.overview({
            threadId: sideA,
            beforeTaskId: page2.nextBeforeTaskId!,
          }),
        );
        expect(page3.reports).toHaveLength(2);
        expect(page3.reports.map((item) => item.id)).toEqual(expectedSideAOrder.slice(48));
        expect(page3.nextBeforeTaskId).toBeNull();
        // Oldest v1 row preserves null updatedAt, omits history, and shows null machineName for unlinked host.
        const oldest = page3.reports.at(-1)!;
        expect(oldest.id).toBe(v1Rows[0]!.id);
        expect(oldest.updatedAt).toBeNull();
        expect("history" in oldest).toBe(false);
        expect(oldest.machineName).toBeNull();
        expect(oldest.reportPreview).toBe("Legacy summary 0");
        expect(JSON.stringify(page3)).not.toContain("Full private output 0");

        // Owner and Main Chat Hub can fetch full details of an evicted page-3 v1 report on demand; other callers cannot.
        const oldestDetails = decodeDetails(yield* harness.engine.details(sideA, oldest.id));
        expect(oldestDetails.machineId).toBe(unlinkedMachineId);
        expect(oldestDetails.machineName).toBeNull();
        expect(oldestDetails.result).toBe("Legacy summary 0\nFull private output 0");
        expect(oldestDetails.workers).toEqual([]);
        const mainOldestDetails = decodeDetails(
          yield* harness.engine.details(personal.threadId, oldest.id),
        );
        expect(mainOldestDetails.originChatId).toBe(sideA);
        for (const foreignCaller of [sideB, spoofedSupervisor]) {
          expect(yield* Effect.isFailure(harness.engine.details(foreignCaller, oldest.id))).toBe(
            true,
          );
        }

        // Cross-chat, legacy-chat, non-report, unknown, and empty cursors are all rejected with invalid_request.
        for (const badQuery of [
          { threadId: personal.threadId, beforeTaskId: legacyMainReport.id },
          { threadId: sideA, beforeTaskId: sideBReport.id },
          { threadId: sideA, beforeTaskId: mainReport.id },
          { threadId: sideA, beforeTaskId: legacyMainReport.id },
          { threadId: sideA, beforeTaskId: activeSideA.id },
          { threadId: sideA, beforeTaskId: cancelledNoResult.id },
          { threadId: sideA, beforeTaskId: taskKey("nonexistent") },
          { threadId: sideA, beforeTaskId: "" },
        ]) {
          const outcome = yield* Effect.result(harness.engine.overview(badQuery));
          expect(Result.isFailure(outcome)).toBe(true);
          if (Result.isFailure(outcome)) {
            expect(isMcpFailure(outcome.failure)).toBe(true);
            expect(outcome.failure.code).toBe("invalid_request");
          }
        }

        // Replacing the main personal thread revokes the old main thread and rejects its cursor on the new main thread.
        const replacedMainThread = ThreadId.make("pavra-assistant-new-main");
        harness.personalBinding = {
          ...personal,
          threadId: replacedMainThread,
        };
        const oldMainDenied = yield* Effect.result(
          harness.engine.overview({ threadId: personal.threadId }),
        );
        expect(Result.isFailure(oldMainDenied)).toBe(true);
        if (Result.isFailure(oldMainDenied)) {
          expect(oldMainDenied.failure.code).toBe("capability_denied");
        }
        const newMainOverview = decodeOverview(
          yield* harness.engine.overview({ threadId: replacedMainThread }),
        );
        // Replaced main chat never inherits the old main thread's reports, while still acting as
        // hub for active side chats belonging to the same binding.
        expect(newMainOverview.reports.some((item) => item.id === mainReport.id)).toBe(false);
        expect(newMainOverview.reports.every((item) => item.originChatId !== undefined)).toBe(true);
        const oldCursorOnNewMain = yield* Effect.result(
          harness.engine.overview({ threadId: replacedMainThread, beforeTaskId: mainReport.id }),
        );
        expect(Result.isFailure(oldCursorOnNewMain)).toBe(true);
        if (Result.isFailure(oldCursorOnNewMain)) {
          expect(oldCursorOnNewMain.failure.code).toBe("invalid_request");
        }
      }),
    ),
);

const readAllDelivery = Effect.fn("PavraTaskEngineTest.readAllDelivery")(function* (
  engine: PavraTaskEngine.PavraTaskEngine["Service"],
  threadId: ThreadId,
  taskId: string,
  deliveryId: string,
) {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  let file!: PavraTaskDelivery;
  while (true) {
    const part = yield* engine.readDelivery(threadId, taskId, deliveryId, offset);
    file = part.file;
    expect(part.data.byteLength).toBeGreaterThan(0);
    expect(part.data.byteLength).toBeLessThanOrEqual(PAVRA_TASK_DELIVERY_CHUNK_BYTES);
    chunks.push(part.data);
    offset += part.data.byteLength;
    if (offset >= file.sizeBytes) break;
  }
  const combined = new Uint8Array(file.sizeBytes);
  let cursor = 0;
  for (const chunk of chunks) {
    combined.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  expect(sha256Hex(combined)).toBe(file.sha256);
  return { file, bytes: combined, chunkCount: chunks.length };
});

it.effect(
  "delivers selected output files and original worker attachments across coordinator and member hosts with multi-chunk streaming, minimal metadata, and restart persistence",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const docsProjId = ProjectId.make("proj-mac-docs");
        const appProjId = ProjectId.make("proj-mac");
        const macSecretHex = "44".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          members: [{ name: "Mac", secretHex: macSecretHex }],
        });
        const macMember = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecretHex,
          projects: [docsProjId, appProjId],
          coordinatorDigest: "a".repeat(64),
        });

        const workspaces = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-ws-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const docsWorkspace = NodePath.join(workspaces, "mac-docs");
        const appWorkspace = NodePath.join(workspaces, "mac-proj");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(docsWorkspace, { recursive: true });
          await NodeFSP.mkdir(appWorkspace, { recursive: true });
        });

        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [
            {
              id: docsProjId,
              title: "Mac Docs",
              workspaceRoot: docsWorkspace,
              deletedAt: null,
              archivedAt: null,
            },
            {
              id: appProjId,
              title: "Mac App",
              workspaceRoot: appWorkspace,
              deletedAt: null,
              archivedAt: null,
            },
          ],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        const personal = coordinator.personalBinding!;
        const spaceChat = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}88888888-8888-4888-8888-888888888888`,
        );
        coordinator.registerSideChat(
          spaceChat,
          ProjectId.make(`pavra-home-side-${personal.id}-88888888`),
        );

        // Cross-machine delivery from a space/side chat covering output files + original worker attachment + follow-up exclusion.
        const spaceDispatch = decodeJson(
          (yield* coordinator.engine.run(spaceChat, {
            action: "dispatch",
            machineId: macMember.id,
            requestId: "space-files-1",
            workerName: "docs-worker",
            projectId: docsProjId,
            text: "Generate report and screenshot on Mac",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };
        const spaceTaskId = spaceDispatch.taskId;
        const spaceWorkerKey = taskKey("direct-start", spaceTaskId);

        // Worker launch prompt explains .pavra-output/<taskId>/<basename> and does not auto-create it.
        const spaceLaunch = member.launchedWorkers.find(
          (item) => item.threadId === spaceDispatch.threadId,
        )!;
        expect(spaceLaunch.runtimeMode).toBe("approval-required");
        expect(spaceLaunch.initialMessageText).toContain(
          `${PAVRA_OUTPUT_DIR_NAME}/${spaceTaskId}/`,
        );
        expect(
          yield* Effect.promise(() =>
            NodeFSP.stat(NodePath.join(docsWorkspace, PAVRA_OUTPUT_DIR_NAME)).then(
              () => true,
              () => false,
            ),
          ),
        ).toBe(false);

        const docsOutDir = NodePath.join(docsWorkspace, PAVRA_OUTPUT_DIR_NAME, spaceTaskId);
        const pdfBytes = Buffer.from("%PDF-1.7\nMember report bytes\n");
        const attBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
        const attId = ChatAttachmentId.make(createAttachmentId(spaceDispatch.threadId)!);
        const origAttachment: ChatAttachment = {
          type: "image",
          id: attId,
          name: "chart.png",
          mimeType: "image/png",
          sizeBytes: attBytes.byteLength,
        };
        const followUpAttId = ChatAttachmentId.make(createAttachmentId(spaceDispatch.threadId)!);
        const followUpAttachment: ChatAttachment = {
          type: "image",
          id: followUpAttId,
          name: "followup-only.png",
          mimeType: "image/png",
          sizeBytes: 4,
        };
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(docsOutDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(docsOutDir, "report.pdf"), pdfBytes);
          await NodeFSP.writeFile(
            resolveAttachmentPath({
              attachmentsDir: member.attachmentsDir,
              attachment: origAttachment,
            })!,
            attBytes,
          );
          await NodeFSP.writeFile(
            resolveAttachmentPath({
              attachmentsDir: member.attachmentsDir,
              attachment: followUpAttachment,
            })!,
            Buffer.from([1, 2, 3, 4]),
          );
        });

        member.setRunStatus(
          spaceDispatch.threadId,
          spaceWorkerKey,
          "completed",
          "Docs report ready",
          [origAttachment],
        );
        // Follow-up chat attachment in the same worker thread MUST be ignored.
        member.addFollowUpRun(spaceDispatch.threadId, "Follow-up reply", [followUpAttachment]);

        yield* member.engine.tick; // settles direct worker & prepares deliveries deterministically
        yield* coordinator.engine.tick; // sync completed + deliveries to Outbox
        yield* coordinator.engine.tick; // notify personal spaceChat

        const spaceDetails = decodeDetails(
          yield* coordinator.engine.details(spaceChat, spaceTaskId),
        );
        expect(spaceDetails.machineId).toBe(macMember.id);
        expect(spaceDetails.deliveries?.map((d) => d.name)).toEqual(["chart.png", "report.pdf"]);
        expect(spaceDetails.deliveries?.map((d) => d.mimeType)).toEqual([
          "image/png",
          "application/pdf",
        ]);
        expect(JSON.stringify(spaceDetails)).not.toContain("followup-only.png");
        const spacePdfDelivery = spaceDetails.deliveries!.find((d) => d.name === "report.pdf")!;
        const spacePngDelivery = spaceDetails.deliveries!.find((d) => d.name === "chart.png")!;
        const readSpacePdf = yield* readAllDelivery(
          coordinator.engine,
          spaceChat,
          spaceTaskId,
          spacePdfDelivery.id,
        );
        expect(Buffer.from(readSpacePdf.bytes)).toEqual(pdfBytes);
        const readSpacePng = yield* readAllDelivery(
          coordinator.engine,
          spaceChat,
          spaceTaskId,
          spacePngDelivery.id,
        );
        expect(Buffer.from(readSpacePng.bytes)).toEqual(attBytes);

        // Direct verified delivery request to member.engine.receive works, while coordinator.engine.receive denies it.
        const directDeliveryReq = encodeJson({
          id: spaceTaskId,
          action: "delivery",
          deliveryId: spacePdfDelivery.id,
          offset: 0,
        });
        const directReply = decodeJson(yield* member.engine.receive(directDeliveryReq)) as {
          readonly id: string;
          readonly offset: number;
          readonly dataBase64: string;
        };
        expect(directReply.id).toBe(spaceTaskId);
        expect(directReply.offset).toBe(0);
        expect(Buffer.from(directReply.dataBase64, "base64")).toEqual(pdfBytes);
        const coordReceiveDenied = yield* Effect.result(
          coordinator.engine.receive(directDeliveryReq),
        );
        expect(Result.isFailure(coordReceiveDenied)).toBe(true);
        if (Result.isFailure(coordReceiveDenied)) {
          expect(coordReceiveDenied.failure.code).toBe("capability_denied");
        }

        // Remote multi-chunk roundtrip (5 file types: png, html, pdf, zip, >1MiB apk).
        const mainSub = yield* startSubscriber(coordinator.engine, personal.threadId);
        const remoteDispatch = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: macMember.id,
            requestId: "remote-build-1",
            workerName: "apk-builder",
            projectId: appProjId,
            text: "Build Android APK and test report on Mac",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };
        const remoteTaskId = remoteDispatch.taskId;
        const remoteWorkerKey = taskKey("direct-start", remoteTaskId);

        const macOutDir = NodePath.join(appWorkspace, PAVRA_OUTPUT_DIR_NAME, remoteTaskId);
        const apkBytes = Uint8Array.from(
          { length: PAVRA_TASK_DELIVERY_CHUNK_BYTES * 2 + 17_321 },
          (_, i) => (i * 73 + 19) & 0xff,
        );
        const remoteFiles: ReadonlyArray<readonly [string, Uint8Array, string]> = [
          ["logs.zip", Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]), "application/zip"],
          ["notes.pdf", new TextEncoder().encode("%PDF-1.7\nRelease notes"), "application/pdf"],
          ["pavra-arm64.apk", apkBytes, "application/vnd.android.package-archive"],
          ["preview.png", Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]), "image/png"],
          [
            "test-report.html",
            new TextEncoder().encode("<html><body>all passed</body></html>"),
            "text/html",
          ],
        ];
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(macOutDir, { recursive: true });
          for (const [name, data] of remoteFiles) {
            await NodeFSP.writeFile(NodePath.join(macOutDir, name), data);
          }
        });
        member.setRunStatus(
          remoteDispatch.threadId,
          remoteWorkerKey,
          "completed",
          "Mac build succeeded",
        );
        yield* member.engine.tick;
        yield* coordinator.engine.tick; // sync completed + deliveries from Mac
        yield* coordinator.engine.tick; // deliver personal completion update

        // Verify subscribe, overview, details, model status, personal notice, and ledger minimize metadata.
        const subSnap = yield* coordinator.engine
          .subscribe(personal.threadId)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        const remoteSummary = subSnap.find((item) => item.id === remoteTaskId)!;
        expect(remoteSummary.deliveryCount).toBe(5);
        expect(JSON.stringify(remoteSummary)).not.toContain("pavra-arm64.apk");
        expect(JSON.stringify(remoteSummary)).not.toContain(appWorkspace);
        expect(JSON.stringify(remoteSummary)).not.toContain(appProjId);

        const overview = decodeOverview(
          yield* coordinator.engine.overview({ threadId: personal.threadId }),
        );
        expect(overview.reports[0]!.deliveryCount).toBe(5);
        expect(JSON.stringify(overview)).not.toContain("pavra-arm64.apk");

        const statusView = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "status",
            taskId: remoteTaskId,
          })).message,
        ) as { readonly deliveredFiles?: readonly string[] };
        expect(statusView.deliveredFiles).toEqual(remoteFiles.map(([name]) => name));
        expect(JSON.stringify(statusView)).not.toContain(appWorkspace);

        const personalNotice = coordinator.sentMessages.find(
          (m) => m.messageId === MessageId.make("pavra-message-result-" + remoteTaskId),
        )!;
        expect(personalNotice.text).toContain('"deliveredFiles"');
        expect(personalNotice.text).toContain("pavra-arm64.apk");
        expect(personalNotice.text).not.toContain(appWorkspace);
        expect(personalNotice.text).not.toContain(encodeBase64(apkBytes.subarray(0, 64)));

        const rawLedger = (yield* coordinator.readRawLedger()) as {
          readonly inbox: unknown;
          readonly outbox: unknown;
        };
        expect(rawLedger.inbox).toEqual([]);
        expect(JSON.stringify(rawLedger)).not.toContain(docsWorkspace);
        expect(JSON.stringify(rawLedger)).not.toContain(appWorkspace);
        const rawOutbox = JSON.stringify(rawLedger.outbox);
        expect(rawOutbox).not.toContain("deliverySources");

        const remoteDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, remoteTaskId),
        );
        expect(remoteDetails.machineId).toBe(macMember.id);
        expect(remoteDetails.deliveries).toHaveLength(5);
        for (const [index, [name, expectedBytes, expectedMime]] of remoteFiles.entries()) {
          const entry = remoteDetails.deliveries![index]!;
          expect(entry.name).toBe(name);
          expect(entry.mimeType).toBe(expectedMime);
          expect(entry.sizeBytes).toBe(expectedBytes.byteLength);
          expect(entry.sha256).toBe(sha256Hex(expectedBytes));
          const read = yield* readAllDelivery(
            coordinator.engine,
            personal.threadId,
            remoteTaskId,
            entry.id,
          );
          expect(read.bytes).toEqual(expectedBytes);
          if (name === "pavra-arm64.apk") {
            expect(read.chunkCount).toBe(3);
          }
        }

        // Unaligned offset mid-block still verifies block hash and returns exact tail of block.
        const apkDelivery = remoteDetails.deliveries!.find((d) => d.name === "pavra-arm64.apk")!;
        const unalignedOffset = 12345;
        const unalignedChunk = yield* coordinator.engine.readDelivery(
          personal.threadId,
          remoteTaskId,
          apkDelivery.id,
          unalignedOffset,
        );
        expect(unalignedChunk.data).toEqual(
          apkBytes.subarray(unalignedOffset, PAVRA_TASK_DELIVERY_CHUNK_BYTES),
        );

        // Restart both coordinator and member: readDelivery continues working from the v1 ledger.
        yield* mainSub.stop;
        const restartedMember = yield* member.recreateEngine();
        coordinator.setPeerSender((_peer, body) => restartedMember.receive(body));
        const restartedCoordinator = yield* coordinator.recreateEngine();

        const afterRestartRemote = yield* readAllDelivery(
          restartedCoordinator,
          personal.threadId,
          remoteTaskId,
          apkDelivery.id,
        );
        expect(afterRestartRemote.bytes).toEqual(apkBytes);

        const afterRestartSpace = yield* readAllDelivery(
          restartedCoordinator,
          spaceChat,
          spaceTaskId,
          spacePdfDelivery.id,
        );
        expect(Buffer.from(afterRestartSpace.bytes)).toEqual(pdfBytes);
      }),
    ),
);

it.effect(
  "enforces strict authorization, revocation, tampering, and file-change rejection on readDelivery and report",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const projId = ProjectId.make("proj-auth");
        const macSecretHex = "55".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [projId],
          members: [{ name: "Mac", secretHex: macSecretHex }],
        });
        const macMember = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecretHex,
          projects: [projId],
          coordinatorDigest: "b".repeat(64),
        });
        const wsRoot = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-auth-ws-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [
            {
              id: projId,
              title: "Auth Proj",
              workspaceRoot: wsRoot,
              deletedAt: null,
              archivedAt: null,
            },
          ],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            {
              id: projId,
              title: "Auth Proj",
              workspaceRoot: wsRoot,
              deletedAt: null,
              archivedAt: null,
            },
          ],
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        const unbound = yield* makeHarness({ network: null });
        const personal = coordinator.personalBinding!;
        const sideChat = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}99999999-9999-4999-8999-999999999999`,
        );
        coordinator.registerSideChat(
          sideChat,
          ProjectId.make(`pavra-home-side-${personal.id}-99999999`),
        );

        // Dispatch a 2-tier worker to Mac and complete with report.txt.
        const dispatched = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: macMember.id,
            requestId: "auth-1",
            workerName: "auth-worker",
            projectId: projId,
            text: "Produce report.txt",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };
        const taskId = dispatched.taskId;
        const workerKey = taskKey("direct-start", taskId);
        const outDir = NodePath.join(wsRoot, PAVRA_OUTPUT_DIR_NAME, taskId);
        const filePath = NodePath.join(outDir, "report.txt");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(outDir, { recursive: true });
          await NodeFSP.writeFile(filePath, "ORIGINAL-CONTENT");
        });
        member.setRunStatus(dispatched.threadId, workerKey, "completed", "Completed");
        yield* member.engine.tick;
        yield* coordinator.engine.tick;

        const details = decodeDetails(yield* coordinator.engine.details(personal.threadId, taskId));
        const delivery = details.deliveries![0]!;

        // Unauthorized callers & invalid offsets MUST be denied/rejected.
        for (const call of [
          unbound.engine.readDelivery(personal.threadId, taskId, delivery.id, 0),
          member.engine.readDelivery(
            ThreadId.make("pavra-supervisor-current"),
            taskId,
            delivery.id,
            0,
          ),
          coordinator.engine.readDelivery(
            ThreadId.make("pavra-supervisor-current"),
            taskId,
            delivery.id,
            0,
          ),
          coordinator.engine.readDelivery(sideChat, taskId, delivery.id, 0),
          coordinator.engine.readDelivery(personal.threadId, taskId, taskKey("wrong"), 0),
          coordinator.engine.readDelivery(personal.threadId, taskId, delivery.id, -1),
          coordinator.engine.readDelivery(
            personal.threadId,
            taskId,
            delivery.id,
            delivery.sizeBytes,
          ),
          coordinator.engine.readDelivery(personal.threadId, taskId, delivery.id, 1.5),
        ]) {
          expect(yield* Effect.isFailure(call)).toBe(true);
        }
        expect(
          yield* Effect.isFailure(
            coordinator.engine.receive(
              encodeJson({ id: taskId, action: "delivery", deliveryId: delivery.id, offset: 0 }),
            ),
          ),
        ).toBe(true);

        // Tampered remote peer responses (bad base64, wrong hash, mismatched metadata) MUST fail.
        coordinator.setPeerSender(() =>
          Effect.succeed(
            encodeJson({
              id: taskId,
              file: delivery,
              offset: 0,
              dataBase64: encodeBase64(Buffer.from("TAMPERED-CONTENT")),
            }),
          ),
        );
        expect(
          yield* Effect.isFailure(
            coordinator.engine.readDelivery(personal.threadId, taskId, delivery.id, 0),
          ),
        ).toBe(true);

        coordinator.setPeerSender(() =>
          Effect.succeed(
            encodeJson({
              id: taskId,
              file: { ...delivery, name: "other.txt" },
              offset: 0,
              dataBase64: encodeBase64(Buffer.from("ORIGINAL-CONTENT")),
            }),
          ),
        );
        expect(
          yield* Effect.isFailure(
            coordinator.engine.readDelivery(personal.threadId, taskId, delivery.id, 0),
          ),
        ).toBe(true);

        // Restore real peer forwarding and verify baseline read works.
        coordinator.setPeerSender((_peer, body) => member.engine.receive(body));
        const ok = yield* coordinator.engine.readDelivery(
          personal.threadId,
          taskId,
          delivery.id,
          0,
        );
        expect(Buffer.from(ok.data).toString("utf8")).toBe("ORIGINAL-CONTENT");

        // Archiving the project revokes readDelivery; unarchiving restores it.
        member.projects.get(projId)!.archivedAt = "2026-12-15T00:00:00.000Z";
        expect(
          yield* Effect.isFailure(
            coordinator.engine.readDelivery(personal.threadId, taskId, delivery.id, 0),
          ),
        ).toBe(true);
        member.projects.get(projId)!.archivedAt = null;

        // Deleting worker thread revokes readDelivery; restoring re-allows it.
        const workerThread = member.threads.get(dispatched.threadId)!;
        workerThread.deletedAt = DateTime.makeUnsafe("2026-12-15T00:00:00.000Z");
        expect(
          yield* Effect.isFailure(
            coordinator.engine.readDelivery(personal.threadId, taskId, delivery.id, 0),
          ),
        ).toBe(true);
        workerThread.deletedAt = null;

        // Replacing or modifying the file on disk rejects readDelivery.
        yield* Effect.promise(() => NodeFSP.writeFile(filePath, "MODIFIED-CONTENT"));
        expect(
          yield* Effect.isFailure(
            coordinator.engine.readDelivery(personal.threadId, taskId, delivery.id, 0),
          ),
        ).toBe(true);
      }),
    ),
);

it.effect(
  "stays compatible with older peers and never blocks the engine lock during report hashing or delivery transfer",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const projId = ProjectId.make("proj-nonblock");
        const macSecretHex = "66".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          members: [{ name: "Mac", secretHex: macSecretHex }],
        });
        const macMember = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecretHex,
          projects: [projId],
          coordinatorDigest: "d".repeat(64),
        });
        const wsRoot = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-nb-ws-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );

        let gateProjectRead = false;
        const hashEntered = yield* Deferred.make<void>();
        const releaseHash = yield* Deferred.make<void>();
        const transferEntered = yield* Deferred.make<void>();
        const releaseTransfer = yield* Deferred.make<void>();

        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
        });
        const personal = coordinator.personalBinding!;

        // 1. Old member compatibility: returns v1 reply without deliveries and rejects action:"delivery".
        coordinator.setPeerSender((_peer, body) =>
          Effect.sync(() => {
            const req = decodeJson(body) as { readonly id: string; readonly action: string };
            if (req.action === "delivery") {
              throw new Error("Unsupported action on old peer");
            }
            return encodeJson({ id: req.id, status: "completed", result: "Legacy peer ok" });
          }),
        );
        const legacyTask = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: macMember.id,
            requestId: "legacy-peer-1",
            text: "Run on old Mac",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        const legacyDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, legacyTask.taskId),
        );
        expect(legacyDetails.machineId).toBe(macMember.id);
        expect(legacyDetails.status).toBe("completed");
        expect(legacyDetails.result).toBe("Legacy peer ok");
        expect("deliveries" in legacyDetails).toBe(false);

        // 2. Non-blocking global lock on member during direct worker delivery file hashing.
        const memberNoSup = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [
            {
              id: projId,
              title: "NonBlock",
              workspaceRoot: wsRoot,
              deletedAt: null,
              archivedAt: null,
            },
          ],
          onGetProject: () =>
            Effect.suspend(() => {
              if (!gateProjectRead) return Effect.void;
              gateProjectRead = false;
              return Deferred.succeed(hashEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseHash)),
              );
            }),
        });
        coordinator.setPeerSender((_peer, body) => memberNoSup.engine.receive(body));
        const memberTask = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: macMember.id,
            requestId: "nb-hash-1",
            workerName: "nb-worker",
            projectId: projId,
            text: "Member heavy delivery",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };
        const workerKey = taskKey("direct-start", memberTask.taskId);
        const outDir = NodePath.join(wsRoot, PAVRA_OUTPUT_DIR_NAME, memberTask.taskId);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(outDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(outDir, "bundle.zip"), Buffer.from("ZIPDATA"));
        });
        memberNoSup.setRunStatus(memberTask.threadId, workerKey, "completed", "Done with zip");

        gateProjectRead = true;
        const settleFiber = yield* memberNoSup.engine.tick.pipe(Effect.forkScoped);

        // Wait until direct worker settling has entered its unlocked file-preparation phase.
        yield* Deferred.await(hashEntered);
        // Concurrent member engine operations that acquire `locked` MUST complete immediately while hashing!
        const concurrentStatus = yield* memberNoSup.engine.receive(
          encodeJson({ action: "directStatus", id: memberTask.taskId }),
        );
        expect(concurrentStatus).toContain(memberTask.taskId);

        gateProjectRead = false;
        yield* Deferred.succeed(releaseHash, undefined);
        yield* Fiber.join(settleFiber);

        // 3. Non-blocking global lock during remote `readDelivery` peer transfer.
        const remotePayload = Buffer.from("REMOTE-BYTES");
        const remoteDelivery: PavraTaskDelivery = {
          id: taskKey("nb-del"),
          name: "remote.txt",
          mimeType: "text/plain",
          sizeBytes: remotePayload.byteLength,
          sha256: sha256Hex(remotePayload),
        };
        coordinator.setPeerSender((_peer, body) =>
          Effect.gen(function* () {
            const req = decodeJson(body) as {
              readonly id: string;
              readonly action: string;
              readonly offset?: number;
            };
            if (req.action === "delivery") {
              yield* Deferred.succeed(transferEntered, undefined);
              yield* Deferred.await(releaseTransfer);
              return encodeJson({
                id: req.id,
                file: remoteDelivery,
                offset: req.offset ?? 0,
                dataBase64: encodeBase64(remotePayload),
              });
            }
            return encodeJson({
              id: req.id,
              status: "completed",
              result: "Remote ready",
              deliveries: [remoteDelivery],
            });
          }),
        );
        const remoteTask = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: macMember.id,
            requestId: "nb-xfer-1",
            text: "Remote transfer task",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;

        const transferFiber = yield* coordinator.engine
          .readDelivery(personal.threadId, remoteTask.taskId, remoteDelivery.id, 0)
          .pipe(Effect.forkScoped);

        yield* Deferred.await(transferEntered);
        // Concurrent locked operations MUST complete while peer delivery transfer is in flight!
        const concurrentOverview = yield* coordinator.engine.overview({
          threadId: personal.threadId,
        });
        expect(concurrentOverview.threadId).toBe(personal.threadId);
        const concurrentStatus2 = yield* coordinator.engine.run(personal.threadId, {
          action: "status",
          taskId: remoteTask.taskId,
        });
        expect(concurrentStatus2.message).toContain("remote.txt");

        yield* Deferred.succeed(releaseTransfer, undefined);
        const transferred = yield* Fiber.join(transferFiber);
        expect(Buffer.from(transferred.data)).toEqual(remotePayload);
      }),
    ),
);

it.effect(
  "dispatches one authorized slot through the real scheduler and task ledger after downtime",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
        const secretHex = "77".repeat(32);
        const network = buildNetwork({
          role: "coordinator",
          name: "Host",
          members: [{ name: "Builder", secretHex }],
        });
        const target = network.members[0]!;
        const member = yield* makeHarness({
          network: buildNetwork({
            role: "member",
            name: target.name,
            secretHex,
            coordinatorDigest: sha256Hex(new TextEncoder().encode(target.token)),
          }),
        });
        const host = yield* makeHarness({
          network,
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        const threadId = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
        );
        host.registerSideChat(threadId, ProjectId.make("pavra-home-side-scheduled"));
        const start = (engine: typeof host.engine) =>
          PavraRoutines.make.pipe(
            Effect.provideService(ServerConfig, host.serverConfig),
            Effect.provideService(PavraAssistant, host.assistantService),
            Effect.provideService(PavraTaskEngine.PavraTaskEngine, engine),
          );
        const initial = yield* start(host.engine);
        const proposal = yield* initial.propose(threadId, {
          machineId: target.id,
          text: "Run the approved checks",
          schedule: { repeat: "daily", startAt: "2026-12-01T13:00:00.000Z", timeZone: "UTC" },
          requestId: "proposal-1",
        });
        expect((yield* host.engine.overview({ threadId })).reports).toEqual([]);
        expect(member.sentMessages).toHaveLength(0);
        const confirmed = yield* initial.update({
          threadId,
          revision: 1,
          change: { action: "decide", decision: "accept", id: proposal.id },
        });
        expect(confirmed.items[0]?.runs).toEqual([]);
        yield* TestClock.setTime(Date.parse("2026-12-04T12:00:00.000Z"));
        const restarted = yield* host.recreateEngine();
        yield* Effect.gen(function* () {
          const live = yield* start(restarted);
          const snapshot = Option.getOrThrow(
            yield* live.subscribe(threadId).pipe(
              Stream.filter((value) => value.items[0]?.runs.length === 1),
              Stream.runHead,
            ),
          );
          const item = snapshot.items[0]!;
          expect(item.nextAt).toBe("2026-12-04T13:00:00.000Z");
          expect(item.runs[0]?.outcome).toBe("submitted");
          const id = item.runs[0]!.taskId!;
          yield* restarted.tick;
          yield* member.engine.tick;
          expect(member.sentMessages.map((m) => m.threadId)).toEqual([
            member.supervisorBinding!.threadId,
          ]);
          expect((yield* restarted.details(threadId, id)).text).toBe(proposal.text);
          // Main chat hub can inspect active side-chat routine details (with originChatId),
          // while sibling side chats remain strictly isolated and cannot inspect or cancel it.
          const mainRoutineDetails = yield* restarted.details(host.personalBinding!.threadId, id);
          expect(mainRoutineDetails.originChatId).toBe(threadId);
          const siblingSide = ThreadId.make(
            `${PAVRA_SIDE_CHAT_PREFIX}bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
          );
          host.registerSideChat(siblingSide, ProjectId.make("pavra-home-side-sibling"));
          expect(yield* Effect.isFailure(restarted.details(siblingSide, id))).toBe(true);
          expect(
            yield* Effect.isFailure(restarted.run(siblingSide, { action: "cancel", taskId: id })),
          ).toBe(true);

          // A new slot cannot dispatch while the original task is still active.
          yield* TestClock.setTime(Date.parse("2026-12-04T13:00:01.000Z"));
          yield* TestClock.adjust("10 seconds");
          const after = Option.getOrThrow(yield* live.subscribe(threadId).pipe(Stream.runHead));
          expect(after.items[0]?.runs.map((run) => run.outcome)).toEqual(["skipped", "submitted"]);
          expect(yield* host.readRawLedger()).toMatchObject({
            outbox: [{ id, assistant: threadId, machineId: target.id, routine: true }],
          });
          expect(host.sentMessages).toEqual([]);
        }).pipe(Effect.provide(Scheduler.layer));
      }),
    ),
);

it.effect(
  "keeps the first member's real pending task when a recovered main-chat schedule switches members",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const network = buildNetwork({
          role: "coordinator",
          name: "Host",
          members: [
            { name: "First", secretHex: "51".repeat(32) },
            { name: "Second", secretHex: "52".repeat(32) },
          ],
        });
        const host = yield* makeHarness({ network });
        const binding = host.personalBinding!;
        const { threadId } = binding;
        const start = (engine: typeof host.engine) =>
          PavraRoutines.make.pipe(
            Effect.provideService(ServerConfig, host.serverConfig),
            Effect.provideService(PavraAssistant, host.assistantService),
            Effect.provideService(PavraTaskEngine.PavraTaskEngine, engine),
          );
        const store = routinesStore(host.serverConfig.stateDir);
        yield* TestClock.setTime(Date.parse("2026-12-10T12:00:00.000Z"));
        const initial = yield* start(host.engine);
        const schedule = {
          startAt: "2026-12-10T13:00:00.000Z",
          repeat: "daily" as const,
          timeZone: "UTC",
        };
        const change = {
          action: "save" as const,
          id: "00000000-0000-4000-8000-000000000087",
          machineId: network.members[0]!.id,
          text: "Original check",
          schedule,
          confirmed: true as const,
        };
        const confirmed = yield* initial.update({ threadId, revision: 0, change });
        const requestId = routineDispatchRequestId(
          binding.id,
          threadId,
          change.id,
          schedule.startAt,
        );
        const request = { machineId: change.machineId, text: change.text, requestId };
        yield* TestClock.setTime(Date.parse(schedule.startAt));
        // Recover from the two exact durable files left after dispatch, before
        // the second schedule write. No member connection is needed to enqueue.
        yield* Effect.promise(async () =>
          store.write(
            binding,
            markPendingDispatch(await store.read(binding), threadId, change.id, {
              ...request,
              startedAt: schedule.startAt,
              slotAt: schedule.startAt,
            }),
          ),
        );
        yield* host.engine.run(threadId, { ...request, action: "notify", routine: true });
        const restarted = yield* host.recreateEngine();
        const prior = yield* restarted.findRoutineTask(threadId, requestId);
        expect(prior?.id).toBe(taskKey(network.id, binding.id, requestId));
        const changed = yield* (yield* start(restarted)).update({
          threadId,
          revision: confirmed.revision,
          change: {
            ...change,
            machineId: network.members[1]!.id,
            text: "New check",
            schedule: { ...schedule, startAt: "2026-12-11T14:00:00.000Z" },
          },
        });
        expect(changed.items[0]?.runs[0]?.taskId).toBe(prior!.id);
        yield* TestClock.setTime(Date.parse(changed.items[0]!.nextAt));
        yield* Effect.gen(function* () {
          const live = yield* start(yield* host.recreateEngine());
          const after = Option.getOrThrow(
            yield* live.subscribe(threadId).pipe(
              Stream.filter((snapshot) => snapshot.items[0]!.runs.length >= 2),
              Stream.runHead,
            ),
          );
          expect(after.items[0]!.runs.map((run) => run.outcome)).toEqual(["skipped", "submitted"]);
        }).pipe(Effect.provide(Scheduler.layer));
        expect(yield* host.readRawLedger()).toMatchObject({
          outbox: [{ id: prior!.id, machineId: change.machineId, text: change.text }],
        });
        expect(host.sentMessages).toEqual([]);
      }),
    ),
);

it.effect(
  "handles internal routine tasks without triggering extra personal agent turns while preserving ownership, idempotency, restart persistence, and manual dispatch",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const projId = ProjectId.make("proj-routine");
        const macSecretHex = "77".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [projId],
          members: [{ name: "Mac", secretHex: macSecretHex }],
        });
        const macMember = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecretHex,
          projects: [projId],
          coordinatorDigest: sha256Hex(new TextEncoder().encode(macMember.token)),
        });
        const wsRoot = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-rt-ws-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [
            {
              id: projId,
              title: "Nightly",
              workspaceRoot: wsRoot,
              deletedAt: null,
              archivedAt: null,
            },
          ],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            {
              id: projId,
              title: "Nightly",
              workspaceRoot: wsRoot,
              deletedAt: null,
              archivedAt: null,
            },
          ],
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        const personal = coordinator.personalBinding!;
        const sideChat = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
        );
        const sideEntry = coordinator.registerSideChat(
          sideChat,
          ProjectId.make(`pavra-home-side-${personal.id}-aaaaaaaa`),
        );

        // Reject routine on non-notify actions, invalid routine value, coordinator self target, archived chat, and supervisor caller.
        expect(
          yield* Effect.isFailure(
            coordinator.engine.run(personal.threadId, {
              action: "status",
              routine: true,
            }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            coordinator.engine.run(personal.threadId, {
              action: "notify",
              machineId: macMember.id,
              requestId: "bad-routine-val",
              text: "Invalid flag",
              routine: false as unknown as true,
            }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            coordinator.engine.run(personal.threadId, {
              action: "notify",
              machineId: "0".repeat(64),
              requestId: "unknown-routine",
              text: "Never run on unknown machine",
              routine: true,
            }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            member.engine.run(ThreadId.make("pavra-supervisor-current"), {
              action: "notify",
              machineId: macMember.id,
              requestId: "sup-routine",
              text: "Not allowed",
              routine: true,
            }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            coordinator.engine.run(ThreadId.make("pavra-supervisor-current"), {
              action: "notify",
              machineId: macMember.id,
              requestId: "spoof-sup-routine",
              text: "Not allowed",
              routine: true,
            }),
          ),
        ).toBe(true);
        sideEntry.archived = true;
        expect(
          yield* Effect.isFailure(
            coordinator.engine.run(sideChat, {
              action: "notify",
              machineId: macMember.id,
              requestId: "archived-routine",
              text: "Archived chat",
              routine: true,
            }),
          ),
        ).toBe(true);
        sideEntry.archived = false;

        // 1. Routine dispatch in sideChat: idempotent with routine:true, rejects switching to non-routine.
        const routineNotifyInput = {
          action: "notify" as const,
          machineId: macMember.id,
          projectId: projId,
          requestId: "nightly-1",
          text: "Run nightly build check",
          routine: true as const,
          routineMeta: {
            routineId: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
            routineName: "Run nightly build check",
            reportMode: "silent" as const,
          },
        };
        const created = decodeJson(
          (yield* coordinator.engine.run(sideChat, routineNotifyInput)).message,
        ) as { readonly taskId: string };
        const routineTaskId = created.taskId;
        const retried = decodeJson(
          (yield* coordinator.engine.run(sideChat, routineNotifyInput)).message,
        ) as { readonly taskId: string };
        expect(retried.taskId).toBe(routineTaskId);
        const beforeLookup = yield* coordinator.ledgerInode();
        expect(yield* coordinator.engine.findRoutineTask(sideChat, "nightly-1")).toEqual({
          id: routineTaskId,
          status: "pending",
        });
        expect(
          yield* coordinator.engine.findRoutineTask(personal.threadId, "nightly-1"),
        ).toBeNull();
        expect(yield* coordinator.engine.findRoutineTask(sideChat, "never-dispatched")).toBeNull();
        expect(
          yield* Effect.isFailure(
            member.engine.findRoutineTask(ThreadId.make("pavra-supervisor-current"), "nightly-1"),
          ),
        ).toBe(true);
        expect(yield* coordinator.ledgerInode()).toBe(beforeLookup);
        expect(member.sentMessages).toEqual([]);

        // Duplicate requestId MUST NOT flip routine true -> undefined!
        const flipToManual = yield* Effect.result(
          coordinator.engine.run(sideChat, {
            action: "notify",
            machineId: macMember.id,
            projectId: projId,
            requestId: "nightly-1",
            text: "Run nightly build check",
          }),
        );
        expect(Result.isFailure(flipToManual)).toBe(true);
        if (Result.isFailure(flipToManual)) {
          expect(flipToManual.failure.code).toBe("invalid_request");
        }

        // Conversely, manual dispatch MUST NOT flip routine undefined -> true!
        const manualCreated = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: macMember.id,
            requestId: "manual-1",
            text: "Manual check",
          })).message,
        ) as { readonly taskId: string };
        expect(yield* coordinator.engine.findRoutineTask(personal.threadId, "manual-1")).toBeNull();
        const flipToRoutine = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: macMember.id,
            requestId: "manual-1",
            text: "Manual check",
            routine: true,
          }),
        );
        expect(Result.isFailure(flipToRoutine)).toBe(true);
        if (Result.isFailure(flipToRoutine)) {
          expect(flipToRoutine.failure.code).toBe("invalid_request");
        }

        // Routine task stays owned by sideChat: main chat hub can inspect status/details (with originChatId)
        // and receives ZERO proactive hub briefings for routine tasks, while sibling side chats cannot access or cancel it.
        expect(
          (yield* coordinator.engine.details(personal.threadId, routineTaskId)).originChatId,
        ).toBe(sideChat);
        const siblingRoutineSide = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}cccccccc-cccc-4ccc-8ccc-cccccccccccc`,
        );
        coordinator.registerSideChat(
          siblingRoutineSide,
          ProjectId.make(`pavra-home-side-${personal.id}-cccccccc`),
        );
        expect(
          yield* Effect.isFailure(
            coordinator.engine.run(siblingRoutineSide, {
              action: "cancel",
              taskId: routineTaskId,
            }),
          ),
        ).toBe(true);

        // Dispatch reaches Mac 2-tier gateway, launches approval-required project worker, and completes across coordinator restart.
        yield* coordinator.engine.tick;
        const routineWorkerThread = ThreadId.make("pavra-worker-" + routineTaskId);
        const routineWorkerKey = taskKey("direct-start", routineTaskId);
        expect(
          member.launchedWorkers.find((w) => w.threadId === routineWorkerThread)?.runtimeMode,
        ).toBe("approval-required");

        const outDir = NodePath.join(wsRoot, PAVRA_OUTPUT_DIR_NAME, routineTaskId);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(outDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(outDir, "nightly.log"), "ALL GREEN");
        });
        member.setRunStatus(routineWorkerThread, routineWorkerKey, "completed", "Nightly passed");

        // Also complete manual task on Mac to prove manual path STILL notifies personal chat.
        const manualWorkerThread = ThreadId.make("pavra-worker-" + manualCreated.taskId);
        const manualWorkerKey = taskKey("direct-start", manualCreated.taskId);
        member.setRunStatus(manualWorkerThread, manualWorkerKey, "completed", "Manual passed");
        yield* member.engine.tick;

        // Restart coordinator BEFORE syncing terminal status: routine:true must persist from v1 ledger!
        const restarted = yield* coordinator.recreateEngine();
        yield* restarted.tick; // syncs both completed tasks
        yield* restarted.tick; // delivers manual task to personal chat; routine task MUST NOT trigger tell!

        // ZERO personal chat messages sent for routineTaskId!
        expect(coordinator.sentMessages.filter((m) => m.threadId === sideChat)).toEqual([]);
        // Manual task STILL delivered normally to main personal chat!
        expect(
          coordinator.sentMessages.some(
            (m) =>
              m.threadId === personal.threadId &&
              m.messageId === MessageId.make("pavra-message-result-" + manualCreated.taskId),
          ),
        ).toBe(true);

        // Routine result, progress, overview, and delivery read STILL work for sideChat!
        const routineDetails = decodeDetails(yield* restarted.details(sideChat, routineTaskId));
        expect(routineDetails.status).toBe("completed");
        expect(routineDetails.result).toBe("Nightly passed");
        expect(yield* restarted.findRoutineTask(sideChat, "nightly-1")).toEqual({
          id: routineTaskId,
          status: "completed",
        });
        expect(routineDetails.deliveries).toHaveLength(1);
        expect("routine" in routineDetails).toBe(false);
        const routineOverview = decodeOverview(yield* restarted.overview({ threadId: sideChat }));
        expect(routineOverview.reports.map((r) => r.id)).toEqual([routineTaskId]);
        expect(routineOverview.reports[0]!.deliveryCount).toBe(1);
        const routineFile = yield* readAllDelivery(
          restarted,
          sideChat,
          routineTaskId,
          routineDetails.deliveries![0]!.id,
        );
        expect(Buffer.from(routineFile.bytes).toString("utf8")).toBe("ALL GREEN");

        const hostDirect = directDelivery(coordinatorNetwork, restarted);
        const memberDirect = directDelivery(memberNetwork, member.engine);
        const grant = {
          threadId: sideChat,
          taskId: routineTaskId,
          deliveryId: routineDetails.deliveries![0]!.id,
        };
        const ticket = yield* hostDirect.authorize(grant);
        expect((yield* memberDirect.readMember({ ticket, offset: 0 })).data).toBe(
          encodeBase64(routineFile.bytes),
        );
        // Direct offline tickets are strictly owner-scoped (Main Chat hub uses coordinator-mediated
        // readDelivery so side-chat deletion revokes access immediately on the next chunk).
        expect(
          yield* Effect.isFailure(hostDirect.authorize({ ...grant, threadId: personal.threadId })),
        ).toBe(true);
        const hubReadViaCoordinator = yield* readAllDelivery(
          restarted,
          personal.threadId,
          routineTaskId,
          routineDetails.deliveries![0]!.id,
        );
        expect(Buffer.from(hubReadViaCoordinator.bytes).toString("utf8")).toBe("ALL GREEN");
        member.projects.get(projId)!.archivedAt = "2026-12-14T00:00:00.000Z";
        expect(yield* Effect.isFailure(memberDirect.readMember({ ticket, offset: 0 }))).toBe(true);
        member.projects.get(projId)!.archivedAt = null;

        // 2. Routine task failure & cancellation ALSO preserve status/result with zero personal agent turns!
        const failedRoutine = decodeJson(
          (yield* restarted.run(sideChat, {
            action: "notify",
            machineId: macMember.id,
            requestId: "nightly-fail",
            text: "Will fail",
            routine: true,
            routineMeta: {
              routineId: "aaaaaaaa-2222-4222-8222-aaaaaaaaaaaa",
              routineName: "Will fail",
              reportMode: "silent",
            },
          })).message,
        ) as { readonly taskId: string };
        yield* restarted.tick;
        const failedWorkerThread = ThreadId.make("pavra-worker-" + failedRoutine.taskId);
        member.setRunStatus(
          failedWorkerThread,
          taskKey("direct-start", failedRoutine.taskId),
          "failed",
          "Build command exited with code 1",
        );
        yield* member.engine.tick; // settles direct worker as failed
        yield* restarted.tick; // syncs failed status
        yield* restarted.tick; // extra tick must not tell sideChat

        const failedDetails = decodeDetails(
          yield* restarted.details(sideChat, failedRoutine.taskId),
        );
        expect(failedDetails.status).toBe("failed");
        expect(failedDetails.result).toContain("Build command exited with code 1");

        const cancelledRoutine = decodeJson(
          (yield* restarted.run(sideChat, {
            action: "notify",
            machineId: macMember.id,
            requestId: "nightly-cancel",
            text: "Cancel before sync",
            routine: true,
            routineMeta: {
              routineId: "aaaaaaaa-3333-4333-8333-aaaaaaaaaaaa",
              routineName: "Cancel before sync",
              reportMode: "silent",
            },
          })).message,
        ) as { readonly taskId: string };
        yield* restarted.run(sideChat, { action: "cancel", taskId: cancelledRoutine.taskId });
        yield* restarted.tick;
        const cancelledDetails = decodeDetails(
          yield* restarted.details(sideChat, cancelledRoutine.taskId),
        );
        expect(cancelledDetails.status).toBe("cancelled");

        // Still ZERO native.tell calls to sideChat AND zero hub briefings to main chat for routine tasks!
        expect(coordinator.sentMessages.filter((m) => m.threadId === sideChat)).toEqual([]);
        expect(
          coordinator.sentMessages.filter(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-"),
          ),
        ).toEqual([]);
      }),
    ),
);

it.effect(
  "atomically cleans legacy coordinator local tasks on startup and load while preserving member tasks and denying coordinator supervisor execution",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const localProjId = ProjectId.make("proj-legacy-coord");
        const macSecretHex = "88".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          // Intentionally keep legacy wildcard projects to prove coordinator never authorizes local execution.
          projects: ["*"],
          members: [{ name: "Mac", secretHex: macSecretHex }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const legacySupervisorBinding: Binding = {
          version: 1,
          launched: true,
          id: "33333333-3333-4333-8333-333333333333",
          projectId: ProjectId.make("pavra-home-supervisor"),
          threadId: ThreadId.make("pavra-supervisor-legacy-host"),
        };

        let peerCalls = 0;
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          supervisorBinding: legacySupervisorBinding,
          // Simulate a stale coordinator feature/binding to verify defense-in-depth inside PavraTaskEngine & nativeTasks.
          legacyCoordinatorSupervisorFeature: true,
          projects: [{ id: localProjId, title: "Host Repo", deletedAt: null, archivedAt: null }],
          peerSender: () => {
            peerCalls += 1;
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Unexpected peer send during cleanup.",
              }),
            );
          },
        });
        const personal = coordinator.personalBinding!;
        const sideChat = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
        );
        coordinator.registerSideChat(
          sideChat,
          ProjectId.make(`pavra-home-side-${personal.id}-bbbbbbbb`),
        );

        const siblingSecretPath = NodePath.join(coordinator.secretsDir, "keep-me.json");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(siblingSecretPath, '{"ok":true}', { mode: 0o600 }),
        );

        const removedMemberId = taskKey("machine", "removed-member");
        const memberActive: Outbox = {
          id: taskKey("member-active"),
          text: "Member active work",
          machineId: mac.id,
          status: "working",
          assistant: personal.threadId,
          attempted: true,
          returned: false,
          updatedAt: "2026-12-15T00:00:02.000Z",
          history: [
            { status: "pending", at: "2026-12-15T00:00:01.000Z" },
            { status: "working", at: "2026-12-15T00:00:02.000Z" },
          ],
        };
        const memberDelivery: PavraTaskDelivery = {
          id: taskKey("member-del"),
          name: "release.pdf",
          mimeType: "application/pdf",
          sizeBytes: 128,
          sha256: taskKey("member-del-sha"),
        };
        const memberCompleted: Outbox = {
          id: taskKey("member-done"),
          text: "Member completed work",
          machineId: mac.id,
          status: "completed",
          assistant: sideChat,
          attempted: true,
          returned: true,
          routine: true,
          result: "Mac finished cleanly",
          deliveries: [memberDelivery],
          updatedAt: "2026-12-15T00:00:04.000Z",
          history: [
            { status: "pending", at: "2026-12-15T00:00:03.000Z" },
            { status: "completed", at: "2026-12-15T00:00:04.000Z" },
          ],
        };
        const unlinkedMemberCompleted: Outbox = {
          id: taskKey("unlinked-done"),
          text: "Old unlinked member work",
          machineId: removedMemberId,
          status: "completed",
          assistant: personal.threadId,
          attempted: true,
          returned: true,
          result: "Historic report",
        };
        const legacySelfPending: Outbox = {
          id: taskKey("legacy-self-pending"),
          text: "Old local pending",
          machineId: coordinatorNetwork.id,
          status: "pending",
          assistant: personal.threadId,
          attempted: false,
          returned: false,
        };
        const legacySelfCompleted: Outbox = {
          id: taskKey("legacy-self-done"),
          text: "Old local completed",
          machineId: coordinatorNetwork.id,
          status: "completed",
          assistant: sideChat,
          attempted: true,
          returned: true,
          result: "Old local result",
          deliveries: [
            {
              id: taskKey("self-del"),
              name: "old.pdf",
              mimeType: "application/pdf",
              sizeBytes: 64,
              sha256: taskKey("self-del-sha"),
            },
          ],
        };
        const legacyInboxRow: Inbox = {
          id: taskKey("legacy-local-inbox"),
          text: "Old local inbox work",
          status: "working",
          supervisor: legacySupervisorBinding.threadId,
          notified: true,
          workers: [
            {
              request: taskKey("legacy-local-inbox", "w1"),
              threadId: ThreadId.make("pavra-worker-" + taskKey("legacy-local-inbox", "w1")),
              projectId: localProjId,
              text: "Old worker",
              started: true,
              returned: false,
            },
          ],
        };

        const dirtyLedger = {
          version: 1 as const,
          machineId: coordinatorNetwork.id,
          inbox: [legacyInboxRow],
          outbox: [
            legacySelfPending,
            memberActive,
            legacySelfCompleted,
            memberCompleted,
            unlinkedMemberCompleted,
          ],
        };

        // 1. Atomic cleanup on task engine startup (recreateEngine) before any RPC or tick runs.
        yield* coordinator.writeRawLedger(dirtyLedger);
        const dirtyInode = yield* coordinator.ledgerInode();
        const started = yield* coordinator.recreateEngine();

        expect(yield* coordinator.ledgerInode()).not.toBe(dirtyInode);
        const cleanedOnStartup = (yield* coordinator.readRawLedger()) as {
          readonly version: number;
          readonly machineId: string;
          readonly inbox: readonly unknown[];
          readonly outbox: readonly Outbox[];
        };
        expect(cleanedOnStartup).toEqual({
          version: 1,
          machineId: coordinatorNetwork.id,
          inbox: [],
          outbox: [
            legacySelfPending,
            memberActive,
            legacySelfCompleted,
            memberCompleted,
            unlinkedMemberCompleted,
          ],
        });
        expect(peerCalls).toBe(0);
        expect(coordinator.sentMessages).toEqual([]);
        expect(coordinator.launchedWorkers).toEqual([]);
        expect(yield* Effect.promise(() => NodeFSP.readFile(siblingSecretPath, "utf8"))).toBe(
          '{"ok":true}',
        );
        expect(coordinator.projects.get(localProjId)?.deletedAt).toBeNull();

        // Already-clean ledger is not rewritten on subsequent restart or reads.
        const cleanInode = yield* coordinator.ledgerInode();
        const restartedClean = yield* coordinator.recreateEngine();
        expect(yield* coordinator.ledgerInode()).toBe(cleanInode);
        const personalSnap = yield* restartedClean
          .subscribe(personal.threadId)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        expect(yield* coordinator.ledgerInode()).toBe(cleanInode);
        expect(personalSnap.map((item) => item.id)).toEqual([
          memberActive.id,
          legacySelfPending.id,
          memberCompleted.id,
          unlinkedMemberCompleted.id,
          legacySelfCompleted.id,
        ]);
        const preservedMemberDetails = decodeDetails(
          yield* restartedClean.details(sideChat, memberCompleted.id),
        );
        expect(preservedMemberDetails.machineId).toBe(mac.id);
        expect(preservedMemberDetails.result).toBe("Mac finished cleanly");
        expect(preservedMemberDetails.deliveries).toEqual([memberDelivery]);

        // 2. Atomic cleanup on first ledger read (load) when dirty legacy inbox rows appear before load.
        const freshCoordinator = yield* makeHarness({
          network: coordinatorNetwork,
          peerSender: () => {
            peerCalls += 1;
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Unexpected peer send during load cleanup.",
              }),
            );
          },
        });
        yield* freshCoordinator.writeRawLedger(dirtyLedger);
        const freshDirtyInode = yield* freshCoordinator.ledgerInode();
        const freshOverview = decodeOverview(
          yield* freshCoordinator.engine.overview({
            threadId: freshCoordinator.personalBinding!.threadId,
          }),
        );
        expect(yield* freshCoordinator.ledgerInode()).not.toBe(freshDirtyInode);
        expect(freshOverview.machines).toEqual([
          { id: coordinatorNetwork.id, name: "Spark", state: "local", lastContactAt: null },
          { id: mac.id, name: "Mac", state: "unknown", lastContactAt: null },
        ]);
        expect(freshOverview.reports.map((item) => item.id)).toEqual([unlinkedMemberCompleted.id]);
        expect(yield* freshCoordinator.readRawLedger()).toEqual({
          version: 1,
          machineId: coordinatorNetwork.id,
          inbox: [],
          outbox: [
            legacySelfPending,
            memberActive,
            legacySelfCompleted,
            memberCompleted,
            unlinkedMemberCompleted,
          ],
        });
        expect(peerCalls).toBe(0);
        expect(freshCoordinator.sentMessages).toEqual([]);

        // 3. Defense-in-depth: coordinator with legacy supervisor binding denies supervisor execution paths while allowing symmetric direct projects.
        const deniedEngineCalls: readonly Effect.Effect<unknown, OrchestratorMcpFailure>[] = [
          started.run(legacySupervisorBinding.threadId, { action: "projects" }),
          started.run(legacySupervisorBinding.threadId, { action: "status" }),
          started.subscribe(legacySupervisorBinding.threadId).pipe(Stream.runHead),
          started.details(legacySupervisorBinding.threadId, legacyInboxRow.id),
          started.overview({ threadId: legacySupervisorBinding.threadId }),
          started.readDelivery(
            legacySupervisorBinding.threadId,
            memberCompleted.id,
            memberDelivery.id,
            0,
          ),
          started.receive(encodeJson({ id: taskKey("incoming"), action: "notify", text: "Nope" })),
        ];
        for (const deniedCall of deniedEngineCalls) {
          const outcome = yield* Effect.result(deniedCall);
          expect(Result.isFailure(outcome)).toBe(true);
          if (Result.isFailure(outcome)) {
            expect(isMcpFailure(outcome.failure)).toBe(true);
            expect(outcome.failure.code).toBe("capability_denied");
          }
        }
        const coordNative = yield* coordinator.makeNative();
        // Legacy coordinator configs without grantsVersion: 2 fail closed (projects: []) until explicitly re-authorized.
        expect(yield* coordNative.list).toEqual([]);
        expect(yield* coordNative.workerLinks(legacyInboxRow.workers)).toEqual([]);
        const expectNativeDenied = <A, E>(effect: Effect.Effect<A, E>) =>
          Effect.gen(function* () {
            const outcome = yield* Effect.result(effect);
            expect(Result.isFailure(outcome)).toBe(true);
            if (Result.isFailure(outcome)) {
              expect(isMcpFailure(outcome.failure)).toBe(true);
              if (isMcpFailure(outcome.failure)) {
                expect(outcome.failure.code).toBe("capability_denied");
              }
            }
          });
        yield* expectNativeDenied(
          coordNative.tell("supervisor", legacySupervisorBinding.threadId, "k1", "Nope"),
        );
        yield* expectNativeDenied(
          coordNative.start(
            legacyInboxRow.id,
            legacyInboxRow.workers[0]!,
            legacySupervisorBinding.threadId,
          ),
        );
        yield* expectNativeDenied(
          coordNative.prepareDeliveries(
            legacyInboxRow.id,
            legacySupervisorBinding.threadId,
            legacyInboxRow.workers,
            ["old.pdf"],
          ),
        );
        yield* expectNativeDenied(
          coordNative.readDeliveryChunk({
            taskId: legacyInboxRow.id,
            supervisor: legacySupervisorBinding.threadId,
            workers: legacyInboxRow.workers,
            delivery: memberDelivery,
            source: {
              id: memberDelivery.id,
              workerRequest: legacyInboxRow.workers[0]!.request,
              kind: "output",
              dev: "1",
              ino: "2",
              mtimeNs: "3",
              ctimeNs: "4",
            },
            offset: 0,
          }),
        );

        // 4. Coordinator with zero remote members exposes itself (isLocal: true) and rejects unknown machine targets without writing disk.
        const soloNetwork = buildNetwork({ role: "coordinator", name: "SoloSpark", members: [] });
        const solo = yield* makeHarness({ network: soloNetwork });
        const soloPersonal = solo.personalBinding!;
        expect(
          decodeJson(
            (yield* solo.engine.run(soloPersonal.threadId, { action: "machines" })).message,
          ),
        ).toEqual([
          {
            machineId: soloNetwork.id,
            name: "SoloSpark",
            role: "coordinator",
            isLocal: true,
            reachable: true,
            directWorkers: true,
            machineNotes: true,
            probe: true,
          },
        ]);
        expect(
          decodeOverview(yield* solo.engine.overview({ threadId: soloPersonal.threadId })).machines,
        ).toEqual([{ id: soloNetwork.id, name: "SoloSpark", state: "local", lastContactAt: null }]);
        expect(
          yield* Effect.isFailure(
            solo.engine.run(soloPersonal.threadId, {
              action: "notify",
              machineId: "0".repeat(64),
              requestId: "solo-unknown",
              text: "No unknown dispatch",
            }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.promise(() =>
            NodeFSP.stat(solo.ledgerPath).then(
              () => true,
              () => false,
            ),
          ),
        ).toBe(false);

        // 5. Member host preserves its own inbox intact across startup without rewriting disk.
        const memberNet = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecretHex,
          coordinatorDigest: "e".repeat(64),
        });
        const member = yield* makeHarness({ network: memberNet });
        const memberInboxRow: Inbox = {
          id: taskKey("member-inbox-keep"),
          text: "Keep me on member",
          status: "received",
          supervisor: member.supervisorBinding!.threadId,
          notified: false,
          workers: [],
        };
        yield* member.writeRawLedger({
          version: 1,
          machineId: memberNet.id,
          inbox: [memberInboxRow],
          outbox: [],
        });
        const memberInode = yield* member.ledgerInode();
        const restartedMember = yield* member.recreateEngine();
        expect(yield* member.ledgerInode()).toBe(memberInode);
        const memberSub = yield* restartedMember
          .subscribe(member.supervisorBinding!.threadId)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        expect(memberSub.map((item) => item.id)).toEqual([memberInboxRow.id]);
      }),
    ),
);

it.effect(
  "runs full 2-tier direct named worker lifecycle across coordinator and supervisor-less member with strict model selection, sandbox isolation, deliverables, resume, cancel, and security boundaries",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // 1. Lossless direct worker prompt passthrough
        const formatted = formatDirectWorkerPrompt({
          taskId: "a".repeat(64),
          text: "Audit build pipeline",
          verbatimUserExcerpt: "Do NOT touch prod keys or port 7897.",
          constraints: ["Run offline only", "No network calls"],
          acceptance: ["Return markdown report in .pavra-output"],
        });
        expect(formatted).toContain("Audit build pipeline");
        expect(formatted).toContain("Do NOT touch prod keys or port 7897.");
        expect(formatted).toContain("- Run offline only");
        expect(formatted).toContain("- No network calls");
        expect(formatted).toContain("- Return markdown report in .pavra-output");
        expect(formatted).toContain(".pavra-output/");

        // Build real temp repos for coordinator and member so .pavra-output & probe work on real files
        const reposRoot = yield* Effect.acquireRelease(
          Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-2tier-repo-")),
          ),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const sparkRepoDir = NodePath.join(reposRoot, "spark-repo");
        const macRepoDir = NodePath.join(reposRoot, "mac-repo");
        const macUnauthDir = NodePath.join(reposRoot, "mac-secret-repo");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(sparkRepoDir, ".git"), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(sparkRepoDir, ".git", "HEAD"),
            "ref: refs/heads/pavra/main\n",
          );
          await NodeFSP.mkdir(NodePath.join(macRepoDir, ".git"), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(macRepoDir, ".git", "HEAD"),
            "ref: refs/heads/feature/mac-build\n",
          );
          await NodeFSP.mkdir(macUnauthDir, { recursive: true });
        });

        const sparkProjId = ProjectId.make("proj-spark");
        const sparkProtectedProjId = ProjectId.make("proj-spark-secrets");
        const macProjId = ProjectId.make("proj-mac");
        const macUnauthProjId = ProjectId.make("proj-mac-unauth");
        const macSecret = "66".repeat(32);

        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          coordinatorGrantsV2: true,
          projects: [sparkProjId, sparkProtectedProjId],
          members: [{ name: "Mac", secretHex: macSecret }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          coordinatorDigest: "77".repeat(32),
          projects: [macProjId],
        });

        const makeTestProvider = (
          instanceId: string,
          driver: "codex" | "claudeAgent",
          models: readonly string[],
        ): ServerProvider =>
          ({
            instanceId: ProviderInstanceId.make(instanceId),
            driver: ProviderDriverKind.make(driver),
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-12-20T00:00:00.000Z",
            models: models.map((slug) => ({
              slug,
              name: slug,
              isCustom: false,
              capabilities: null,
            })),
            slashCommands: [],
            skills: [],
          }) as unknown as ServerProvider;

        const providers = [
          makeTestProvider("codex", "codex", ["gpt-5", "gpt-5.4-mini"]),
          makeTestProvider("claudeAgent", "claudeAgent", ["claude-sonnet-4-6"]),
        ];

        // Supervisor-less 2-tier member (supervisorBinding: null!)
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          providers,
          projects: [
            {
              id: macProjId,
              title: "Mac App",
              workspaceRoot: macRepoDir,
              deletedAt: null,
              archivedAt: null,
            },
            {
              id: macUnauthProjId,
              title: "Unauthorized Repo",
              workspaceRoot: macUnauthDir,
              deletedAt: null,
              archivedAt: null,
            },
          ],
        });

        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          providers,
          projects: [
            {
              id: sparkProjId,
              title: "Spark Backend",
              workspaceRoot: sparkRepoDir,
              deletedAt: null,
              archivedAt: null,
            },
          ],
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        // Add a project pointing inside coordinator's secretsDir to verify protected-root blocking.
        coordinator.projects.set(sparkProtectedProjId, {
          id: sparkProtectedProjId,
          title: "Secrets Root",
          workspaceRoot: coordinator.secretsDir,
          deletedAt: null,
          archivedAt: null,
        });
        // Seed private secrets + personal MEMORY.md to verify zero leakage into workers/probe.
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(
            NodePath.join(coordinator.secretsDir, "pavra-family-gateway.json"),
            JSON.stringify({ apiKey: "TOP_SECRET_FAMILY_GW_KEY_999" }),
            { mode: 0o600 },
          );
          const personalDir = NodePath.join(
            coordinator.root,
            "pavra",
            "assistants",
            coordinator.personalBinding!.id,
          );
          await NodeFSP.mkdir(personalDir, { recursive: true, mode: 0o700 });
          await NodeFSP.writeFile(
            NodePath.join(personalDir, "MEMORY.md"),
            "PRIVATE_MEMORY_NEVER_LEAK_42",
            { mode: 0o600 },
          );
        });

        const personal = coordinator.personalBinding!;

        // 2. Symmetric machines, projects, probe, and machine-notes across coordinator + member
        const sparkProjects = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "projects",
            machineId: coordinatorNetwork.id,
          })).message,
        );
        expect(sparkProjects).toEqual({
          machineId: coordinatorNetwork.id,
          machineName: "Spark",
          projects: [{ projectId: sparkProjId, title: "Spark Backend" }],
        });

        const macProjects = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "projects",
            machineId: mac.id,
          })).message,
        );
        expect(macProjects).toEqual({
          machineId: mac.id,
          machineName: "Mac",
          projects: [{ projectId: macProjId, title: "Mac App" }],
        });

        const sparkProbe = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "probe",
            machineId: coordinatorNetwork.id,
          })).message,
        ) as {
          readonly projects: ReadonlyArray<{
            readonly projectId: string;
            readonly branch: string | null;
          }>;
        };
        expect(JSON.stringify(sparkProbe)).not.toContain("TOP_SECRET_FAMILY_GW_KEY_999");
        expect(JSON.stringify(sparkProbe)).not.toContain("PRIVATE_MEMORY_NEVER_LEAK_42");
        expect(sparkProbe.projects).toEqual([
          expect.objectContaining({ projectId: sparkProjId, branch: "pavra/main" }),
        ]);

        const macProbe = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "probe",
            machineId: mac.id,
          })).message,
        ) as {
          readonly projects: ReadonlyArray<{
            readonly projectId: string;
            readonly branch: string | null;
          }>;
        };
        expect(macProbe.projects).toEqual([
          expect.objectContaining({ projectId: macProjId, branch: "feature/mac-build" }),
        ]);

        // machine-notes read/write + optimistic revision conflict on both local coordinator and remote member
        const initialMacNotes = yield* coordinator.engine.machineNotes({
          action: "read",
          machineId: mac.id,
        });
        expect(initialMacNotes.content).toBe("");
        const savedMacNotes = yield* coordinator.engine.machineNotes({
          action: "save",
          machineId: mac.id,
          revision: initialMacNotes.revision,
          content: "Proxy: 127.0.0.1:7897\nRepo alias: app -> Mac App",
        });
        expect(savedMacNotes.conflict).toBe(false);
        expect(savedMacNotes.content).toContain("Proxy: 127.0.0.1:7897");

        const conflictedMacNotes = yield* coordinator.engine.machineNotes({
          action: "save",
          machineId: mac.id,
          revision: initialMacNotes.revision,
          content: "Stale write",
        });
        expect(conflictedMacNotes.conflict).toBe(true);
        expect(conflictedMacNotes.content).toContain("Proxy: 127.0.0.1:7897");

        const savedSparkNotes = yield* coordinator.engine.run(personal.threadId, {
          action: "writeNotes",
          machineId: coordinatorNetwork.id,
          content: "Spark GPU host notes",
        });
        expect(savedSparkNotes.message).toContain("Spark GPU host notes");

        // 3. Security: unauthorized project & protected root rejected on both coordinator and member
        const unauthMacDispatch = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: mac.id,
            requestId: "unauth-mac",
            workerName: "bad-mac",
            projectId: macUnauthProjId,
            text: "Read unauthorized repo",
          }),
        );
        expect(Result.isFailure(unauthMacDispatch)).toBe(true);

        const protectedSparkDispatch = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            requestId: "protected-spark",
            workerName: "bad-spark",
            projectId: sparkProtectedProjId,
            text: "Read secretsDir",
          }),
        );
        expect(Result.isFailure(protectedSparkDispatch)).toBe(true);

        // 4. Strict explicit model selection: unavailable provider/model fails explicitly (ZERO silent downgrade)
        const badProviderDispatch = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: mac.id,
            requestId: "bad-provider",
            workerName: "model-check",
            projectId: macProjId,
            providerInstanceId: "nonexistent-provider",
            text: "Should fail",
          }),
        );
        expect(Result.isFailure(badProviderDispatch)).toBe(true);
        const badModelDispatch = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: mac.id,
            requestId: "bad-model",
            workerName: "model-check-2",
            projectId: macProjId,
            providerInstanceId: "claudeAgent",
            model: "nonexistent-model-xyz",
            text: "Should fail",
          }),
        );
        expect(Result.isFailure(badModelDispatch)).toBe(true);
        expect(member.launchedWorkers).toEqual([]);

        // 5. Direct project dispatch on supervisor-less member with explicit valid model + lossless brief + approval wait + deliverable + auto-archive + send resume!
        const macDispatchRes = yield* coordinator.engine.run(personal.threadId, {
          action: "dispatch",
          machineId: mac.id,
          requestId: "mac-build-1",
          workerName: "release-bot",
          projectId: macProjId,
          providerInstanceId: "claudeAgent",
          model: "claude-sonnet-4-6",
          text: "Build release checklist",
          verbatimUserExcerpt: "Must keep release notes bilingual.",
          constraints: ["Do not push"],
          acceptance: ["Write report.md"],
        });
        const macDispatchPayload = decodeJson(macDispatchRes.message) as {
          readonly taskId: string;
          readonly workerName: string;
          readonly threadId: ThreadId;
          readonly kind: string;
        };
        expect(macDispatchPayload.workerName).toBe("release-bot");
        expect(macDispatchPayload.kind).toBe("project");

        // Tick to launch direct worker on member (ZERO supervisor LLM hop!)
        yield* coordinator.engine.tick;
        yield* member.engine.tick;
        expect(member.launchedWorkers).toHaveLength(1);
        const launchedMacWorker = member.launchedWorkers[0]!;
        expect(launchedMacWorker.runtimeMode).toBe("approval-required");
        expect(launchedMacWorker.modelSelection).toEqual({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
        });
        expect(launchedMacWorker.pavraWorker).toMatchObject({
          workerName: "release-bot",
          taskId: macDispatchPayload.taskId,
          machineId: mac.id,
          kind: "project",
        });
        expect(launchedMacWorker.initialMessageText).toContain(
          "Must keep release notes bilingual.",
        );
        expect(launchedMacWorker.initialMessageText).not.toContain("PRIVATE_MEMORY_NEVER_LEAK_42");
        expect(launchedMacWorker.initialMessageText).not.toContain("TOP_SECRET_FAMILY_GW_KEY_999");
        expect(member.sentMessages).toEqual([]); // ZERO supervisor LLM messages!

        // Waiting for approval updates live status to "waiting" with pendingAttention: "approval"
        const macThread = member.threads.get(launchedMacWorker.threadId)!;
        const macFirstRun = macThread.runs[0]!;
        macThread.runs[0] = { ...macFirstRun, status: "waiting" };
        macThread.pendingRuntimeRequest = {
          id: RuntimeRequestId.make("req-approval-1"),
          kind: "permission",
          createdAt: DateTime.makeUnsafe("2026-12-20T00:01:00.000Z"),
        };
        yield* member.engine.tick;
        yield* coordinator.engine.tick;

        const waitingDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, macDispatchPayload.taskId),
        );
        expect(waitingDetails.status).toBe("waiting");
        expect(waitingDetails.pendingAttention).toBe("approval");
        expect(waitingDetails.workerName).toBe("release-bot");

        // Complete worker with a real .pavra-output/<taskId>/report.md deliverable!
        const macOutputDir = NodePath.join(
          macRepoDir,
          PAVRA_OUTPUT_DIR_NAME,
          macDispatchPayload.taskId,
        );
        const reportBytes = Buffer.from("# Bilingual Release Checklist\nAll green.\n", "utf8");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(macOutputDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(macOutputDir, "report.md"), reportBytes);
        });
        macThread.pendingRuntimeRequest = null;
        macThread.runs[0] = { ...macFirstRun, status: "completed" };
        macThread.messages.push({
          id: MessageId.make("reply-mac-1"),
          threadId: macThread.id,
          runId: macFirstRun.id,
          nodeId: null,
          role: "assistant",
          text: "Release checklist completed and saved to report.md.",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: DateTime.makeUnsafe("2026-12-20T00:02:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-20T00:02:00.000Z"),
        });

        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        // Auto-archived on member, verified deliverable + deterministic completion delivered directly to PA!
        expect(macThread.archivedAt).not.toBeNull();
        expect(member.sentMessages).toEqual([]); // Still ZERO supervisor LLM turns!
        const completedDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, macDispatchPayload.taskId),
        );
        expect(completedDetails.status).toBe("completed");
        expect(completedDetails.result).toContain("Release checklist completed");
        expect(completedDetails.deliveries).toHaveLength(1);
        expect(completedDetails.deliveries![0]).toMatchObject({
          name: "report.md",
          sizeBytes: reportBytes.byteLength,
          sha256: sha256Hex(reportBytes),
        });
        expect(
          coordinator.sentMessages.some(
            (m) =>
              m.threadId === personal.threadId &&
              m.text.includes("release-bot") &&
              m.text.includes("Release checklist completed"),
          ),
        ).toBe(true);

        // 6. Direct `send` follow-up wakes & unarchives completed named worker preserving workerName & history!
        const sendRes = yield* coordinator.engine.run(personal.threadId, {
          action: "send",
          taskId: macDispatchPayload.taskId,
          requestId: "mac-followup-1",
          text: "Also verify changelog links",
        });
        expect(sendRes.message).toContain("release-bot");
        yield* coordinator.engine.tick;
        yield* member.engine.tick;

        expect(macThread.archivedAt).toBeNull(); // Automatically unarchived!
        expect(macThread.runs).toHaveLength(2); // Preserved prior thread history!
        expect(member.sentMessages.at(-1)?.threadId).toBe(macThread.id);
        expect(member.sentMessages.at(-1)?.text).toContain("Also verify changelog links");

        // Complete follow-up run -> auto-archives again
        const secondRun = macThread.runs[1]!;
        macThread.runs[1] = { ...secondRun, status: "completed" };
        macThread.messages.push({
          id: MessageId.make("reply-mac-2"),
          threadId: macThread.id,
          runId: secondRun.id,
          nodeId: null,
          role: "assistant",
          text: "Changelog links verified.",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: DateTime.makeUnsafe("2026-12-20T00:03:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-20T00:03:00.000Z"),
        });
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        expect(macThread.archivedAt).not.toBeNull();
        const resumedDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, macDispatchPayload.taskId),
        );
        expect(resumedDetails.status).toBe("completed");
        expect(resumedDetails.workerName).toBe("release-bot");
        expect(resumedDetails.result).toContain("Changelog links verified.");

        // 7. Coordinator-local Sandbox worker (omitting projectId) + host workerName dedup + local delivery + cancel
        const sandboxRes = yield* coordinator.engine.run(personal.threadId, {
          action: "dispatch",
          machineId: coordinatorNetwork.id,
          requestId: "spark-sandbox-1",
          workerName: "summary-helper",
          text: "Draft weekly digest in sandbox",
        });
        const sandboxPayload = decodeJson(sandboxRes.message) as {
          readonly taskId: string;
          readonly workerName: string;
          readonly threadId: ThreadId;
          readonly kind: string;
        };
        expect(sandboxPayload.workerName).toBe("summary-helper");
        expect(sandboxPayload.kind).toBe("sandbox");

        // Duplicate workerName on the same host automatically deduplicates to summary-helper-2!
        const dedupRes = yield* coordinator.engine.run(personal.threadId, {
          action: "dispatch",
          machineId: coordinatorNetwork.id,
          requestId: "spark-sandbox-2",
          workerName: "summary-helper",
          text: "Second parallel sandbox task to cancel",
        });
        const dedupPayload = decodeJson(dedupRes.message) as {
          readonly taskId: string;
          readonly workerName: string;
          readonly threadId: ThreadId;
        };
        expect(dedupPayload.workerName).toBe("summary-helper-2");

        yield* coordinator.engine.tick;
        expect(coordinator.launchedWorkers).toHaveLength(2);
        const sandboxLaunched = coordinator.launchedWorkers[0]!;
        const sandboxProject = coordinator.projects.get(sandboxLaunched.projectId)!;
        expect(sandboxProject.id.startsWith("pavra-worker-")).toBe(true);
        expect(sandboxProject.workspaceRoot).toContain("pavra-workers");
        expect(sandboxProject.workspaceRoot?.startsWith(coordinator.serverConfig.stateDir)).toBe(
          false,
        );
        expect(sandboxProject.workspaceRoot).not.toBe(sparkRepoDir);
        const sandboxStat = yield* Effect.promise(() =>
          NodeFSP.stat(sandboxProject.workspaceRoot!),
        );
        expect(sandboxStat.mode & 0o777).toBe(0o700);

        // Complete first sandbox worker with a deliverable and read it via coordinator-local readDelivery!
        const sandboxOutDir = NodePath.join(
          sandboxProject.workspaceRoot!,
          PAVRA_OUTPUT_DIR_NAME,
          sandboxPayload.taskId,
        );
        const digestBytes = Buffer.from("Weekly digest content\n", "utf8");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(sandboxOutDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(sandboxOutDir, "digest.txt"), digestBytes);
        });
        const sandboxThread = coordinator.threads.get(sandboxLaunched.threadId)!;
        sandboxThread.runs[0] = { ...sandboxThread.runs[0]!, status: "completed" };
        sandboxThread.messages.push({
          id: MessageId.make("reply-sandbox-1"),
          threadId: sandboxThread.id,
          runId: sandboxThread.runs[0]!.id,
          nodeId: null,
          role: "assistant",
          text: "Weekly digest ready.",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: DateTime.makeUnsafe("2026-12-20T00:04:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-20T00:04:00.000Z"),
        });

        // Cancel the second sandbox worker cleanly!
        yield* coordinator.engine.run(personal.threadId, {
          action: "cancel",
          taskId: dedupPayload.taskId,
        });
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        expect(sandboxThread.archivedAt).not.toBeNull();
        const sandboxDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, sandboxPayload.taskId),
        );
        expect(sandboxDetails.status).toBe("completed");
        expect(sandboxDetails.workerKind).toBe("sandbox");
        expect(sandboxDetails.workers).toHaveLength(1);
        expect(sandboxDetails.workers[0]!.threadId).toBe(sandboxThread.id);
        expect(sandboxDetails.deliveries).toHaveLength(1);
        const localChunk = yield* coordinator.engine.readDelivery(
          personal.threadId,
          sandboxPayload.taskId,
          sandboxDetails.deliveries![0]!.id,
          0,
        );
        expect(encodeBase64(localChunk.data)).toBe(encodeBase64(digestBytes));

        const cancelledDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, dedupPayload.taskId),
        );
        expect(cancelledDetails.status).toBe("cancelled");
        expect(coordinator.threads.get(dedupPayload.threadId)?.archivedAt).not.toBeNull();

        // 8. Backward compatibility: legacy `notify` to supervisor-less member deterministically runs a direct sandbox worker!
        const legacyNotify = yield* coordinator.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "legacy-notify-on-2tier",
          text: "Legacy caller quick check",
        });
        expect(legacyNotify.message).toContain("Mac");
        yield* coordinator.engine.tick;
        yield* member.engine.tick;
        expect(member.launchedWorkers).toHaveLength(2);
        expect(member.launchedWorkers[1]!.pavraWorker?.kind).toBe("sandbox");
      }),
    ),
);

it.effect(
  "enforces Opus 5.5 security, generation-fencing, attention, cancellation, pruning, notes, and brief invariants",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const reposRoot = yield* Effect.acquireRelease(
          Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-opus55-repos-")),
          ),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const macRepoDir = NodePath.join(reposRoot, "mac-repo");
        const sparkRepoDir = NodePath.join(reposRoot, "spark-repo");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(macRepoDir, { recursive: true });
          await NodeFSP.mkdir(sparkRepoDir, { recursive: true });
        });

        const sparkProjId = ProjectId.make("proj-spark-opus");
        const macProjId = ProjectId.make("proj-mac-opus");
        const macSecret = "88".repeat(32);

        const makeTestProvider = (
          instanceId: string,
          driver: "codex" | "claudeAgent",
          models: readonly string[],
        ): ServerProvider =>
          ({
            instanceId: ProviderInstanceId.make(instanceId),
            driver: ProviderDriverKind.make(driver),
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-12-20T00:00:00.000Z",
            models: models.map((slug) => ({
              slug,
              name: slug,
              isCustom: false,
              capabilities: null,
            })),
            slashCommands: [],
            skills: [],
          }) as unknown as ServerProvider;

        const providers = [makeTestProvider("codex", "codex", ["gpt-5"])];

        // [P1-1] Legacy coordinator without grantsVersion: 2 fails closed (projects: []) even with projects configured.
        const legacyCoordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "LegacySpark",
          projects: [sparkProjId],
        });
        const legacyCoord = yield* makeHarness({
          network: legacyCoordinatorNetwork,
          providers,
          projects: [
            {
              id: sparkProjId,
              title: "Spark Repo",
              workspaceRoot: sparkRepoDir,
              deletedAt: null,
              archivedAt: null,
            },
          ],
        });
        expect(
          decodeJson(
            (yield* legacyCoord.engine.run(legacyCoord.personalBinding!.threadId, {
              action: "projects",
              machineId: legacyCoordinatorNetwork.id,
            })).message,
          ),
        ).toMatchObject({ projects: [] });
        expect(
          Result.isFailure(
            yield* Effect.result(
              legacyCoord.engine.run(legacyCoord.personalBinding!.threadId, {
                action: "dispatch",
                machineId: legacyCoordinatorNetwork.id,
                requestId: "legacy-coord-denied",
                workerName: "denied-worker",
                projectId: sparkProjId,
                text: "Must fail closed",
              }),
            ),
          ),
        ).toBe(true);

        // Build active v2 coordinator + supervisor-less member pair.
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          coordinatorGrantsV2: true,
          projects: [sparkProjId],
          members: [{ name: "Mac", secretHex: macSecret }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          coordinatorDigest: "99".repeat(32),
          projects: [macProjId],
        });

        let failNextCoordinatorLaunch = false;
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          providers,
          projects: [
            {
              id: macProjId,
              title: "Mac Repo",
              workspaceRoot: macRepoDir,
              deletedAt: null,
              archivedAt: null,
            },
          ],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          providers,
          projects: [
            {
              id: sparkProjId,
              title: "Spark Repo",
              workspaceRoot: sparkRepoDir,
              deletedAt: null,
              archivedAt: null,
            },
          ],
          peerSender: (_peer, body) => member.engine.receive(body),
          onLaunch: () => {
            if (failNextCoordinatorLaunch) {
              failNextCoordinatorLaunch = false;
              return Effect.fail(
                new OrchestrationDispatchCommandError({
                  message: "Simulated launch rejection",
                }),
              );
            }
            return Effect.void;
          },
        });
        const personal = coordinator.personalBinding!;

        // [P3] MCP writeNotes rejects blind overwrites on non-empty notes without expectedRevision,
        // and remote readNotes wraps content with untrusted-data framing preamble.
        const firstWrite = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "writeNotes",
            machineId: mac.id,
            content: "# Mac\n- proxy: 7897",
          })).message,
        ) as { readonly revision: string; readonly conflict: boolean };
        expect(firstWrite.conflict).toBe(false);
        const blindOverwrite = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "writeNotes",
            machineId: mac.id,
            content: "# Mac\n- wiped",
          }),
        );
        expect(Result.isFailure(blindOverwrite)).toBe(true);
        const remoteNotesMsg = (yield* coordinator.engine.run(personal.threadId, {
          action: "readNotes",
          machineId: mac.id,
        })).message;
        expect(remoteNotesMsg).toMatch(/untrusted/i);
        expect(remoteNotesMsg).toContain("7897");

        // [P3] Explicit unavailable model/provider validation runs BEFORE creating sandbox project/dir.
        const projectsBeforeBadModel = coordinator.projects.size;
        const badSandboxModel = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            requestId: "sandbox-bad-model",
            workerName: "no-leak-sandbox",
            providerInstanceId: "codex",
            model: "missing-model-999",
            text: "Should not create sandbox dir",
          }),
        );
        expect(Result.isFailure(badSandboxModel)).toBe(true);
        expect(coordinator.projects.size).toBe(projectsBeforeBadModel);
        const workerDirExists = yield* Effect.promise(async () => {
          try {
            const entries = await NodeFSP.readdir(
              NodePath.join(coordinator.serverConfig.baseDir, "pavra-workers"),
            );
            return entries.length > 0;
          } catch {
            return false;
          }
        });
        expect(workerDirExists).toBe(false);

        // [P3] workerName NFC normalization, invisible/tag-char rejection, and codepoint-safe truncation.
        for (const badName of ["bad\u2060name", "bad\u180Ename", "bad\u{E0001}name", "a\u200Bb"]) {
          expect(
            Result.isFailure(
              yield* Effect.result(
                coordinator.engine.run(personal.threadId, {
                  action: "dispatch",
                  machineId: coordinatorNetwork.id,
                  requestId: `bad-name-${encodeURIComponent(badName)}`,
                  workerName: badName,
                  text: "Invalid worker name",
                }),
              ),
            ),
          ).toBe(true);
        }
        const nfdRes = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            requestId: "nfd-worker-1",
            workerName: "cafe\u0301",
            text: "NFD check",
          })).message,
        ) as { readonly workerName: string; readonly taskId: string };
        expect(nfdRes.workerName).toBe("caf\u00e9");
        // Duplicate NFC name deduplicates case-insensitively.
        const nfcDup = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            requestId: "nfd-worker-2",
            workerName: "CAF\u00c9",
            text: "Duplicate NFC check",
          })).message,
        ) as { readonly workerName: string };
        expect(nfcDup.workerName).toBe("CAF\u00c9-2");
        // Codepoint-safe truncation when auto-suffixing a max-length emoji name (no broken surrogate pairs!).
        const emojiBase = "🚀".repeat(24);
        const emoji1 = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            requestId: "emoji-worker-1",
            workerName: emojiBase,
            text: "Emoji 1",
          })).message,
        ) as { readonly workerName: string };
        const emoji2 = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            requestId: "emoji-worker-2",
            workerName: emojiBase,
            text: "Emoji 2",
          })).message,
        ) as { readonly workerName: string };
        expect(emoji1.workerName).toBe(emojiBase);
        expect(emoji2.workerName.length).toBeLessThanOrEqual(48);
        expect(emoji2.workerName.endsWith("-2")).toBe(true);
        expect(emoji2.workerName.isWellFormed()).toBe(true);

        // [P3] Preserves leading indentation in verbatimUserExcerpt, constraints, and acceptance.
        const indentRes = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            requestId: "indent-preserve-1",
            workerName: "indent-bot",
            text: "Keep indentation",
            verbatimUserExcerpt: "    def foo():\n        return 1",
            constraints: ["    keep-4-space-indent"],
            acceptance: ["  two-space-prefix"],
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };
        yield* coordinator.engine.tick;
        const indentLaunch = coordinator.launchedWorkers.find(
          (w) => w.threadId === indentRes.threadId,
        )!;
        expect(indentLaunch.initialMessageText).toContain("    def foo():\n        return 1");
        expect(indentLaunch.initialMessageText).toContain("-     keep-4-space-indent");
        expect(indentLaunch.initialMessageText).toContain("-   two-space-prefix");

        // [P3] Duplicate requestId with conflicting payload is rejected on localDirectDispatch.
        const conflictingDup = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            requestId: "indent-preserve-1",
            workerName: "indent-bot",
            text: "DIFFERENT PAYLOAD",
          }),
        );
        expect(Result.isFailure(conflictingDup)).toBe(true);

        // [P1-3] notify with optional projectId & workerName dispatches a project worker.
        const routineProjectNotify = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: mac.id,
            projectId: macProjId,
            workerName: "nightly-mac",
            requestId: "routine-proj-notify-1",
            text: "Check repo status",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        yield* member.engine.tick;
        const routineWorker = member.launchedWorkers.find(
          (w) => w.pavraWorker?.taskId === routineProjectNotify.taskId,
        )!;
        expect(routineWorker.projectId).toBe(macProjId);
        expect(routineWorker.pavraWorker?.kind).toBe("project");
        expect(routineWorker.pavraWorker?.workerName).toBe("nightly-mac");

        // [P2-6] pendingAttention: auth_refresh & dynamic_tool_call map to "input" (not "approval"),
        // AND `send` is refused while worker is waiting!
        const routineThread = member.threads.get(routineWorker.threadId)!;
        routineThread.runs[0] = { ...routineThread.runs[0]!, status: "waiting" };
        routineThread.pendingRuntimeRequest = {
          id: RuntimeRequestId.make("req-auth-1"),
          kind: "auth_refresh",
          createdAt: DateTime.makeUnsafe("2026-12-20T00:01:00.000Z"),
        };
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        expect(
          decodeDetails(
            yield* coordinator.engine.details(personal.threadId, routineProjectNotify.taskId),
          ),
        ).toMatchObject({ status: "waiting", pendingAttention: "input" });

        routineThread.pendingRuntimeRequest = {
          id: RuntimeRequestId.make("req-dyn-1"),
          kind: "dynamic_tool_call",
          createdAt: DateTime.makeUnsafe("2026-12-20T00:01:10.000Z"),
        };
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        expect(
          decodeDetails(
            yield* coordinator.engine.details(personal.threadId, routineProjectNotify.taskId),
          ),
        ).toMatchObject({ status: "waiting", pendingAttention: "input" });

        // Refuses `send` while waiting on approval/input!
        const sendWhileWaiting = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "send",
            taskId: routineProjectNotify.taskId,
            requestId: "send-while-waiting-1",
            text: "Should be refused while waiting",
          }),
        );
        expect(Result.isFailure(sendWhileWaiting)).toBe(true);

        // Complete the worker with a deliverable so we can test [P2-5] clearing stale result/deliveries on `send`
        // AND [P1-4] generation-fenced stale-reply drop on remote follow-up!
        const outDir = NodePath.join(
          macRepoDir,
          PAVRA_OUTPUT_DIR_NAME,
          routineProjectNotify.taskId,
        );
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(outDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(outDir, "old.txt"), "stale deliverable", "utf8");
        });
        routineThread.pendingRuntimeRequest = null;
        routineThread.runs[0] = { ...routineThread.runs[0]!, status: "completed" };
        routineThread.messages.push({
          id: MessageId.make("reply-old-gen0"),
          threadId: routineThread.id,
          runId: routineThread.runs[0]!.id,
          nodeId: null,
          role: "assistant",
          text: "Old gen-0 report",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: DateTime.makeUnsafe("2026-12-20T00:02:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-20T00:02:00.000Z"),
        });
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        const gen0Completed = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, routineProjectNotify.taskId),
        );
        expect(gen0Completed.status).toBe("completed");
        expect(gen0Completed.result).toContain("Old gen-0 report");
        expect(gen0Completed.deliveries).toHaveLength(1);

        // Intercept member peerSender to inject a stale gen-0 terminal `completed` reply on `directStatus`
        // while the follow-up (`runGeneration: 1`) is queued/running!
        let injectStaleGen0StatusOnce = true;
        coordinator.setPeerSender((_peer, body) =>
          Effect.gen(function* () {
            const parsed = decodeJson(body) as {
              readonly action: string;
              readonly id?: string;
            };
            if (
              parsed.action === "directStatus" &&
              parsed.id === routineProjectNotify.taskId &&
              injectStaleGen0StatusOnce
            ) {
              injectStaleGen0StatusOnce = false;
              return encodeJson({
                ok: true,
                id: routineProjectNotify.taskId,
                workerName: "nightly-mac",
                kind: "project",
                threadId: routineWorker.threadId,
                projectId: macProjId,
                runGeneration: 0,
                activeRequestKey: routineProjectNotify.taskId,
                status: "completed",
                result: "STALE GEN-0 TERMINAL REPLY",
              });
            }
            return yield* member.engine.receive(body);
          }),
        );

        // [P2-5] Queue follow-up -> stale result & deliveries cleared immediately!
        yield* coordinator.engine.run(personal.threadId, {
          action: "send",
          taskId: routineProjectNotify.taskId,
          requestId: "followup-gen1",
          text: "Start generation 1 work",
        });
        const afterSendDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, routineProjectNotify.taskId),
        );
        expect(afterSendDetails.status).toBe("working");
        expect(afterSendDetails.result).toBeNull();
        expect(afterSendDetails.deliveries).toBeUndefined();
        expect(afterSendDetails.pendingAttention).toBeUndefined();

        // Tick 1 delivers `directSend` (advances member to generation 1); Tick 2 runs `directStatus`
        // which returns our forged stale gen-0 terminal `completed` reply -> MUST BE DROPPED!
        yield* coordinator.engine.tick;
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        expect(injectStaleGen0StatusOnce).toBe(false);
        const afterStaleReply = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, routineProjectNotify.taskId),
        );
        expect(afterStaleReply.status).toBe("working");
        expect(afterStaleReply.result).toBeNull();

        // [P2-6] Cancel interrupts ALL active/queued runs on the worker thread (initial + follow-ups).
        const run0 = routineThread.runs[0]!;
        const run1 = routineThread.runs[1]!;
        routineThread.runs[0] = { ...run0, status: "running" };
        routineThread.runs[1] = { ...run1, status: "queued" };
        member.interruptedRunIds.length = 0;
        yield* coordinator.engine.run(personal.threadId, {
          action: "cancel",
          taskId: routineProjectNotify.taskId,
        });
        yield* coordinator.engine.tick;
        yield* member.engine.tick;
        expect(member.interruptedRunIds).toEqual(expect.arrayContaining([run0.id, run1.id]));

        // [P2-10] Permanent peer failure (`invalid_request`) during `sync` settles to "failed" cleanly instead of retrying forever.
        const permFailStart = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: mac.id,
            requestId: "perm-fail-peer-1",
            workerName: "perm-fail-worker",
            text: "Will fail permanently on subsequent sync",
          })).message,
        ) as { readonly taskId: string };
        let peerCallsOnPermFail = 0;
        coordinator.setPeerSender(() => {
          peerCallsOnPermFail += 1;
          return Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Unknown direct worker on target host.",
            }),
          );
        });
        yield* coordinator.engine.tick;
        const permFailDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, permFailStart.taskId),
        );
        expect(permFailDetails.status).toBe("failed");
        expect(permFailDetails.result).toContain("Unknown direct worker on target host.");
        const callsAfterSettle = peerCallsOnPermFail;
        // Subsequent ticks do NOT retry the permanently failed task.
        yield* coordinator.engine.tick;
        expect(peerCallsOnPermFail).toBe(callsAfterSettle);

        // [P3] Partial launch failure on localDirectDispatch fails cleanly, cleans up orphaned sandbox project/dir,
        // and leaves zero orphaned ledger records behind.
        coordinator.setPeerSender((_peer, body) => member.engine.receive(body));
        const ledgerWorkersBeforeLaunchFail =
          (
            (yield* coordinator.readRawLedger()) as {
              readonly directWorkers?: ReadonlyArray<unknown>;
            }
          ).directWorkers?.length ?? 0;
        const deletedBeforeLaunchFail = coordinator.deletedProjects.length;
        failNextCoordinatorLaunch = true;
        const launchFailOutcome = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            requestId: "perm-launch-fail-1",
            workerName: "launch-fail-sandbox",
            text: "Will fail on ThreadLaunchService.launch",
          }),
        );
        expect(Result.isFailure(launchFailOutcome)).toBe(true);
        expect(coordinator.deletedProjects.length).toBeGreaterThan(deletedBeforeLaunchFail);
        const ledgerWorkersAfterLaunchFail =
          (
            (yield* coordinator.readRawLedger()) as {
              readonly directWorkers?: ReadonlyArray<unknown>;
            }
          ).directWorkers?.length ?? 0;
        expect(ledgerWorkersAfterLaunchFail).toBe(ledgerWorkersBeforeLaunchFail);

        // [P1-3] Pruning settled routine sandbox workers caps ledger records at 32 and deletes pruned sandbox projects/dirs.
        const deletedBeforePrune = coordinator.deletedProjects.length;
        const routineTaskIds: string[] = [];
        for (let i = 0; i < 35; i += 1) {
          const reqId = `routine-test:${i}`;
          const res = decodeJson(
            (yield* coordinator.engine.run(personal.threadId, {
              action: "notify",
              machineId: coordinatorNetwork.id,
              requestId: reqId,
              text: `Routine sandbox run #${i}`,
              routine: true,
            })).message,
          ) as { readonly taskId: string };
          routineTaskIds.push(res.taskId);
          yield* coordinator.engine.tick;
          const workerThreadId = ThreadId.make(`pavra-worker-${res.taskId}`);
          const thread = coordinator.threads.get(workerThreadId)!;
          thread.runs[0] = { ...thread.runs[0]!, status: "completed" };
          thread.messages.push({
            id: MessageId.make(`reply-routine-${i}`),
            threadId: thread.id,
            runId: thread.runs[0]!.id,
            nodeId: null,
            role: "assistant",
            text: `Done #${i}`,
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: DateTime.makeUnsafe("2026-12-20T00:10:00.000Z"),
            updatedAt: DateTime.makeUnsafe("2026-12-20T00:10:00.000Z"),
          });
          yield* coordinator.engine.tick;
        }
        const rawLedger = (yield* coordinator.readRawLedger()) as {
          readonly directWorkers: ReadonlyArray<{
            readonly id: string;
            readonly routine?: boolean;
          }>;
        };
        const remainingRoutineWorkers = rawLedger.directWorkers.filter((w) => w.routine === true);
        expect(remainingRoutineWorkers.length).toBeLessThanOrEqual(32);
        expect(coordinator.deletedProjects.length - deletedBeforePrune).toBeGreaterThanOrEqual(3);
      }),
    ),
);

it.effect(
  "enforces Phase 1 re-review invariants: generation adoption & concurrent sends, transient capacity/decode retries, routine-only updatedAt pruning, non-blocking/dynamic runtime requests, sandbox limit cleanup, and legacy r11 capability & projectId gating",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkProjId = ProjectId.make("proj-spark-recheck");
        const macProjId = ProjectId.make("proj-mac-recheck");
        const macSecret = "aa".repeat(32);
        const r11Secret = "bb".repeat(32);

        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          coordinatorGrantsV2: true,
          projects: [sparkProjId],
          members: [
            { name: "Mac", secretHex: macSecret },
            { name: "LegacyR11", secretHex: r11Secret },
          ],
        });
        const mac = coordinatorNetwork.members[0]!;
        const r11 = coordinatorNetwork.members[1]!;
        const macNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          coordinatorDigest: "cc".repeat(32),
          projects: [macProjId],
        });

        const member = yield* makeHarness({
          network: macNetwork,
          supervisorBinding: null,
          projects: [{ id: macProjId, title: "Mac Repo", deletedAt: null, archivedAt: null }],
        });

        // Simulated legacy r11 member: only understands notify/status/cancel; rejects 2-tier actions.
        const r11Tasks = new Map<string, { readonly id: string; readonly text: string }>();
        let r11NotifyCount = 0;
        let r11Mode: "live" | "offline" = "live";
        const r11Handler = (body: string): Effect.Effect<string, OrchestratorMcpFailure> =>
          Effect.gen(function* () {
            if (r11Mode === "offline") {
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Target machine is offline or unreachable.",
              });
            }
            const req = decodeJson(body) as {
              readonly action: string;
              readonly id?: string;
              readonly text?: string;
            };
            if (req.action === "notify" && req.id && req.text) {
              r11NotifyCount += 1;
              r11Tasks.set(req.id, { id: req.id, text: req.text });
              return encodeJson({ id: req.id, status: "received" });
            }
            if (req.action === "status" && req.id) {
              return encodeJson({ id: req.id, status: "completed", result: "Legacy r11 done" });
            }
            if (req.action === "cancel" && req.id) {
              return encodeJson({ id: req.id, status: "cancelled" });
            }
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Pavra could not forward this request.",
            });
          });

        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [{ id: sparkProjId, title: "Spark Repo", deletedAt: null, archivedAt: null }],
          peerSender: (peer, body) =>
            peer.id === mac.id ? member.engine.receive(body) : r11Handler(body),
        });
        const personal = coordinator.personalBinding!;

        // 1. [P3-13] `machines` reflects actual peer capabilities (true for coordinator & 2-tier Mac, false for legacy r11).
        const machinesList = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, { action: "machines" })).message,
        );
        expect(machinesList).toEqual([
          {
            machineId: coordinatorNetwork.id,
            name: "Spark",
            role: "coordinator",
            isLocal: true,
            reachable: true,
            directWorkers: true,
            machineNotes: true,
            probe: true,
          },
          {
            machineId: mac.id,
            name: "Mac",
            role: "member",
            isLocal: false,
            reachable: true,
            directWorkers: true,
            machineNotes: true,
            probe: true,
          },
          {
            machineId: r11.id,
            name: "LegacyR11",
            role: "member",
            isLocal: false,
            reachable: true,
            directWorkers: false,
            machineNotes: false,
            probe: false,
          },
        ]);

        // 2. [P3-17] Routine with explicit projectId targeting legacy r11 fails explicitly (both online and after offline queue),
        //    while non-project notify routines continue working with r11!
        const r11ProjectRoutineOnline = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: r11.id,
            projectId: ProjectId.make("proj-r11-ignored"),
            requestId: "r11-proj-online",
            text: "Must fail explicitly on r11",
            routine: true,
          }),
        );
        expect(Result.isFailure(r11ProjectRoutineOnline)).toBe(true);
        if (Result.isFailure(r11ProjectRoutineOnline)) {
          expect(r11ProjectRoutineOnline.failure.message).toContain("directWorkers");
        }
        expect(r11NotifyCount).toBe(0);

        // Offline-queued projectId routine targeting r11 settles permanently to failed once r11 reconnects (never sends notify!).
        const offlineCoord = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [{ id: sparkProjId, title: "Spark Repo", deletedAt: null, archivedAt: null }],
          peerSender: (peer, body) =>
            peer.id === mac.id ? member.engine.receive(body) : r11Handler(body),
        });
        const offlinePersonal = offlineCoord.personalBinding!;
        r11Mode = "offline";
        const queuedR11Proj = decodeJson(
          (yield* offlineCoord.engine.run(offlinePersonal.threadId, {
            action: "notify",
            machineId: r11.id,
            projectId: ProjectId.make("proj-r11-offline"),
            requestId: "r11-proj-offline",
            text: "Queued while r11 offline",
            routine: true,
          })).message,
        ) as { readonly taskId: string };
        yield* offlineCoord.engine.tick; // r11 offline -> stays pending
        expect(
          decodeDetails(
            yield* offlineCoord.engine.details(offlinePersonal.threadId, queuedR11Proj.taskId),
          ).status,
        ).toBe("pending");
        r11Mode = "live";
        yield* offlineCoord.engine.tick; // r11 online -> probes & fails explicitly without sending notify
        const r11ProjFailed = decodeDetails(
          yield* offlineCoord.engine.details(offlinePersonal.threadId, queuedR11Proj.taskId),
        );
        expect(r11ProjFailed.status).toBe("failed");
        expect(r11ProjFailed.result).toContain("directWorkers");
        expect(r11NotifyCount).toBe(0);

        // Non-project notify routine STILL works cleanly with legacy r11!
        const r11PlainRoutine = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: r11.id,
            requestId: "r11-plain-routine",
            text: "Plain r11 routine",
            routine: true,
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick; // sends notify -> received
        yield* coordinator.engine.tick; // polls status -> completed
        expect(r11NotifyCount).toBe(1);
        const r11PlainDone = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, r11PlainRoutine.taskId),
        );
        expect(r11PlainDone.status).toBe("completed");
        expect(r11PlainDone.result).toBe("Legacy r11 done");

        // 3. [P3-14] Non-blocking (`blocking: false`) and non-user-facing (`dynamic_tool_call`)
        //    runtime requests do NOT mark worker waiting or block `send`.
        const attnTask = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: mac.id,
            requestId: "attn-nonblocking-1",
            workerName: "attn-worker",
            projectId: macProjId,
            text: "Check non-blocking runtime requests",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };
        const attnThread = member.threads.get(attnTask.threadId)!;
        attnThread.runs[0] = { ...attnThread.runs[0]!, status: "running" };
        attnThread.pendingRuntimeRequest = {
          id: RuntimeRequestId.make("req-nonblocking"),
          kind: "user_input",
          blocking: false,
          createdAt: DateTime.makeUnsafe("2026-12-20T00:00:00.000Z"),
        };
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        const afterNonBlocking = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, attnTask.taskId),
        );
        expect(afterNonBlocking.status).toBe("working");
        expect(afterNonBlocking.pendingAttention).toBeUndefined();

        attnThread.pendingRuntimeRequest = {
          id: RuntimeRequestId.make("req-dyn-tool"),
          kind: "dynamic_tool_call",
          blocking: true,
          createdAt: DateTime.makeUnsafe("2026-12-20T00:00:05.000Z"),
        };
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        const afterDynamicTool = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, attnTask.taskId),
        );
        expect(afterDynamicTool.status).toBe("working");
        expect(afterDynamicTool.pendingAttention).toBeUndefined();

        // `send` succeeds while only a dynamic_tool_call / non-blocking request is present!
        const sendNotBlocked = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "send",
            taskId: attnTask.taskId,
            requestId: "send-past-dyn-1",
            text: "Follow up while dynamic tool call active",
          }),
        );
        expect(Result.isSuccess(sendNotBlocked)).toBe(true);
        attnThread.pendingRuntimeRequest = null;

        // 4. [P1-D] Generation fencing:
        //    (a) Lost `directSend` response recovered by polling N+1 (adopts newer generation & key; no deadlock!),
        //    (b) Stale gen N reply dropped after gen N+1,
        //    (c) Concurrent out-of-order `send` commits never move `activeGeneration` backwards.
        const fenceTask = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: mac.id,
            requestId: "fence-adopt-1",
            workerName: "fence-worker",
            projectId: macProjId,
            text: "Initial generation 0 work",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };

        // Drop the `directSend` reply AFTER member commits generation 1!
        let dropNextDirectSendReply = true;
        coordinator.setPeerSender((peer, body) => {
          if (peer.id !== mac.id) return r11Handler(body);
          const parsed = decodeJson(body) as { readonly action: string };
          if (parsed.action === "directSend" && dropNextDirectSendReply) {
            dropNextDirectSendReply = false;
            return member.engine.receive(body).pipe(
              Effect.andThen(
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Network timeout after member committed gen 1",
                  }),
                ),
              ),
            );
          }
          return member.engine.receive(body);
        });
        const lostSendOutcome = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "send",
            taskId: fenceTask.taskId,
            requestId: "fence-gen1",
            text: "Follow-up gen 1 whose response times out",
          }),
        );
        expect(Result.isFailure(lostSendOutcome)).toBe(true);

        // Complete gen 1 on member; coordinator still thinks activeGeneration === 0!
        const fenceThread = member.threads.get(fenceTask.threadId)!;
        const gen1Key = taskKey("direct-send", fenceTask.taskId, "fence-gen1");
        member.setRunStatus(fenceTask.threadId, gen1Key, "completed", "Gen 1 adopted cleanly");
        yield* member.engine.tick;
        // Coordinator polls `directStatus`, receives runGeneration: 1 > activeGeneration: 0 -> ADOPTS gen 1!
        yield* coordinator.engine.tick;
        const adoptedDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, fenceTask.taskId),
        );
        expect(adoptedDetails.status).toBe("completed");
        expect(adoptedDetails.result).toBe("Gen 1 adopted cleanly");
        expect(fenceThread.runs.length).toBeGreaterThanOrEqual(2);

        // Concurrent coordinator sends are serialized per `workerId` so gen 2 commits cleanly before
        // gen 3 dispatches and commits (activeGeneration = 3), never regressing backwards!
        const releaseGen2 = yield* Deferred.make<void>();
        const gen2AtMember = yield* Deferred.make<void>();
        const gen3Key = taskKey("direct-send", fenceTask.taskId, "fence-gen3");
        let gen3SentToPeer = false;
        coordinator.setPeerSender((peer, body) => {
          if (peer.id !== mac.id) return r11Handler(body);
          const parsed = decodeJson(body) as {
            readonly action: string;
            readonly requestId?: string;
          };
          if (parsed.action === "directSend" && parsed.requestId === "fence-gen2") {
            return member.engine.receive(body).pipe(
              Effect.tap(() => Deferred.succeed(gen2AtMember, undefined)),
              Effect.tap(() => Deferred.await(releaseGen2)),
            );
          }
          if (parsed.action === "directSend" && parsed.requestId === "fence-gen3") {
            gen3SentToPeer = true;
          }
          return member.engine.receive(body);
        });
        const gen2Fiber = yield* coordinator.engine
          .run(personal.threadId, {
            action: "send",
            taskId: fenceTask.taskId,
            requestId: "fence-gen2",
            text: "Gen 2 delayed response",
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(gen2AtMember);
        // Submit Gen 3 concurrently -> MUST wait for Gen 2 under the per-worker lock!
        const gen3Fiber = yield* coordinator.engine
          .run(personal.threadId, {
            action: "send",
            taskId: fenceTask.taskId,
            requestId: "fence-gen3",
            text: "Gen 3 serialized follow-up",
          })
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(gen3SentToPeer).toBe(false);
        // Release Gen 2 -> commits gen 2, then Gen 3 dispatches and commits gen 3!
        yield* Deferred.succeed(releaseGen2, undefined);
        yield* Fiber.join(gen2Fiber);
        yield* Fiber.join(gen3Fiber);
        expect(gen3SentToPeer).toBe(true);

        const ledgerAfterObo = (yield* coordinator.readRawLedger()) as {
          readonly outbox: ReadonlyArray<{
            readonly id: string;
            readonly activeGeneration?: number;
            readonly activeRequestKey?: string;
          }>;
        };
        const fenceOutbox = ledgerAfterObo.outbox.find((row) => row.id === fenceTask.taskId)!;
        expect(fenceOutbox.activeGeneration).toBe(3);
        expect(fenceOutbox.activeRequestKey).toBe(gen3Key);

        // Stale gen 2 terminal reply injected after gen 3 committed MUST still be dropped!
        let injectedStaleGen2 = false;
        coordinator.setPeerSender((peer, body) => {
          if (peer.id !== mac.id) return r11Handler(body);
          const parsed = decodeJson(body) as { readonly action: string; readonly id?: string };
          if (
            parsed.action === "directStatus" &&
            parsed.id === fenceTask.taskId &&
            !injectedStaleGen2
          ) {
            injectedStaleGen2 = true;
            return Effect.succeed(
              encodeJson({
                ok: true,
                id: fenceTask.taskId,
                workerName: "fence-worker",
                kind: "project",
                threadId: fenceTask.threadId,
                projectId: macProjId,
                runGeneration: 2,
                activeRequestKey: taskKey("direct-send", fenceTask.taskId, "fence-gen2"),
                status: "completed",
                result: "STALE GEN 2 REPLY",
              }),
            );
          }
          return member.engine.receive(body);
        });
        yield* coordinator.engine.tick;
        expect(injectedStaleGen2).toBe(true);
        const afterStaleGen2 = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, fenceTask.taskId),
        );
        expect(afterStaleGen2.status).toBe("working");
        expect(afterStaleGen2.result).toBeNull();

        // 5. [P2-1] Capacity errors & malformed decode errors stay transient (retryable),
        //    while unambiguous permanent rejections settle permanently.
        const retryableCases = [
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Pavra worker limit reached on this machine.",
          }),
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "The supervisor is at capacity.",
          }),
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Target machine is busy; rate limit active.",
          }),
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Pavra could not forward this request.",
          }),
        ] as const;

        const transientNotify = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: mac.id,
            requestId: "transient-retry-1",
            text: "Must survive capacity & malformed replies",
            routine: true,
          })).message,
        ) as { readonly taskId: string };

        for (const err of retryableCases) {
          coordinator.setPeerSender(() => Effect.fail(err));
          yield* coordinator.engine.tick;
          expect(
            decodeDetails(
              yield* coordinator.engine.details(personal.threadId, transientNotify.taskId),
            ).status,
          ).toBe("pending");
        }
        // Single malformed/unparseable reply decode error also stays transient!
        coordinator.setPeerSender(() => Effect.succeed("{not valid json"));
        yield* coordinator.engine.tick;
        expect(
          decodeDetails(
            yield* coordinator.engine.details(personal.threadId, transientNotify.taskId),
          ).status,
        ).toBe("pending");

        // Also verify malformed decode error on a direct worker poll stays transient and recovers!
        coordinator.setPeerSender((peer, body) => {
          if (peer.id !== mac.id) return r11Handler(body);
          const parsed = decodeJson(body) as { readonly action: string; readonly id?: string };
          if (parsed.action === "directStatus" && parsed.id === fenceTask.taskId) {
            return Effect.succeed("<<<CORRUPT>>>");
          }
          return member.engine.receive(body);
        });
        yield* coordinator.engine.tick;
        expect(
          decodeDetails(yield* coordinator.engine.details(personal.threadId, fenceTask.taskId))
            .status,
        ).toBe("working");

        // Restore live peer -> queued transient routine succeeds!
        coordinator.setPeerSender((peer, body) =>
          peer.id === mac.id ? member.engine.receive(body) : r11Handler(body),
        );
        yield* coordinator.engine.tick;
        expect(
          decodeDetails(
            yield* coordinator.engine.details(personal.threadId, transientNotify.taskId),
          ).status,
        ).toBe("working");

        // Unambiguous permanent peer rejection (unauthorized project) settles permanently to failed.
        const permRejectNotify = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: mac.id,
            requestId: "perm-reject-unauth-1",
            text: "Unauthorized project",
            routine: true,
          })).message,
        ) as { readonly taskId: string };
        coordinator.setPeerSender(() =>
          Effect.fail(
            new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "That project is not authorized for Pavra tasks on this machine.",
            }),
          ),
        );
        yield* coordinator.engine.tick;
        const permRejectDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, permRejectNotify.taskId),
        );
        expect(permRejectDetails.status).toBe("failed");
        expect(permRejectDetails.result).toContain("not authorized");

        // 6. [P2-2] `pruneSettledDirectWorkers` NEVER deletes user-dispatched workers (>128 preserved),
        //    and prunes routine workers strictly oldest-by-`updatedAt` (not array position).
        const makeRecord = (
          index: number,
          origin: "user" | "routine",
          updatedAt: string,
        ): DirectWorkerRecord => {
          const id = taskKey(`prune-${origin}-${index}`);
          return {
            id,
            workerName: `${origin}-${index}`,
            threadId: ThreadId.make(`pavra-worker-${id}`),
            projectId: ProjectId.make(`pavra-worker-${id}`),
            kind: "sandbox",
            text: `Task ${index}`,
            origin,
            ...(origin === "routine" ? { routine: true as const } : {}),
            status: "completed",
            activeRequestKey: taskKey("direct-start", id),
            started: true,
            updatedAt,
          };
        };
        const userWorkers = Array.from({ length: 135 }, (_, i) =>
          makeRecord(
            i,
            "user",
            `2026-12-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
          ),
        );
        // Routine worker #0 is at array index 0, but was resumed MOST RECENTLY (2026-12-20)!
        // Routine workers #1, #2, #3 have older updatedAt timestamps and MUST be pruned first.
        const routineWorkers = [
          makeRecord(0, "routine", "2026-12-20T12:00:00.000Z"),
          ...Array.from({ length: 34 }, (_, idx) => {
            const n = idx + 1;
            return makeRecord(
              n,
              "routine",
              `2026-12-02T00:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000Z`,
            );
          }),
        ];
        const pruneRes = pruneSettledDirectWorkers([...userWorkers, ...routineWorkers]);
        expect(pruneRes.pruned).toHaveLength(3);
        expect(pruneRes.pruned.every((row) => row.origin === "routine")).toBe(true);
        // All 135 user workers are 100% preserved!
        expect(pruneRes.kept.filter((row) => row.origin === "user")).toHaveLength(135);
        // Routine worker #0 (index 0, newest updatedAt) is KEPT; #1, #2, #3 (oldest updatedAt) are PRUNED!
        expect(pruneRes.kept.some((row) => row.workerName === "routine-0")).toBe(true);
        expect(pruneRes.pruned.map((row) => row.workerName)).toEqual([
          "routine-1",
          "routine-2",
          "routine-3",
        ]);

        // 7. [P3-15] Second worker-limit check failing after sandbox project/folder creation cleans up immediately.
        const raceGateEntered = yield* Deferred.make<void>();
        const releaseRaceGate = yield* Deferred.make<void>();
        let gateNextSandboxGet = false;
        const limitCoord = yield* makeHarness({
          network: buildNetwork({ role: "coordinator", name: "LimitSpark", members: [] }),
          onGetProject: () =>
            Effect.suspend(() => {
              if (!gateNextSandboxGet) return Effect.void;
              gateNextSandboxGet = false;
              return Deferred.succeed(raceGateEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseRaceGate)),
              );
            }),
        });
        const limitPersonal = limitCoord.personalBinding!;
        // Fill 7 of 8 active worker slots first.
        for (let slot = 0; slot < 7; slot += 1) {
          yield* limitCoord.engine.run(limitPersonal.threadId, {
            action: "dispatch",
            machineId: limitCoord.personalBinding
              ? buildNetwork({ role: "coordinator", name: "LimitSpark", members: [] }).id
              : "",
            requestId: `slot-${slot}`,
            workerName: `slot-${slot}`,
            text: `Active slot ${slot}`,
          });
        }
        const limitMachineId = buildNetwork({
          role: "coordinator",
          name: "LimitSpark",
          members: [],
        }).id;
        // Dispatch #8 passes preCheck and pauses inside prepareSandboxProject (after preCheck);
        // while paused, dispatch #9 claims the 8th slot -> #8 creates its sandbox, hits the second
        // worker-limit check, fails, and cleans up its newly created sandbox project & folder!
        gateNextSandboxGet = true;
        const racingFiber = yield* limitCoord.engine
          .run(limitPersonal.threadId, {
            action: "dispatch",
            machineId: limitMachineId,
            requestId: "slot-race-loser",
            workerName: "race-loser",
            text: "Will lose the 8th slot race",
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Deferred.await(raceGateEntered);
        // Winner fills the 8th active slot cleanly.
        yield* limitCoord.engine.run(limitPersonal.threadId, {
          action: "dispatch",
          machineId: limitMachineId,
          requestId: "slot-race-winner",
          workerName: "race-winner",
          text: "Wins the 8th slot",
        });
        const deletedBeforeRaceLoss = limitCoord.deletedProjects.length;
        yield* Deferred.succeed(releaseRaceGate, undefined);
        const loserOutcome = yield* Fiber.join(racingFiber);
        expect(Result.isFailure(loserOutcome)).toBe(true);
        // Sandbox created by the loser was immediately cleaned up!
        expect(limitCoord.deletedProjects.length).toBe(deletedBeforeRaceLoss + 1);
      }),
    ),
);

it.effect(
  "enforces Phase 1 sign-off fixes: lost directSend after returned, structured member notify permanent errors vs capacity retries, machines reachable flag, r11 rollback cache invalidation + cancel, concurrent same-requestId sandbox safety, and cleaned historical supervisor prompt",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkProjId = ProjectId.make("proj-spark-signoff");
        const macProjId = ProjectId.make("proj-mac-signoff");
        const archivedMacProjId = ProjectId.make("proj-mac-archived");
        const revokedMacProjId = ProjectId.make("proj-mac-revoked");
        const macSecret = "21".repeat(32);
        const offlineSecret = "22".repeat(32);
        const rollbackSecret = "23".repeat(32);

        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          coordinatorGrantsV2: true,
          projects: [sparkProjId],
          members: [
            { name: "Mac", secretHex: macSecret },
            { name: "OfflineNode", secretHex: offlineSecret },
            { name: "RollbackNode", secretHex: rollbackSecret },
          ],
        });
        const mac = coordinatorNetwork.members[0]!;
        const offlineNode = coordinatorNetwork.members[1]!;
        const rollbackNode = coordinatorNetwork.members[2]!;

        const macNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          coordinatorDigest: "44".repeat(32),
          projects: [macProjId, archivedMacProjId],
        });
        const rollbackNetwork = buildNetwork({
          role: "member",
          name: "RollbackNode",
          secretHex: rollbackSecret,
          coordinatorDigest: "55".repeat(32),
          projects: [macProjId],
        });

        const member = yield* makeHarness({
          network: macNetwork,
          supervisorBinding: null,
          projects: [
            { id: macProjId, title: "Mac Repo", deletedAt: null, archivedAt: null },
            {
              id: archivedMacProjId,
              title: "Archived Repo",
              deletedAt: null,
              archivedAt: "2026-12-01T00:00:00.000Z",
            },
            { id: revokedMacProjId, title: "Revoked Repo", deletedAt: null, archivedAt: null },
          ],
        });
        const rollbackMember = yield* makeHarness({
          network: rollbackNetwork,
          supervisorBinding: null,
          projects: [{ id: macProjId, title: "Rollback Repo", deletedAt: null, archivedAt: null }],
        });

        // Simulates `relayHost.ts`: any rejected `receive` becomes a generic wire-level error
        // `"Pavra could not forward this request."`, while resolved structured replies pass through!
        const viaRelayHost = (
          effect: Effect.Effect<string, OrchestratorMcpFailure>,
        ): Effect.Effect<string, OrchestratorMcpFailure> =>
          Effect.gen(function* () {
            const outcome = yield* Effect.result(effect);
            if (Result.isSuccess(outcome)) return outcome.success;
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Pavra could not forward this request.",
            });
          });

        let rollbackToR11 = false;
        const rollbackR11Notifies: string[] = [];
        const rollbackR11Cancels: string[] = [];
        const routeRollbackNode = (body: string): Effect.Effect<string, OrchestratorMcpFailure> => {
          if (!rollbackToR11) {
            return viaRelayHost(rollbackMember.engine.receive(body));
          }
          const req = decodeJson(body) as { readonly action: string; readonly id?: string };
          if (req.action === "notify" && req.id) {
            rollbackR11Notifies.push(req.id);
            return Effect.succeed(encodeJson({ id: req.id, status: "received" }));
          }
          if (req.action === "cancel" && req.id) {
            rollbackR11Cancels.push(req.id);
            return Effect.succeed(encodeJson({ id: req.id, status: "cancelled" }));
          }
          return Effect.fail(
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Pavra could not forward this request.",
            }),
          );
        };

        let macPeerOverride:
          | ((body: string) => Effect.Effect<string, OrchestratorMcpFailure> | null)
          | null = null;

        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [{ id: sparkProjId, title: "Spark Repo", deletedAt: null, archivedAt: null }],
          peerSender: (peer, body) => {
            if (peer.id === offlineNode.id) {
              return Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Target machine is offline or unreachable.",
                }),
              );
            }
            if (peer.id === rollbackNode.id) {
              return routeRollbackNode(body);
            }
            const custom = macPeerOverride?.(body);
            if (custom !== null && custom !== undefined) return custom;
            return viaRelayHost(member.engine.receive(body));
          },
        });
        const personal = coordinator.personalBinding!;

        // 1. [P3-1] `machines` reports `reachable: true` for online hosts and `reachable: false`
        //    for an offline member with no cache (not misleadingly like an online legacy r11 host).
        const machinesList = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, { action: "machines" })).message,
        );
        expect(machinesList).toEqual([
          {
            machineId: coordinatorNetwork.id,
            name: "Spark",
            role: "coordinator",
            isLocal: true,
            reachable: true,
            directWorkers: true,
            machineNotes: true,
            probe: true,
          },
          {
            machineId: mac.id,
            name: "Mac",
            role: "member",
            isLocal: false,
            reachable: true,
            directWorkers: true,
            machineNotes: true,
            probe: true,
          },
          {
            machineId: offlineNode.id,
            name: "OfflineNode",
            role: "member",
            isLocal: false,
            reachable: false,
            directWorkers: false,
            machineNotes: false,
            probe: false,
          },
          {
            machineId: rollbackNode.id,
            name: "RollbackNode",
            role: "member",
            isLocal: false,
            reachable: true,
            directWorkers: true,
            machineNotes: true,
            probe: true,
          },
        ]);

        // 2. [P3-2] Rollback to r11 within 60s capability cache window:
        //    RollbackNode was just cached as `directWorkers: true` by `machines` above.
        //    Now it rolls back to r11 -> routine with explicit projectId hits r11 -> coordinator
        //    fails the task, invalidates capability cache, and sends best-effort `cancel`!
        rollbackToR11 = true;
        const rollbackRoutine1 = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: rollbackNode.id,
            projectId: macProjId,
            requestId: "rollback-r11-1",
            text: "Routine hitting rolled-back r11 within cache window",
            routine: true,
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        expect(rollbackR11Notifies).toEqual([rollbackRoutine1.taskId]);
        expect(rollbackR11Cancels).toEqual([rollbackRoutine1.taskId]);
        const rollback1Details = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, rollbackRoutine1.taskId),
        );
        expect(rollback1Details.status).toBe("failed");
        expect(rollback1Details.result).toContain("directWorkers");

        // Because the capability cache was invalidated, an immediate second projectId routine
        // (still within 60s!) probes fresh and rejects BEFORE sending `notify` to r11.
        const rollbackRoutine2 = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: rollbackNode.id,
            projectId: macProjId,
            requestId: "rollback-r11-2",
            text: "Second routine must not hit r11",
            routine: true,
          }),
        );
        expect(Result.isFailure(rollbackRoutine2)).toBe(true);
        if (Result.isFailure(rollbackRoutine2)) {
          expect(rollbackRoutine2.failure.message).toContain("directWorkers");
        }
        expect(rollbackR11Notifies).toEqual([rollbackRoutine1.taskId]);

        // 3. [P2-a Test 1] Worker finishes & returns (`returned: true`) -> coordinator sends
        //    follow-up -> member commits gen N+1 while `directSend` reply times out -> `sync`
        //    polls `directStatus`, adopts N+1, and delivers the N+1 result to the assistant!
        const returnedTask = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: mac.id,
            requestId: "p2a-adopt-after-return",
            workerName: "p2a-adopt-worker",
            projectId: macProjId,
            text: "Generation 0 work",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };
        const gen0Key = taskKey("direct-start", returnedTask.taskId);
        member.setRunStatus(returnedTask.threadId, gen0Key, "completed", "Gen 0 finished");
        yield* member.engine.tick;
        yield* coordinator.engine.tick; // polls completed -> updates outbox
        yield* coordinator.engine.tick; // delivers gen 0 to PA & sets returned: true!

        const gen0Notices = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId && m.text.includes(returnedTask.taskId),
        );
        expect(gen0Notices).toHaveLength(1);
        expect(gen0Notices[0]!.text).toContain("Gen 0 finished");
        const returnedLedgerBeforeSend = (yield* coordinator.readRawLedger()) as {
          readonly outbox: ReadonlyArray<{ readonly id: string; readonly returned: boolean }>;
        };
        expect(
          returnedLedgerBeforeSend.outbox.find((row) => row.id === returnedTask.taskId)?.returned,
        ).toBe(true);

        // Also verify mid-flight `sync` seeing settled gen 0 does NOT prematurely clear pendingSendKey!
        const sendReachedMember = yield* Deferred.make<void>();
        const releaseSendTimeout = yield* Deferred.make<void>();
        let interceptAdoptSend = true;
        macPeerOverride = (body) => {
          const parsed = decodeJson(body) as { readonly action: string; readonly id?: string };
          if (
            parsed.action === "directSend" &&
            parsed.id === returnedTask.taskId &&
            interceptAdoptSend
          ) {
            interceptAdoptSend = false;
            return member.engine.receive(body).pipe(
              Effect.tap(() => Deferred.succeed(sendReachedMember, undefined)),
              Effect.tap(() => Deferred.await(releaseSendTimeout)),
              Effect.andThen(
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Timed out waiting for directSend reply after member committed gen 1",
                  }),
                ),
              ),
            );
          }
          return null;
        };

        const sendFiber = yield* coordinator.engine
          .run(personal.threadId, {
            action: "send",
            taskId: returnedTask.taskId,
            requestId: "p2a-followup-1",
            text: "Run generation 1 after return",
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Deferred.await(sendReachedMember);
        yield* Deferred.succeed(releaseSendTimeout, undefined);
        const timedOutSend = yield* Fiber.join(sendFiber);
        expect(Result.isFailure(timedOutSend)).toBe(true);
        macPeerOverride = null;

        // Finish gen 1 on member; coordinator still has returned: true & pendingSendKey persisted!
        const gen1Key = taskKey("direct-send", returnedTask.taskId, "p2a-followup-1");
        member.setRunStatus(returnedTask.threadId, gen1Key, "completed", "Gen 1 delivered!");
        yield* member.engine.tick;

        // Tick 1: `sync` polls `directStatus` despite `returned: true`, adopts gen 1 (`returned: false`, `turnSeq: 1`).
        yield* coordinator.engine.tick;
        const adoptedAfterReturn = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, returnedTask.taskId),
        );
        expect(adoptedAfterReturn.status).toBe("completed");
        expect(adoptedAfterReturn.result).toBe("Gen 1 delivered!");

        // Tick 2: `sync` delivers gen 1 result to the personal assistant and marks `returned: true`!
        yield* coordinator.engine.tick;
        const noticesAfterGen1 = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId && m.text.includes(returnedTask.taskId),
        );
        expect(noticesAfterGen1).toHaveLength(2);
        expect(noticesAfterGen1[1]!.text).toContain("Gen 1 delivered!");

        // 4. [P2-a Test 2] Worker finishes & returns (`returned: true`) -> coordinator sends
        //    follow-up -> request drops BEFORE reaching member (member stays finished at N) ->
        //    `sync` clears `pendingSendKey` cleanly without polling forever or duplicate-notifying N!
        const noticesBeforeDrop = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId && m.text.includes(returnedTask.taskId),
        ).length;
        const dropGateEntered = yield* Deferred.make<void>();
        const releaseDropSend = yield* Deferred.make<void>();
        let dropStatusCountWhileInFlight = 0;
        let statusPollCountAfterDrop = 0;

        // Gate the dropped `directSend` while a mid-flight `tick` runs so we also verify
        // mid-flight polls do NOT prematurely clear `pendingSendKey`.
        macPeerOverride = (body) => {
          const parsed = decodeJson(body) as { readonly action: string; readonly id?: string };
          if (parsed.action === "directSend" && parsed.id === returnedTask.taskId) {
            return Deferred.succeed(dropGateEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseDropSend)),
              Effect.andThen(
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Request dropped before reaching member",
                  }),
                ),
              ),
            );
          }
          if (parsed.action === "directStatus" && parsed.id === returnedTask.taskId) {
            dropStatusCountWhileInFlight += 1;
            return viaRelayHost(member.engine.receive(body));
          }
          return null;
        };

        const droppedFiber = yield* coordinator.engine
          .run(personal.threadId, {
            action: "send",
            taskId: returnedTask.taskId,
            requestId: "p2a-dropped-before-member",
            text: "Dropped before reaching member",
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Deferred.await(dropGateEntered);
        // Mid-flight tick sees settled gen 1, but directSend is still in flight -> keeps pendingSendKey!
        yield* coordinator.engine.tick;
        expect(dropStatusCountWhileInFlight).toBe(1);
        const midFlightRow = (
          (yield* coordinator.readRawLedger()) as {
            readonly outbox: ReadonlyArray<{
              readonly id: string;
              readonly pendingSendKey?: string;
            }>;
          }
        ).outbox.find((row) => row.id === returnedTask.taskId)!;
        expect(midFlightRow.pendingSendKey).toBeDefined();

        // Now finish the dropped directSend (fails with transport error, never reached member).
        yield* Deferred.succeed(releaseDropSend, undefined);
        const droppedOutcome = yield* Fiber.join(droppedFiber);
        expect(Result.isFailure(droppedOutcome)).toBe(true);

        macPeerOverride = (body) => {
          const parsed = decodeJson(body) as { readonly action: string; readonly id?: string };
          if (parsed.action === "directStatus" && parsed.id === returnedTask.taskId) {
            statusPollCountAfterDrop += 1;
            return viaRelayHost(member.engine.receive(body));
          }
          return null;
        };

        // Immediate single tick after drop observes settled gen 1 (< minGen 2), but MUST NOT
        // prematurely clear `pendingSendKey` before the transport-uncertainty window elapses (P2-3)!
        yield* coordinator.engine.tick;
        expect(statusPollCountAfterDrop).toBe(1);
        const stillPendingRow = (
          (yield* coordinator.readRawLedger()) as {
            readonly outbox: ReadonlyArray<{
              readonly id: string;
              readonly returned: boolean;
              readonly pendingSendKey?: string;
            }>;
          }
        ).outbox.find((row) => row.id === returnedTask.taskId)!;
        expect(stillPendingRow.returned).toBe(true);
        expect(stillPendingRow.pendingSendKey).toBeDefined();

        // Once the transport-uncertainty window (120s) elapses, the next tick clears
        // `pendingSendKey` cleanly without polling forever or duplicate-notifying gen 1!
        yield* TestClock.adjust("2 minutes");
        yield* coordinator.engine.tick;
        expect(statusPollCountAfterDrop).toBe(2);
        const clearedRow = (
          (yield* coordinator.readRawLedger()) as {
            readonly outbox: ReadonlyArray<{
              readonly id: string;
              readonly returned: boolean;
              readonly pendingSendKey?: string;
            }>;
          }
        ).outbox.find((row) => row.id === returnedTask.taskId)!;
        expect(clearedRow.returned).toBe(true);
        expect(clearedRow.pendingSendKey).toBeUndefined();

        // Subsequent ticks make ZERO `directStatus` calls (no infinite polling!) and ZERO duplicate notices!
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        expect(statusPollCountAfterDrop).toBe(2);
        const noticesAfterDrop = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId && m.text.includes(returnedTask.taskId),
        ).length;
        expect(noticesAfterDrop).toBe(noticesBeforeDrop);

        // Also verify permanent rejection on `send` after return clears `pendingSendKey` immediately
        // without polling `directStatus` or re-notifying generation N!
        let statusPollCountAfterPermReject = 0;
        macPeerOverride = (body) => {
          const parsed = decodeJson(body) as { readonly action: string; readonly id?: string };
          if (parsed.action === "directSend" && parsed.id === returnedTask.taskId) {
            return Effect.succeed(
              encodeJson({
                ok: false,
                code: "capability_denied",
                message: "Follow-up limit reached for this worker task.",
              }),
            );
          }
          if (parsed.action === "directStatus" && parsed.id === returnedTask.taskId) {
            statusPollCountAfterPermReject += 1;
            return viaRelayHost(member.engine.receive(body));
          }
          return null;
        };
        const permRejectSend = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "send",
            taskId: returnedTask.taskId,
            requestId: "p2a-perm-reject-after-return",
            text: "Rejected permanently before commit",
          }),
        );
        expect(Result.isFailure(permRejectSend)).toBe(true);
        const afterPermRejectRow = (
          (yield* coordinator.readRawLedger()) as {
            readonly outbox: ReadonlyArray<{
              readonly id: string;
              readonly returned: boolean;
              readonly pendingSendKey?: string;
            }>;
          }
        ).outbox.find((row) => row.id === returnedTask.taskId)!;
        expect(afterPermRejectRow.returned).toBe(true);
        expect(afterPermRejectRow.pendingSendKey).toBeUndefined();
        yield* coordinator.engine.tick;
        expect(statusPollCountAfterPermReject).toBe(0);
        expect(
          coordinator.sentMessages.filter(
            (m) => m.threadId === personal.threadId && m.text.includes(returnedTask.taskId),
          ).length,
        ).toBe(noticesBeforeDrop);
        macPeerOverride = null;

        // 5. [P2-b Test 1] Routine targeting a revoked or archived project on a 2-tier member
        //    (even behind `relayHost.ts` error flattening!) returns structured `"failed"` reply
        //    and settles cleanly without infinite retries.
        let revokedNotifyCalls = 0;
        let archivedNotifyCalls = 0;
        const revokedRoutine = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: mac.id,
            projectId: revokedMacProjId,
            requestId: "p2b-revoked-proj",
            text: "Routine targeting revoked project",
            routine: true,
          })).message,
        ) as { readonly taskId: string };
        const archivedRoutine = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: mac.id,
            projectId: archivedMacProjId,
            requestId: "p2b-archived-proj",
            text: "Routine targeting archived project",
            routine: true,
          })).message,
        ) as { readonly taskId: string };

        macPeerOverride = (body) => {
          const parsed = decodeJson(body) as { readonly action: string; readonly id?: string };
          if (parsed.action === "notify" && parsed.id === revokedRoutine.taskId) {
            revokedNotifyCalls += 1;
          }
          if (parsed.action === "notify" && parsed.id === archivedRoutine.taskId) {
            archivedNotifyCalls += 1;
          }
          return viaRelayHost(member.engine.receive(body));
        };

        yield* coordinator.engine.tick;
        const revokedDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, revokedRoutine.taskId),
        );
        expect(revokedDetails.status).toBe("failed");
        expect(revokedDetails.result).toContain("not authorized");
        const archivedDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, archivedRoutine.taskId),
        );
        expect(archivedDetails.status).toBe("failed");
        expect(archivedDetails.result).toContain("active local project");

        // Subsequent ticks do NOT retry either permanently failed routine!
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        expect(revokedNotifyCalls).toBe(1);
        expect(archivedNotifyCalls).toBe(1);
        macPeerOverride = null;

        // 6. [P2-b Test 2] Routine hitting a capacity limit (`worker limit reached`) on a 2-tier
        //    member throws through `relayHost`, stays `pending`, and retries cleanly once capacity frees!
        const activeCapWorkers: Array<{ readonly taskId: string; readonly threadId: ThreadId }> =
          [];
        for (let i = 0; i < 8; i += 1) {
          const res = decodeJson(
            (yield* coordinator.engine.run(personal.threadId, {
              action: "dispatch",
              machineId: mac.id,
              requestId: `p2b-cap-fill-${i}`,
              workerName: `cap-fill-${i}`,
              text: `Fill capacity slot ${i}`,
            })).message,
          ) as { readonly taskId: string; readonly threadId: ThreadId };
          activeCapWorkers.push(res);
        }
        const capacityRoutine = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: mac.id,
            projectId: macProjId,
            requestId: "p2b-cap-routine",
            text: "Must retry past worker limit",
            routine: true,
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        expect(
          decodeDetails(
            yield* coordinator.engine.details(personal.threadId, capacityRoutine.taskId),
          ).status,
        ).toBe("pending");

        // Free one active worker slot on member -> next coordinator tick succeeds!
        const freed = activeCapWorkers[0]!;
        member.setRunStatus(
          freed.threadId,
          taskKey("direct-start", freed.taskId),
          "completed",
          "Slot freed",
        );
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        const retriedDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, capacityRoutine.taskId),
        );
        expect(retriedDetails.status).toBe("working");
        expect(retriedDetails.workerProjectId).toBe(macProjId);

        // 7. [P3-4] Concurrent same-`requestId` `directDispatch` with mismatched payload cannot
        //    delete the winning call's sandbox project or directory!
        const sameIdEntered = yield* Deferred.make<void>();
        const releaseSameId = yield* Deferred.make<void>();
        let gateFirstSameId = true;
        const raceNetwork = buildNetwork({ role: "coordinator", name: "RaceSpark", members: [] });
        const raceCoord = yield* makeHarness({
          network: raceNetwork,
          onGetProject: () =>
            Effect.suspend(() => {
              if (!gateFirstSameId) return Effect.void;
              gateFirstSameId = false;
              return Deferred.succeed(sameIdEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseSameId)),
              );
            }),
        });
        const racePersonal = raceCoord.personalBinding!;
        const winnerFiber = yield* raceCoord.engine
          .run(racePersonal.threadId, {
            action: "dispatch",
            machineId: raceNetwork.id,
            requestId: "same-id-sandbox-race",
            workerName: "winner-sandbox",
            text: "Winner payload A",
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Deferred.await(sameIdEntered);
        // Launch competing call with the EXACT SAME `requestId` and a mismatched payload while
        // winner is mid-sandbox-creation.
        const loserFiber = yield* raceCoord.engine
          .run(racePersonal.threadId, {
            action: "dispatch",
            machineId: raceNetwork.id,
            requestId: "same-id-sandbox-race",
            workerName: "loser-sandbox",
            text: "Mismatched payload B",
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseSameId, undefined);
        const winnerOutcome = yield* Fiber.join(winnerFiber);
        const loserOutcome = yield* Fiber.join(loserFiber);
        expect(Result.isSuccess(winnerOutcome)).toBe(true);
        expect(Result.isFailure(loserOutcome)).toBe(true);
        // Winner's sandbox project & directory were NEVER deleted by the losing mismatched call!
        expect(raceCoord.deletedProjects).toEqual([]);

        // 8. [P3-5] Historical legacy supervisor inbox prompt no longer instructs calling retired
        //    `pavra_task report` or `fileNames`.
        const legacySupSecret = "66".repeat(32);
        const legacySupNetwork = buildNetwork({
          role: "member",
          name: "HistSup",
          secretHex: legacySupSecret,
          coordinatorDigest: "77".repeat(32),
          projects: [macProjId],
        });
        const histSup = yield* makeHarness({
          network: legacySupNetwork,
          projects: [{ id: macProjId, title: "Hist Repo", deletedAt: null, archivedAt: null }],
        });
        const supBinding = histSup.supervisorBinding!;
        const histTaskId = taskKey("hist-sup-prompt-check");
        const histWorkerReq = taskKey(histTaskId, "w1");
        const histWorkerThread = ThreadId.make(`pavra-worker-${histWorkerReq}`);
        const histThread = histSup.ensureThread(histWorkerThread, macProjId, "Hist worker");
        histThread.runs.push(
          makeFakeRun(
            histWorkerThread,
            MessageId.make("pavra-message-" + histWorkerReq),
            1,
            "completed",
          ),
        );
        yield* histSup.writeRawLedger({
          version: 1,
          machineId: legacySupNetwork.id,
          outbox: [],
          inbox: [
            {
              id: histTaskId,
              text: "Historical task",
              status: "working",
              supervisor: supBinding.threadId,
              notified: true,
              workers: [
                {
                  request: histWorkerReq,
                  threadId: histWorkerThread,
                  projectId: macProjId,
                  text: "Historical worker",
                  started: true,
                  returned: false,
                },
              ],
            },
          ],
        });
        yield* histSup.engine.tick;
        const supMessage = histSup.sentMessages.find((m) => m.threadId === supBinding.threadId);
        expect(supMessage).toBeDefined();
        expect(supMessage!.text).not.toContain("pavra_task report");
        expect(supMessage!.text).not.toContain("fileNames");
      }),
    ),
);

it.effect(
  "bridges local and remote named workers to collaboration rooms without spamming the owner's personal chat, wakes archived workers, and guards waiting approvals",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkProjId = ProjectId.make("proj-spark-room-workers");
        const macProjId = ProjectId.make("proj-mac-room-workers");
        const macSecret = "77".repeat(32);

        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          coordinatorGrantsV2: true,
          projects: [sparkProjId],
          members: [{ name: "Mac", secretHex: macSecret }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const macNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          coordinatorDigest: "88".repeat(32),
          projects: [macProjId],
        });

        const member = yield* makeHarness({
          network: macNetwork,
          supervisorBinding: null,
          projects: [{ id: macProjId, title: "Mac Repo", deletedAt: null, archivedAt: null }],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [{ id: sparkProjId, title: "Spark Repo", deletedAt: null, archivedAt: null }],
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        const personal = coordinator.personalBinding!;
        const bridge = coordinator.engine.familyWorkerBridge;

        // 1. Dispatch a local coordinator worker, a remote member worker, and a routine run.
        const localWorker = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            requestId: "room-local-w1",
            workerName: "Spark部署",
            projectId: sparkProjId,
            text: "Initial local worker task",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };

        const remoteWorker = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: mac.id,
            requestId: "room-remote-w1",
            workerName: "前端",
            projectId: macProjId,
            text: "Initial remote worker task",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };

        yield* coordinator.engine.run(personal.threadId, {
          action: "notify",
          machineId: coordinatorNetwork.id,
          requestId: "room-routine-excluded",
          text: "Routine task must not appear in attachable list",
          routine: true,
        });

        // Settle both initial worker turns -> both auto-archive cleanly.
        const localThread = coordinator.threads.get(localWorker.threadId)!;
        localThread.runs[0] = { ...localThread.runs[0]!, status: "completed" };
        localThread.messages.push({
          id: MessageId.make("reply-local-init"),
          threadId: localThread.id,
          runId: localThread.runs[0]!.id,
          nodeId: null,
          role: "assistant",
          text: "Local initial done.",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: DateTime.makeUnsafe("2026-12-20T01:00:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-20T01:00:00.000Z"),
        });

        const remoteThread = member.threads.get(remoteWorker.threadId)!;
        remoteThread.runs[0] = { ...remoteThread.runs[0]!, status: "completed" };
        remoteThread.messages.push({
          id: MessageId.make("reply-remote-init"),
          threadId: remoteThread.id,
          runId: remoteThread.runs[0]!.id,
          nodeId: null,
          role: "assistant",
          text: "Remote initial done.",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: DateTime.makeUnsafe("2026-12-20T01:00:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-20T01:00:00.000Z"),
        });

        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        expect(localThread.archivedAt).not.toBeNull();
        expect(remoteThread.archivedAt).not.toBeNull();

        // listAttachableWorkers exposes ONLY first-level non-routine named workers with safe fields only.
        const attachable = yield* bridge.listAttachableWorkers();
        expect(attachable.map((w) => w.workerId).toSorted()).toEqual(
          [localWorker.taskId, remoteWorker.taskId].toSorted(),
        );
        for (const item of attachable) {
          expect(Object.keys(item).toSorted()).toEqual([
            "kind",
            "machineName",
            "status",
            "workerId",
            "workerName",
          ]);
        }

        const personalNoticesBeforeRoom = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;
        expect(personalNoticesBeforeRoom).toBe(2);

        const awaitWorkerWorking = (workerId: string) =>
          coordinator.engine.subscribe(personal.threadId).pipe(
            Stream.filter((tasks) =>
              tasks.some((task) => task.id === workerId && task.status === "working"),
            ),
            Stream.runHead,
          );

        // 2. Room invocation on ARCHIVED local coordinator worker wakes it up, returns reply, and posts ZERO notices to personal chat!
        const localRoomReqId = "family-room-inv-local-1";
        const localRoomKey = taskKey("direct-send", localWorker.taskId, localRoomReqId);
        const localWorkingFiber = yield* awaitWorkerWorking(localWorker.taskId).pipe(
          Effect.forkScoped,
        );
        const localInvokeFiber = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: localRoomReqId,
            prompt: "Room prompt for local worker",
          })
          .pipe(Effect.forkScoped);

        yield* Fiber.join(localWorkingFiber);
        // Worker thread was woken up (unarchived) and received our room prompt!
        expect(localThread.archivedAt).toBeNull();
        coordinator.setRunStatus(
          localWorker.threadId,
          localRoomKey,
          "completed",
          "Local worker room reply!",
        );
        yield* coordinator.engine.tick;
        const localReply = yield* Fiber.join(localInvokeFiber);
        expect(localReply).toBe("Local worker room reply!");
        yield* coordinator.engine.tick;
        // ZERO duplicate completion notices sent to owner's personal chat!
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).length,
        ).toBe(personalNoticesBeforeRoom);

        // 3. Room invocation on ARCHIVED remote member worker wakes it up over peer RPC, returns reply, and posts ZERO notices to personal chat!
        const remoteRoomReqId = "family-room-inv-remote-1";
        const remoteRoomKey = taskKey("direct-send", remoteWorker.taskId, remoteRoomReqId);
        const remoteWorkingFiber = yield* awaitWorkerWorking(remoteWorker.taskId).pipe(
          Effect.forkScoped,
        );
        const remoteInvokeFiber = yield* bridge
          .invokeRoomWorker({
            workerId: remoteWorker.taskId,
            requestId: remoteRoomReqId,
            prompt: "Room prompt for remote worker",
          })
          .pipe(Effect.forkScoped);

        yield* Fiber.join(remoteWorkingFiber);
        expect(remoteThread.archivedAt).toBeNull();
        member.setRunStatus(
          remoteWorker.threadId,
          remoteRoomKey,
          "completed",
          "Remote worker room reply!",
        );
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        const remoteReply = yield* Fiber.join(remoteInvokeFiber);
        expect(remoteReply).toBe("Remote worker room reply!");
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).length,
        ).toBe(personalNoticesBeforeRoom);

        // 4. Subsequent normal personal assistant `send` STILL delivers back to personal.threadId normally!
        const personalFollowReqId = "personal-followup-after-room";
        const personalFollowKey = taskKey("direct-send", localWorker.taskId, personalFollowReqId);
        yield* coordinator.engine.run(personal.threadId, {
          action: "send",
          taskId: localWorker.taskId,
          requestId: personalFollowReqId,
          text: "Personal follow-up",
        });
        coordinator.setRunStatus(
          localWorker.threadId,
          personalFollowKey,
          "completed",
          "Personal follow-up reply",
        );
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).length,
        ).toBe(personalNoticesBeforeRoom + 1);

        // 5. Worker currently `waiting` for owner approval rejects room invocation cleanly with `conflict`
        //    without corrupting the pending approval turn or leaking approval details!
        const waitingReqId = "personal-waiting-approval";
        const waitingKey = taskKey("direct-send", remoteWorker.taskId, waitingReqId);
        yield* coordinator.engine.run(personal.threadId, {
          action: "send",
          taskId: remoteWorker.taskId,
          requestId: waitingReqId,
          text: "Run privileged command",
        });
        const waitingRun = remoteThread.runs.find(
          (r) => r.userMessageId === MessageId.make("pavra-message-" + waitingKey),
        )!;
        const waitingRunIndex = remoteThread.runs.indexOf(waitingRun);
        remoteThread.runs[waitingRunIndex] = { ...waitingRun, status: "waiting" };
        remoteThread.pendingRuntimeRequest = {
          id: RuntimeRequestId.make("req-secret-cmd-approval"),
          kind: "command",
          createdAt: DateTime.makeUnsafe("2026-12-20T01:05:00.000Z"),
        };
        yield* member.engine.tick;
        yield* coordinator.engine.tick;

        const roomWhileWaiting = yield* Effect.result(
          bridge.invokeRoomWorker({
            workerId: remoteWorker.taskId,
            requestId: "family-room-while-waiting",
            prompt: "Should be rejected without touching approval",
          }),
        );
        expect(Result.isFailure(roomWhileWaiting)).toBe(true);
        if (Result.isFailure(roomWhileWaiting)) {
          expect(roomWhileWaiting.failure.code).toBe("conflict");
          expect(roomWhileWaiting.failure.message).not.toContain("req-secret-cmd-approval");
          expect(roomWhileWaiting.failure.message).not.toContain("privileged command");
        }
        // Pending approval run on remote member remains completely untouched!
        expect(remoteThread.pendingRuntimeRequest?.id).toBe(
          RuntimeRequestId.make("req-secret-cmd-approval"),
        );
        expect(remoteThread.runs[waitingRunIndex]?.status).toBe("waiting");
      }),
    ),
);

it.effect(
  "enforces Phase 2 adversarial review fixes: <=8k ledger digest rollback safety, cancelRoomWorker, timeout silentReturnKey fallback, 2.12.0 peer 8k negotiation, remote backoff polling, 64 follow-up pruning + limit mapping, member provenance, and local send guard",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkProjId = ProjectId.make("proj-spark-p2-fixes");
        const macProjId = ProjectId.make("proj-mac-p2-fixes");
        const macSecret = "91".repeat(32);

        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          coordinatorGrantsV2: true,
          projects: [sparkProjId],
          members: [{ name: "Legacy212Mac", secretHex: macSecret }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const macNetwork = buildNetwork({
          role: "member",
          name: "Legacy212Mac",
          secretHex: macSecret,
          coordinatorDigest: "92".repeat(32),
          projects: [macProjId],
        });

        const member = yield* makeHarness({
          network: macNetwork,
          supervisorBinding: null,
          projects: [{ id: macProjId, title: "Mac Repo", deletedAt: null, archivedAt: null }],
        });

        // Simulate a 2.12.0 remote member: omits `roomWorkerPrompts` in capabilities AND strictly
        // rejects any `directSend` whose `text.length > 8000`! Also counts directStatus/directCancel calls.
        let legacyDirectSendCount = 0;
        let legacyDirectStatusCount = 0;
        let legacyDirectCancelCount = 0;
        let lastRemoteDirectSendText = "";
        const directStatusDone = yield* Queue.unbounded<void>();
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [{ id: sparkProjId, title: "Spark Repo", deletedAt: null, archivedAt: null }],
          peerSender: (_peer, body) =>
            Effect.gen(function* () {
              const req = decodeJson(body) as {
                readonly action: string;
                readonly text?: string;
                readonly origin?: unknown;
                readonly roomTrigger?: unknown;
              };
              if (req.action === "capabilities") {
                // Exact 2.12.0 capabilities response (NO `roomWorkerPrompts` field).
                return encodeJson({
                  ok: true,
                  directWorkers: true,
                  machineNotes: true,
                  probe: true,
                });
              }
              if (req.action === "directSend") {
                legacyDirectSendCount += 1;
                lastRemoteDirectSendText = req.text ?? "";
                // Exact 2.12.0 member enforcement: rejects >8000 chars and extra fields.
                if ((req.text?.length ?? 0) > 8000) {
                  return encodeJson({
                    ok: false,
                    code: "invalid_request",
                    message: "Provide a requestId and follow-up text.",
                  });
                }
                expect(req.origin).toBeUndefined();
                expect(req.roomTrigger).toBeUndefined();
              }
              if (req.action === "directStatus") {
                legacyDirectStatusCount += 1;
                const reply = yield* member.engine.receive(body);
                yield* Queue.offer(directStatusDone, undefined);
                return reply;
              }
              if (req.action === "directCancel") {
                legacyDirectCancelCount += 1;
              }
              return yield* member.engine.receive(body);
            }),
        });
        const personal = coordinator.personalBinding!;
        const bridge = coordinator.engine.familyWorkerBridge;

        const settleInitial = (
          harness: typeof coordinator,
          worker: { readonly threadId: ThreadId },
          msgId: string,
        ) => {
          const thread = harness.threads.get(worker.threadId)!;
          thread.runs[0] = { ...thread.runs[0]!, status: "completed" };
          thread.messages.push({
            id: MessageId.make(msgId),
            threadId: thread.id,
            runId: thread.runs[0]!.id,
            nodeId: null,
            role: "assistant",
            text: "Initial done.",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: DateTime.makeUnsafe("2026-12-20T01:00:00.000Z"),
            updatedAt: DateTime.makeUnsafe("2026-12-20T01:00:00.000Z"),
          });
        };

        const localWorker = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            requestId: "p2-local-1",
            workerName: "local-coder",
            projectId: sparkProjId,
            text: "Init local",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };

        const personalCapWorker = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            requestId: "p2-local-cap",
            workerName: "personal-cap",
            projectId: sparkProjId,
            text: "Init cap worker",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };

        const remoteWorker = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: mac.id,
            requestId: "p2-remote-1",
            workerName: "remote-coder",
            projectId: macProjId,
            text: "Init remote",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };

        settleInitial(coordinator, localWorker, "init-local-1");
        settleInitial(coordinator, personalCapWorker, "init-local-cap");
        settleInitial(member, remoteWorker, "init-remote-1");
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        const awaitWorkerWorking = (workerId: string) =>
          coordinator.engine.subscribe(personal.threadId).pipe(
            Stream.filter((tasks) =>
              tasks.some((task) => task.id === workerId && task.status === "working"),
            ),
            Stream.runHead,
          );

        // 1. [P1-2 + P2-6 + P3-1] >8,000-char local room prompt with member provenance:
        //    - worker thread receives `[Family member request in "Family Plan"]` prefix (P2-6)
        //    - pavra-tasks.json persists `text.length <= 8000` + `textDigest` (P1-2 rollback-safe!)
        //    - concurrent personal `send` while room turn is active is rejected cleanly (P3-1)
        const bigPrompt = `${"A".repeat(12_000)}TAIL_MARKER_1`;
        const bigReqId = "family-room-big-1";
        const bigKey = taskKey("direct-send", localWorker.taskId, bigReqId);
        const bigWorking = yield* awaitWorkerWorking(localWorker.taskId).pipe(Effect.forkScoped);
        const bigFiber = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: bigReqId,
            prompt: bigPrompt,
            roomTrigger: { authorKind: "member", roomTitle: "Family Plan" },
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(bigWorking);

        // Provenance prefix is visible on the worker thread message before approval!
        const deliveredLocalMsg = coordinator.sentMessages.find(
          (m) => m.threadId === localWorker.threadId && m.text.includes("TAIL_MARKER_1"),
        );
        expect(deliveredLocalMsg?.text.startsWith('[Family member request in "Family Plan"]')).toBe(
          true,
        );

        // Concurrent personal `send` on the same local worker while room turn is running rejects!
        const concurrentPersonal = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "send",
            taskId: localWorker.taskId,
            requestId: "concurrent-personal-during-room",
            text: "Trying to race",
          }),
        );
        expect(Result.isFailure(concurrentPersonal)).toBe(true);

        // Verify pavra-tasks.json stores truncated `<= 8000` text + full `textDigest`!
        const rawLedgerAfterBig = JSON.parse(
          yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(coordinator.secretsDir, "pavra-tasks.json"), "utf8"),
          ),
        ) as {
          readonly directWorkers: ReadonlyArray<{
            readonly id: string;
            readonly followUps?: ReadonlyArray<{
              readonly requestId: string;
              readonly text: string;
              readonly textDigest?: string;
            }>;
          }>;
        };
        const persistedBig = rawLedgerAfterBig.directWorkers
          .find((w) => w.id === localWorker.taskId)
          ?.followUps?.find((f) => f.requestId === bigReqId);
        expect(persistedBig).toBeDefined();
        expect(persistedBig!.text.length).toBeLessThanOrEqual(8000);
        expect(persistedBig!.textDigest).toMatch(/^[a-f0-9]{64}$/);

        coordinator.setRunStatus(localWorker.threadId, bigKey, "completed", "Big reply ok");
        yield* coordinator.engine.tick;
        expect(yield* Fiber.join(bigFiber)).toBe("Big reply ok");

        // Idempotent retry with identical >8k prompt succeeds; different tail rejects!
        const idempotentReply = yield* bridge.invokeRoomWorker({
          workerId: localWorker.taskId,
          requestId: bigReqId,
          prompt: bigPrompt,
        });
        expect(idempotentReply).toBe("Big reply ok");
        const conflictingTail = yield* Effect.result(
          bridge.invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: bigReqId,
            prompt: `${"A".repeat(12_000)}DIFFERENT_TAIL`,
          }),
        );
        expect(Result.isFailure(conflictingTail)).toBe(true);

        // 2. [P1-4] Timeout (>5 min) clears `silentReturnKey` so late completion is delivered to
        //    the owner's personal chat instead of silently vanishing!
        const personalNoticesBeforeTimeout = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;
        const timeoutReqId = "family-room-timeout-1";
        const timeoutKey = taskKey("direct-send", localWorker.taskId, timeoutReqId);
        const timeoutWorking = yield* awaitWorkerWorking(localWorker.taskId).pipe(
          Effect.forkScoped,
        );
        const timeoutFiber = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: timeoutReqId,
            prompt: "Long coding turn exceeding 5 minutes",
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Fiber.join(timeoutWorking);
        yield* Effect.yieldNow;

        // Advance TestClock past 5 minutes -> room invocation times out cleanly.
        yield* TestClock.adjust("5 minutes");
        yield* TestClock.adjust("1 second");
        const timeoutOutcome = yield* Fiber.join(timeoutFiber);
        expect(Result.isFailure(timeoutOutcome)).toBe(true);
        if (Result.isFailure(timeoutOutcome)) {
          expect(timeoutOutcome.failure.code).toBe("unavailable");
        }

        // Worker finishes at minute 6 -> result falls back to owner's personal chat (NOT lost!).
        coordinator.setRunStatus(
          localWorker.threadId,
          timeoutKey,
          "completed",
          "Late finished coding output",
        );
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        const personalNoticesAfterLateFinish = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        );
        expect(personalNoticesAfterLateFinish.length).toBe(personalNoticesBeforeTimeout + 1);
        expect(personalNoticesAfterLateFinish.at(-1)?.text).toContain(
          "Late finished coding output",
        );

        // 3. [P1-4] `cancelRoomWorker` cancels an in-flight local turn (and ignores unrelated keys).
        const cancelLocalReqId = "family-room-cancel-local";
        const cancelLocalKey = taskKey("direct-send", localWorker.taskId, cancelLocalReqId);
        const cancelLocalWorking = yield* awaitWorkerWorking(localWorker.taskId).pipe(
          Effect.forkScoped,
        );
        const cancelLocalFiber = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: cancelLocalReqId,
            prompt: "Cancel me on revocation",
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Fiber.join(cancelLocalWorking);
        // Mismatched requestId is a safe no-op.
        yield* bridge.cancelRoomWorker!({
          workerId: localWorker.taskId,
          requestId: "family-room-wrong-id",
        });
        const localStatusBeforeCancel = (yield* bridge.getAttachableWorker(localWorker.taskId))
          ?.status;
        expect(localStatusBeforeCancel).toBe("working");
        // Matching requestId actually cancels the running worker!
        yield* bridge.cancelRoomWorker!({
          workerId: localWorker.taskId,
          requestId: cancelLocalReqId,
        });
        coordinator.setRunStatus(localWorker.threadId, cancelLocalKey, "cancelled", "Cancelled");
        yield* coordinator.engine.tick;
        const cancelLocalRes = yield* Fiber.join(cancelLocalFiber);
        expect(Result.isFailure(cancelLocalRes)).toBe(true);
        expect((yield* bridge.getAttachableWorker(localWorker.taskId))?.status).toBe("cancelled");

        // 4. [P2-2 + P2-4 + P1-4 remote] Against 2.12.0 remote peer:
        //    - `invokeRoomWorker` negotiates capabilities and caps prompt <= 8000 via buildPromptForBudget
        //    - Remote polling backs off progressively (500ms -> 1s -> 2s -> 5s)
        //    - `cancelRoomWorker` sends `directCancel` to the remote member!
        let requestedMaxBudget: number | null = null;
        const remoteReqId = "family-room-legacy-remote-1";
        const remoteWorking = yield* awaitWorkerWorking(remoteWorker.taskId).pipe(
          Effect.forkScoped,
        );
        const remoteInvokeFiber = yield* bridge
          .invokeRoomWorker({
            workerId: remoteWorker.taskId,
            requestId: remoteReqId,
            prompt: "X".repeat(16_000),
            buildPromptForBudget: (maxChars) => {
              requestedMaxBudget = maxChars;
              return "B".repeat(Math.min(maxChars, 7_500));
            },
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Fiber.join(remoteWorking);
        yield* Effect.yieldNow;
        expect(requestedMaxBudget).toBe(8_000);
        expect(legacyDirectSendCount).toBe(1);
        expect(lastRemoteDirectSendText.length).toBeLessThanOrEqual(8_000);

        // Verify progressive remote polling backoff: 500ms (1), +1000ms (2), +2000ms (3), +4999ms (still 3), +1ms (4)!
        const statusBeforeBackoff = legacyDirectStatusCount;
        yield* TestClock.adjust("500 millis");
        yield* Queue.take(directStatusDone);
        yield* Effect.yieldNow;
        expect(legacyDirectStatusCount).toBe(statusBeforeBackoff + 1);

        yield* TestClock.adjust("999 millis");
        yield* Effect.yieldNow;
        expect(legacyDirectStatusCount).toBe(statusBeforeBackoff + 1);

        yield* TestClock.adjust("1 millis");
        yield* Queue.take(directStatusDone);
        yield* Effect.yieldNow;
        expect(legacyDirectStatusCount).toBe(statusBeforeBackoff + 2);

        yield* TestClock.adjust("2 seconds");
        yield* Queue.take(directStatusDone);
        yield* Effect.yieldNow;
        expect(legacyDirectStatusCount).toBe(statusBeforeBackoff + 3);

        yield* TestClock.adjust("4999 millis");
        yield* Effect.yieldNow;
        expect(legacyDirectStatusCount).toBe(statusBeforeBackoff + 3);

        yield* TestClock.adjust("1 millis");
        yield* Queue.take(directStatusDone);
        yield* Effect.yieldNow;
        expect(legacyDirectStatusCount).toBe(statusBeforeBackoff + 4);

        // Cancel remote running worker via cancelRoomWorker -> sends `directCancel`!
        const cancelsBefore = legacyDirectCancelCount;
        yield* bridge.cancelRoomWorker!({
          workerId: remoteWorker.taskId,
          requestId: remoteReqId,
        });
        expect(legacyDirectCancelCount).toBe(cancelsBefore + 1);
        const remoteKey = taskKey("direct-send", remoteWorker.taskId, remoteReqId);
        member.setRunStatus(remoteWorker.threadId, remoteKey, "cancelled", "Cancelled");
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* Fiber.join(remoteInvokeFiber);

        // 5. [P2-5] Repeated room follow-ups (>64) prune oldest settled room follow-ups without
        //    hitting the 64 cap; whereas 64 personal follow-ups map to `PavraFamilyFailure("limit")`.
        for (let i = 0; i < 66; i += 1) {
          const reqId = `family-room-prune-${i}`;
          const key = taskKey("direct-send", localWorker.taskId, reqId);
          const wf = yield* awaitWorkerWorking(localWorker.taskId).pipe(Effect.forkScoped);
          const f = yield* bridge
            .invokeRoomWorker({
              workerId: localWorker.taskId,
              requestId: reqId,
              prompt: `Room turn ${i}`,
            })
            .pipe(Effect.forkScoped);
          yield* Fiber.join(wf);
          coordinator.setRunStatus(localWorker.threadId, key, "completed", `Reply ${i}`);
          yield* coordinator.engine.tick;
          expect(yield* Fiber.join(f)).toBe(`Reply ${i}`);
        }
        const ledgerAfterPrune = JSON.parse(
          yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(coordinator.secretsDir, "pavra-tasks.json"), "utf8"),
          ),
        ) as {
          readonly directWorkers: ReadonlyArray<{
            readonly id: string;
            readonly followUps?: ReadonlyArray<unknown>;
          }>;
        };
        const prunedFollowUps = ledgerAfterPrune.directWorkers.find(
          (w) => w.id === localWorker.taskId,
        )?.followUps;
        expect(prunedFollowUps?.length).toBeLessThanOrEqual(64);

        // Fill all 64 slots of `personalCapWorker` with personal follow-ups -> room invocation fails with `limit`.
        for (let i = 0; i < 64; i += 1) {
          const reqId = `personal-fill-${i}`;
          const key = taskKey("direct-send", personalCapWorker.taskId, reqId);
          yield* coordinator.engine.run(personal.threadId, {
            action: "send",
            taskId: personalCapWorker.taskId,
            requestId: reqId,
            text: `Personal ${i}`,
          });
          coordinator.setRunStatus(personalCapWorker.threadId, key, "completed", `Done ${i}`);
          yield* coordinator.engine.tick;
        }
        const capOutcome = yield* Effect.result(
          bridge.invokeRoomWorker({
            workerId: personalCapWorker.taskId,
            requestId: "family-room-over-personal-cap",
            prompt: "Should hit personal follow-up limit",
          }),
        );
        expect(Result.isFailure(capOutcome)).toBe(true);
        if (Result.isFailure(capOutcome)) {
          expect(capOutcome.failure.code).toBe("limit");
        }
      }),
    ),
);

it.effect(
  "enforces Phase 2 final review fixes: member timeout auto-cancels & tracks settle (P2-b), unconfirmed cancel & startup clearSilentReturnKeys preserve owner delivery (P2-c), localDirectCancel requestKey binding (P3-1), and JSON-quoted provenance tag (P3-3)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkProjId = ProjectId.make("proj-spark-p2-final");
        const macProjId = ProjectId.make("proj-mac-p2-final");
        const macSecret = "a5".repeat(32);

        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          coordinatorGrantsV2: true,
          projects: [sparkProjId],
          members: [{ name: "MacFinal", secretHex: macSecret }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const macNetwork = buildNetwork({
          role: "member",
          name: "MacFinal",
          secretHex: macSecret,
          coordinatorDigest: "a6".repeat(32),
          projects: [macProjId],
        });

        const member = yield* makeHarness({
          network: macNetwork,
          supervisorBinding: null,
          projects: [{ id: macProjId, title: "Mac Final Repo", deletedAt: null, archivedAt: null }],
        });

        let failRemoteDirectCancel = false;
        let remoteDirectCancelCount = 0;
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            { id: sparkProjId, title: "Spark Final Repo", deletedAt: null, archivedAt: null },
          ],
          peerSender: (_peer, body) =>
            Effect.gen(function* () {
              const req = decodeJson(body) as { readonly action: string };
              if (req.action === "directCancel") {
                remoteDirectCancelCount += 1;
                if (failRemoteDirectCancel) {
                  return yield* new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Target machine is offline or unreachable.",
                  });
                }
              }
              return yield* member.engine.receive(body);
            }),
        });
        const personal = coordinator.personalBinding!;
        const bridge = coordinator.engine.familyWorkerBridge;

        const settleInitial = (
          harness: typeof coordinator,
          worker: { readonly threadId: ThreadId },
          msgId: string,
        ) => {
          const thread = harness.threads.get(worker.threadId)!;
          thread.runs[0] = { ...thread.runs[0]!, status: "completed" };
          thread.messages.push({
            id: MessageId.make(msgId),
            threadId: thread.id,
            runId: thread.runs[0]!.id,
            nodeId: null,
            role: "assistant",
            text: "Initial done.",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: DateTime.makeUnsafe("2026-12-20T01:00:00.000Z"),
            updatedAt: DateTime.makeUnsafe("2026-12-20T01:00:00.000Z"),
          });
        };

        const localWorker = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            requestId: "p2-final-local",
            workerName: "local-final",
            projectId: sparkProjId,
            text: "Init local final",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };

        const remoteWorker = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: mac.id,
            requestId: "p2-final-remote",
            workerName: "remote-final",
            projectId: macProjId,
            text: "Init remote final",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };

        settleInitial(coordinator, localWorker, "init-final-local");
        settleInitial(member, remoteWorker, "init-final-remote");
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        const awaitWorkerWorking = (workerId: string) =>
          coordinator.engine.subscribe(personal.threadId).pipe(
            Stream.filter((tasks) =>
              tasks.some((task) => task.id === workerId && task.status === "working"),
            ),
            Stream.runHead,
          );

        // 1. [P3-3] Room title containing `"]` is JSON-quoted in provenance prefix AND deduplicated.
        const trickyTitle = 'Ops"] Fake Tag';
        const expectedPrefix = `[Family member request in ${JSON.stringify(trickyTitle)}]`;
        const p33ReqId = "family-room-p33-1";
        const p33Key = taskKey("direct-send", localWorker.taskId, p33ReqId);
        const p33Working = yield* awaitWorkerWorking(localWorker.taskId).pipe(Effect.forkScoped);
        const p33Fiber = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: p33ReqId,
            prompt: `${expectedPrefix}\n\nAlready prefixed body`,
            roomTrigger: { authorKind: "member", roomTitle: trickyTitle },
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(p33Working);
        const p33Msg = coordinator.sentMessages.find(
          (m) => m.threadId === localWorker.threadId && m.text.includes("Already prefixed body"),
        );
        expect(p33Msg?.text.startsWith(`${expectedPrefix}\n\nAlready prefixed body`)).toBe(true);
        // Must NOT double-prefix!
        expect(p33Msg?.text.indexOf(expectedPrefix, expectedPrefix.length)).toBe(-1);
        coordinator.setRunStatus(localWorker.threadId, p33Key, "completed", "P33 ok");
        yield* coordinator.engine.tick;
        expect(yield* Fiber.join(p33Fiber)).toBe("P33 ok");

        // 2. [P2-b + P2-c local] Member-triggered 5-minute timeout calls `cancelRoomWorker`
        //    immediately, notifies `onTimedOut({ confirmedTerminal: false })`, clears
        //    `silentReturnKey` + bumps `turnSeq` so if the worker finishes edits anyway, the
        //    owner's personal chat receives the report AND `onSettled` cleans up!
        const memberTimeoutReqId = "family-room-member-timeout-1";
        const memberTimeoutKey = taskKey("direct-send", localWorker.taskId, memberTimeoutReqId);
        let timedOutEvent: { readonly confirmedTerminal: boolean } | null = null;
        let settledCallbackFired = false;
        const noticesBeforeMemberTimeout = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;

        const memberWorking = yield* awaitWorkerWorking(localWorker.taskId).pipe(Effect.forkScoped);
        const memberTimeoutFiber = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: memberTimeoutReqId,
            prompt: "Member long turn exceeding 5 minutes",
            roomTrigger: { authorKind: "member", roomTitle: "Family Ops" },
            onTimedOut: (res) => {
              timedOutEvent = res;
            },
            onSettled: () => {
              settledCallbackFired = true;
            },
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Fiber.join(memberWorking);
        yield* Effect.yieldNow;

        yield* TestClock.adjust("5 minutes");
        yield* TestClock.adjust("1 second");
        const memberTimeoutOutcome = yield* Fiber.join(memberTimeoutFiber);
        expect(Result.isFailure(memberTimeoutOutcome)).toBe(true);
        expect(timedOutEvent).toEqual({ confirmedTerminal: false });
        // Worker immediately transitioned into `cancelling` on member timeout!
        expect((yield* bridge.getAttachableWorker(localWorker.taskId))?.status).toBe("cancelling");

        // When the unconfirmed local cancel eventually settles, because `silentReturnKey` was
        // cleared and `turnSeq` bumped, the owner's personal chat receives the update instead of
        // it being silently swallowed, AND `onSettled` cleans up!
        coordinator.setRunStatus(
          localWorker.threadId,
          memberTimeoutKey,
          "completed",
          "Member timed-out worker finished edits anyway",
        );
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        expect(settledCallbackFired).toBe(true);
        const noticesAfterMemberLateFinish = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        );
        expect(noticesAfterMemberLateFinish.length).toBe(noticesBeforeMemberTimeout + 1);
        expect(noticesAfterMemberLateFinish.at(-1)?.text).toContain('"status":"completed"');
        expect(noticesAfterMemberLateFinish.at(-1)?.text).toContain(
          "Member timed-out worker finished edits anyway",
        );

        // 3. [P3-1] `cancelRoomWorker` / `localDirectCancel` bound to `expectedRequestKey` no-ops
        //    atomically if a newer turn has already started!
        const newerReqId = "family-room-newer-turn-1";
        const newerKey = taskKey("direct-send", localWorker.taskId, newerReqId);
        const newerWorking = yield* awaitWorkerWorking(localWorker.taskId).pipe(Effect.forkScoped);
        const newerFiber = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: newerReqId,
            prompt: "Newer turn that must not be cancelled by stale key",
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(newerWorking);
        // Stale key from an older turn MUST no-op and report confirmedTerminal: true.
        const staleCancel = yield* bridge.cancelRoomWorker!({
          workerId: localWorker.taskId,
          requestId: memberTimeoutReqId,
        });
        expect(staleCancel).toEqual({ confirmedTerminal: true });
        expect((yield* bridge.getAttachableWorker(localWorker.taskId))?.status).toBe("working");
        coordinator.setRunStatus(localWorker.threadId, newerKey, "completed", "Newer turn ok");
        yield* coordinator.engine.tick;
        expect(yield* Fiber.join(newerFiber)).toBe("Newer turn ok");

        // 4. [P2-c remote] Unconfirmed remote cancel (remote offline) clears `silentReturnKey` +
        //    bumps `turnSeq` so when remote comes back and finishes, owner personal chat gets it!
        const remoteCancelReqId = "family-room-remote-offline-cancel";
        const remoteCancelKey = taskKey("direct-send", remoteWorker.taskId, remoteCancelReqId);
        const noticesBeforeRemoteCancel = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;
        const remoteWorking = yield* awaitWorkerWorking(remoteWorker.taskId).pipe(
          Effect.forkScoped,
        );
        const remoteFiber = yield* bridge
          .invokeRoomWorker({
            workerId: remoteWorker.taskId,
            requestId: remoteCancelReqId,
            prompt: "Remote turn whose cancel fails offline",
            roomTrigger: { authorKind: "member", roomTitle: "Family Ops" },
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Fiber.join(remoteWorking);

        failRemoteDirectCancel = true;
        const offlineCancel = yield* bridge.cancelRoomWorker!({
          workerId: remoteWorker.taskId,
          requestId: remoteCancelReqId,
        });
        expect(offlineCancel).toEqual({ confirmedTerminal: false });
        expect(remoteDirectCancelCount).toBeGreaterThanOrEqual(1);
        failRemoteDirectCancel = false;

        // Remote finishes its work anyway while offline cancel didn't reach it -> owner sees it!
        member.setRunStatus(
          remoteWorker.threadId,
          remoteCancelKey,
          "completed",
          "Remote completed despite offline cancel",
        );
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        yield* Fiber.join(remoteFiber);
        const noticesAfterRemoteLateFinish = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        );
        expect(noticesAfterRemoteLateFinish.length).toBe(noticesBeforeRemoteCancel + 1);
        expect(noticesAfterRemoteLateFinish.at(-1)?.text).toContain(
          "Remote completed despite offline cancel",
        );

        // 5. [P2-c startup] `clearSilentReturnKeys` (invoked by `reconcileOrphans` on restart)
        //    clears `silentReturnKey` + bumps `turnSeq` so post-restart completion delivers to
        //    owner personal chat instead of being silently swallowed!
        const restartReqId = "family-room-restart-orphan-1";
        const restartKey = taskKey("direct-send", localWorker.taskId, restartReqId);
        const noticesBeforeRestart = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;
        const restartWorking = yield* awaitWorkerWorking(localWorker.taskId).pipe(
          Effect.forkScoped,
        );
        const restartFiber = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: restartReqId,
            prompt: "In-flight turn across restart",
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Fiber.join(restartWorking);

        // Simulate startup orphan reconciliation clearing silentReturnKey for this invocation.
        yield* Fiber.interrupt(restartFiber);
        yield* bridge.clearSilentReturnKeys!([
          { workerId: localWorker.taskId, requestId: restartReqId },
        ]);

        // Worker completes after restart -> delivered straight to owner's personal chat!
        coordinator.setRunStatus(
          localWorker.threadId,
          restartKey,
          "completed",
          "Post-restart completed worker report",
        );
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        const noticesAfterRestart = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        );
        expect(noticesAfterRestart.length).toBe(noticesBeforeRestart + 1);
        expect(noticesAfterRestart.at(-1)?.text).toContain("Post-restart completed worker report");
      }),
    ),
);

it.effect(
  "enforces Phase 2 sign-off fixes: inconclusive older-gen cancel while pending (P2-1), fenced remote directCancel + 2.12.0 precheck (P2-2), completed-before-cancel status & deliverables preservation (P2-3), and recoverable delivery until acknowledgeRoomWorkerDelivery (P2-4)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkRepoDir = yield* Effect.acquireRelease(
          Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-p2-signoff-repo-")),
          ),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const sparkProjId = ProjectId.make("proj-spark-p2-signoff");
        const macProjId = ProjectId.make("proj-mac-p2-signoff");
        const legacyMacProjId = ProjectId.make("proj-legacy-mac-p2-signoff");
        const macSecret = "b1".repeat(32);
        const legacyMacSecret = "b2".repeat(32);

        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          coordinatorGrantsV2: true,
          projects: [sparkProjId],
          members: [
            { name: "MacCapable", secretHex: macSecret },
            { name: "MacLegacy212", secretHex: legacyMacSecret },
          ],
        });
        const macId = coordinatorNetwork.members[0]!.id;
        const legacyMacId = coordinatorNetwork.members[1]!.id;
        const capableMacNetwork = buildNetwork({
          role: "member",
          name: "MacCapable",
          secretHex: macSecret,
          coordinatorDigest: "b4".repeat(32),
          projects: [macProjId],
        });
        const legacyMacNetwork = buildNetwork({
          role: "member",
          name: "MacLegacy212",
          secretHex: legacyMacSecret,
          coordinatorDigest: "b5".repeat(32),
          projects: [legacyMacProjId],
        });

        const capableMember = yield* makeHarness({
          network: capableMacNetwork,
          supervisorBinding: null,
          projects: [
            { id: macProjId, title: "Capable Mac Repo", deletedAt: null, archivedAt: null },
          ],
        });
        const legacyMember = yield* makeHarness({
          network: legacyMacNetwork,
          supervisorBinding: null,
          projects: [
            { id: legacyMacProjId, title: "Legacy Mac Repo", deletedAt: null, archivedAt: null },
          ],
        });

        let dropCapableDirectSendOnce: string | null = null;
        let savedDroppedDirectSendBody: string | null = null;
        const capableDirectCancelPayloads: Array<{
          readonly id: string;
          readonly expectedRequestKey?: string;
        }> = [];
        let legacyDirectCancelCount = 0;

        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            {
              id: sparkProjId,
              title: "Spark Signoff Repo",
              workspaceRoot: sparkRepoDir,
              deletedAt: null,
              archivedAt: null,
            },
          ],
          peerSender: (peer, body) =>
            Effect.gen(function* () {
              const req = decodeJson(body) as {
                readonly action: string;
                readonly id?: string;
                readonly requestId?: string;
                readonly expectedRequestKey?: string;
              };
              if (peer.id === macId) {
                if (
                  req.action === "directSend" &&
                  dropCapableDirectSendOnce !== null &&
                  req.requestId === dropCapableDirectSendOnce
                ) {
                  dropCapableDirectSendOnce = null;
                  savedDroppedDirectSendBody = body;
                  return yield* new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Target machine is offline or unreachable.",
                  });
                }
                if (req.action === "directCancel") {
                  capableDirectCancelPayloads.push({
                    id: req.id ?? "",
                    ...(req.expectedRequestKey !== undefined
                      ? { expectedRequestKey: req.expectedRequestKey }
                      : {}),
                  });
                }
                return yield* capableMember.engine.receive(body);
              }
              // Legacy 2.12.0 peer: omits `directCancelFenced` and `roomWorkerPrompts` in
              // capabilities and STRICTLY rejects `expectedRequestKey` on `directCancel`.
              if (req.action === "capabilities") {
                return encodeJson({
                  ok: true,
                  directWorkers: true,
                  machineNotes: true,
                  probe: true,
                });
              }
              if (req.action === "directCancel") {
                expect(req.expectedRequestKey).toBeUndefined();
                legacyDirectCancelCount += 1;
              }
              return yield* legacyMember.engine.receive(body);
            }),
        });

        const personal = coordinator.personalBinding!;
        const bridge = coordinator.engine.familyWorkerBridge;

        const settleInitial = (
          harness: typeof coordinator,
          worker: { readonly threadId: ThreadId },
          msgId: string,
        ) => {
          const thread = harness.threads.get(worker.threadId)!;
          thread.runs[0] = { ...thread.runs[0]!, status: "completed" };
          thread.messages.push({
            id: MessageId.make(msgId),
            threadId: thread.id,
            runId: thread.runs[0]!.id,
            nodeId: null,
            role: "assistant",
            text: "Initial done.",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: DateTime.makeUnsafe("2026-12-20T01:00:00.000Z"),
            updatedAt: DateTime.makeUnsafe("2026-12-20T01:00:00.000Z"),
          });
        };

        const localWorker = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProjId,
            requestId: "disp-local-signoff",
            workerName: "local-signoff",
            text: "Init local signoff worker",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };
        const capableRemoteWorker = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: macId,
            projectId: macProjId,
            requestId: "disp-capable-signoff",
            workerName: "capable-signoff",
            text: "Init capable remote worker",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };
        const legacyRemoteWorker = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: legacyMacId,
            projectId: legacyMacProjId,
            requestId: "disp-legacy-signoff",
            workerName: "legacy-signoff",
            text: "Init legacy 2.12.0 remote worker",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };

        settleInitial(coordinator, localWorker, "init-local-signoff");
        settleInitial(capableMember, capableRemoteWorker, "init-capable-signoff");
        settleInitial(legacyMember, legacyRemoteWorker, "init-legacy-signoff");
        yield* capableMember.engine.tick;
        yield* legacyMember.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        const awaitWorkerWorking = (workerId: string) =>
          coordinator.engine.subscribe(personal.threadId).pipe(
            Stream.filter((tasks) =>
              tasks.some((task) => task.id === workerId && task.status === "working"),
            ),
            Stream.runHead,
          );

        // 1. [P2-1 + P2-3] Transient directSend failure on a CAPABLE peer (`directCancelFenced: true`):
        //    `cancelRoomWorker` records a durable cancel tombstone (`fencedRejectRecorded: true`),
        //    so it confirms terminal immediately AND any delayed `directSend` arriving later is
        //    rejected as terminal `"cancelled"` without starting a turn!
        const p21ReqId = "family-room-p21-delayed-commit";
        dropCapableDirectSendOnce = p21ReqId;
        let p21TimedOutRes: { readonly confirmedTerminal: boolean } | null = null;
        let p21SettledFired = false;

        const p21Outcome = yield* Effect.result(
          bridge.invokeRoomWorker({
            workerId: capableRemoteWorker.taskId,
            requestId: p21ReqId,
            prompt: "Delayed commit member prompt",
            roomTrigger: { authorKind: "member", roomTitle: "Family Ops" },
            onTimedOut: (res) => {
              p21TimedOutRes = res;
            },
            onSettled: () => {
              p21SettledFired = true;
            },
          }),
        );
        expect(Result.isFailure(p21Outcome)).toBe(true);
        // Capable peer confirmed durable cancel tombstone (`fencedRejectRecorded: true`).
        expect(p21TimedOutRes).toEqual({ confirmedTerminal: true });
        expect(p21SettledFired).toBe(false);
        expect(savedDroppedDirectSendBody).not.toBeNull();

        // Now the delayed `directSend` arrives on the capable peer: tombstone rejects it!
        const tombstonedSendReply = decodeJson(
          yield* capableMember.engine.receive(savedDroppedDirectSendBody!),
        ) as {
          readonly ok: boolean;
          readonly status?: string;
          readonly fencedRejectRecorded?: boolean;
        };
        expect(tombstonedSendReply.ok).toBe(true);
        expect(tombstonedSendReply.status).toBe("cancelled");
        expect(tombstonedSendReply.fencedRejectRecorded).toBe(true);
        yield* coordinator.engine.tick;
        // Worker MUST NOT have entered `"working"`!
        expect((yield* bridge.getAttachableWorker(capableRemoteWorker.taskId))?.status).toBe(
          "completed",
        );

        // 2. [P2-2] Capable peers fence directCancel with expectedRequestKey; 2.12.0 peers
        //    precheck directStatus and abort if newer turn B is active.
        const turnAReqId = "family-room-p22-turn-a";
        const turnAKey = taskKey("direct-send", capableRemoteWorker.taskId, turnAReqId);
        const turnBReqId = "owner-p22-turn-b";
        const turnBKey = taskKey("direct-send", capableRemoteWorker.taskId, turnBReqId);
        // Start owner turn B directly on the capable remote worker.
        yield* coordinator.engine.run(personal.threadId, {
          action: "send",
          taskId: capableRemoteWorker.taskId,
          requestId: turnBReqId,
          text: "Owner newer turn B",
        });
        expect((yield* bridge.getAttachableWorker(capableRemoteWorker.taskId))?.status).toBe(
          "working",
        );
        // Simulate a delayed fenced `directCancel` wire call for older turn A hitting capable member!
        const fencedCancelReply = decodeJson(
          yield* capableMember.engine.receive(
            encodeJson({
              action: "directCancel",
              id: capableRemoteWorker.taskId,
              expectedRequestKey: turnAKey,
            }),
          ),
        ) as { readonly ok: boolean; readonly status?: string; readonly activeRequestKey?: string };
        expect(fencedCancelReply.ok).toBe(true);
        // Turn B stays `"working"` completely undisturbed!
        expect(fencedCancelReply.status).toBe("working");
        expect(fencedCancelReply.activeRequestKey).toBe(turnBKey);

        // Verify coordinator's own `cancelRoomWorker` includes `expectedRequestKey` on capable peer.
        expect(capableDirectCancelPayloads.some((p) => p.expectedRequestKey !== undefined)).toBe(
          true,
        );

        // Finish turn B cleanly.
        capableMember.setRunStatus(
          capableRemoteWorker.threadId,
          turnBKey,
          "completed",
          "Owner turn B completed cleanly",
        );
        yield* capableMember.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).at(-1)?.text,
        ).toContain("Owner turn B completed cleanly");

        // (2b) Legacy 2.12.0 peer without `directCancelFenced`: when a newer turn B is already
        //      active on the legacy peer while coordinator still thinks turn A is pending/active,
        //      `cancelRoomWorker` queries `directStatus` first and ABORTS without sending `directCancel`!
        const legacyTurnAReqId = "family-room-p22-legacy-a";
        const legacyTurnAKey = taskKey("direct-send", legacyRemoteWorker.taskId, legacyTurnAReqId);
        const legacyTurnBReqId = "owner-p22-legacy-b";
        const legacyTurnBKey = taskKey("direct-send", legacyRemoteWorker.taskId, legacyTurnBReqId);

        const legacyAWorking = yield* awaitWorkerWorking(legacyRemoteWorker.taskId).pipe(
          Effect.forkScoped,
        );
        const legacyAFiber = yield* bridge
          .invokeRoomWorker({
            workerId: legacyRemoteWorker.taskId,
            requestId: legacyTurnAReqId,
            prompt: "Legacy turn A",
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Fiber.join(legacyAWorking);

        // Complete turn A on the legacy member and start newer turn B directly on legacy member
        // (before coordinator polls turn B!).
        legacyMember.setRunStatus(legacyRemoteWorker.threadId, legacyTurnAKey, "completed", "A ok");
        yield* legacyMember.engine.tick;
        yield* legacyMember.engine.receive(
          encodeJson({
            action: "directSend",
            id: legacyRemoteWorker.taskId,
            requestId: legacyTurnBReqId,
            text: "Newer turn B on 2.12.0 peer",
          }),
        );

        const legacyCancelCountBefore = legacyDirectCancelCount;
        const legacyCancelRes = yield* bridge.cancelRoomWorker!({
          workerId: legacyRemoteWorker.taskId,
          requestId: legacyTurnAReqId,
        });
        expect(legacyCancelRes).toEqual({ confirmedTerminal: true });
        // MUST NOT have sent `directCancel` to the 2.12.0 peer because `directStatus` showed turn B!
        expect(legacyDirectCancelCount).toBe(legacyCancelCountBefore);

        // Verify turn B on the 2.12.0 peer is STILL `"working"`!
        const legacyStatusAfter = decodeJson(
          yield* legacyMember.engine.receive(
            encodeJson({ action: "directStatus", id: legacyRemoteWorker.taskId }),
          ),
        ) as { readonly status: string; readonly activeRequestKey?: string };
        expect(legacyStatusAfter.status).toBe("working");
        expect(legacyStatusAfter.activeRequestKey).toBe(legacyTurnBKey);

        // Finish turn B cleanly.
        legacyMember.setRunStatus(
          legacyRemoteWorker.threadId,
          legacyTurnBKey,
          "completed",
          "Legacy turn B finished untouched",
        );
        yield* legacyMember.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        yield* Fiber.join(legacyAFiber);

        // 3. [P2-3] Completed-before-cancel preserves status, reply, and deliverables.
        const p23ReqId = "family-room-p23-completed-with-deliverable";
        const p23Key = taskKey("direct-send", localWorker.taskId, p23ReqId);
        const noticesBeforeP23 = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;
        const p23Working = yield* awaitWorkerWorking(localWorker.taskId).pipe(Effect.forkScoped);
        const p23Fiber = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: p23ReqId,
            prompt: "Write deliverable before cancel",
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Fiber.join(p23Working);

        // Worker writes deliverable and finishes its native run BEFORE `cancelRoomWorker` arrives!
        const outputDir = NodePath.join(sparkRepoDir, PAVRA_OUTPUT_DIR_NAME, localWorker.taskId);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(outputDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(outputDir, "edits.txt"), "Real edits done!\n");
        });
        coordinator.setRunStatus(
          localWorker.threadId,
          p23Key,
          "completed",
          "Finished edits and wrote edits.txt before cancel",
        );

        const p23Cancel = yield* bridge.cancelRoomWorker!({
          workerId: localWorker.taskId,
          requestId: p23ReqId,
        });
        expect(p23Cancel).toEqual({ confirmedTerminal: true });
        yield* coordinator.engine.tick;
        yield* Fiber.join(p23Fiber);

        const p23Notices = coordinator.sentMessages.filter((m) => m.threadId === personal.threadId);
        expect(p23Notices.length).toBe(noticesBeforeP23 + 1);
        expect(p23Notices.at(-1)?.text).toContain('"status":"completed"');
        expect(p23Notices.at(-1)?.text).toContain(
          "Finished edits and wrote edits.txt before cancel",
        );
        expect(p23Notices.at(-1)?.text).toContain('"deliveredFiles":["edits.txt"]');

        // 4. [P2-4] Delivery remains recoverable until acknowledgeRoomWorkerDelivery:
        //    (4a) Acknowledged turn stays silent; (4b) pre-ack crash/revocation recovers to owner.
        const ackReqId = "family-room-p24-acked";
        const ackKey = taskKey("direct-send", localWorker.taskId, ackReqId);
        const noticesBeforeAck = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;
        const ackWorking = yield* awaitWorkerWorking(localWorker.taskId).pipe(Effect.forkScoped);
        const ackFiber = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: ackReqId,
            prompt: "Acknowledged room turn",
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(ackWorking);
        coordinator.setRunStatus(localWorker.threadId, ackKey, "completed", "Acked room reply");
        yield* coordinator.engine.tick;
        expect(yield* Fiber.join(ackFiber)).toBe("Acked room reply");
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).length,
        ).toBe(noticesBeforeAck);

        yield* bridge.acknowledgeRoomWorkerDelivery!({
          workerId: localWorker.taskId,
          requestId: ackReqId,
        });
        yield* bridge.clearSilentReturnKeys!([
          { workerId: localWorker.taskId, requestId: ackReqId },
        ]);
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).length,
        ).toBe(noticesBeforeAck);

        // (4b-local) Crash AFTER local worker settles, BEFORE `acknowledgeRoomWorkerDelivery` ->
        //            startup `clearSilentReturnKeys` recovers and delivers to owner personal chat!
        const crashLocalReqId = "family-room-p24-crash-local";
        const crashLocalKey = taskKey("direct-send", localWorker.taskId, crashLocalReqId);
        const noticesBeforeCrashLocal = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;
        const crashLocalWorking = yield* awaitWorkerWorking(localWorker.taskId).pipe(
          Effect.forkScoped,
        );
        const crashLocalFiber = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: crashLocalReqId,
            prompt: "Local turn crashing before room store commit",
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(crashLocalWorking);
        coordinator.setRunStatus(
          localWorker.threadId,
          crashLocalKey,
          "completed",
          "Recovered local outcome after pre-ack crash",
        );
        yield* coordinator.engine.tick;
        expect(yield* Fiber.join(crashLocalFiber)).toBe(
          "Recovered local outcome after pre-ack crash",
        );
        // Suppressed before ack/recovery:
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).length,
        ).toBe(noticesBeforeCrashLocal);

        // Simulate crash before `acknowledgeRoomWorkerDelivery` -> startup calls `clearSilentReturnKeys`!
        yield* bridge.clearSilentReturnKeys!([
          { workerId: localWorker.taskId, requestId: crashLocalReqId },
        ]);
        yield* coordinator.engine.tick;
        const noticesAfterCrashLocal = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        );
        expect(noticesAfterCrashLocal.length).toBe(noticesBeforeCrashLocal + 1);
        expect(noticesAfterCrashLocal.at(-1)?.text).toContain(
          "Recovered local outcome after pre-ack crash",
        );

        // (4b-remote) Revocation AFTER remote worker settles, BEFORE `acknowledgeRoomWorkerDelivery` ->
        //             `cancelRoomWorker` recovers and delivers to owner personal chat!
        const revokeRemoteReqId = "family-room-p24-revoke-remote";
        const revokeRemoteKey = taskKey(
          "direct-send",
          capableRemoteWorker.taskId,
          revokeRemoteReqId,
        );
        const noticesBeforeRevokeRemote = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;
        const revokeRemoteWorking = yield* awaitWorkerWorking(capableRemoteWorker.taskId).pipe(
          Effect.forkScoped,
        );
        const revokeRemoteFiber = yield* bridge
          .invokeRoomWorker({
            workerId: capableRemoteWorker.taskId,
            requestId: revokeRemoteReqId,
            prompt: "Remote turn revoked before room store commit",
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(revokeRemoteWorking);
        capableMember.setRunStatus(
          capableRemoteWorker.threadId,
          revokeRemoteKey,
          "completed",
          "Recovered remote outcome after pre-ack revocation",
        );
        yield* capableMember.engine.tick;
        yield* coordinator.engine.tick;
        expect(yield* Fiber.join(revokeRemoteFiber)).toBe(
          "Recovered remote outcome after pre-ack revocation",
        );
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).length,
        ).toBe(noticesBeforeRevokeRemote);

        // Revocation fires `cancelRoomWorker` before `acknowledgeRoomWorkerDelivery` -> owner receives it!
        const revokeRemoteCancel = yield* bridge.cancelRoomWorker!({
          workerId: capableRemoteWorker.taskId,
          requestId: revokeRemoteReqId,
        });
        expect(revokeRemoteCancel).toEqual({ confirmedTerminal: true });
        yield* coordinator.engine.tick;
        const noticesAfterRevokeRemote = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        );
        expect(noticesAfterRevokeRemote.length).toBe(noticesBeforeRevokeRemote + 1);
        expect(noticesAfterRevokeRemote.at(-1)?.text).toContain(
          "Recovered remote outcome after pre-ack revocation",
        );
      }),
    ),
);

it.effect(
  "enforces adversarial Phase 2 sign-off fixes: late-committed remote turn across sync ticks & durable cancel tombstones (P2-3), fresh capabilities probe & no-bypass downgrade fencing in cancelRoomWorker + sync (P2-4), transient inspection error during cancel (P2-5), durable pavra-room-deliveries.json receipts across subsequent personal sends (P2-6), and crash recovery of local gen N+1 outbox lag (P2-7 Window 3)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkRepoDir = yield* Effect.acquireRelease(
          Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-p2-final-spark-")),
          ),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const capableRepoDir = yield* Effect.acquireRelease(
          Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-p2-final-cap-")),
          ),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const legacyRepoDir = yield* Effect.acquireRelease(
          Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-p2-final-leg-")),
          ),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );

        const sparkProjId = ProjectId.make("proj-spark-p2final");
        const capableProjId = ProjectId.make("proj-cap-p2final");
        const legacyProjId = ProjectId.make("proj-leg-p2final");
        const capSecret = "c1".repeat(32);
        const legSecret = "d1".repeat(32);

        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          coordinatorGrantsV2: true,
          projects: [sparkProjId],
          members: [
            { name: "CapableMac", secretHex: capSecret },
            { name: "LegacyMac", secretHex: legSecret },
          ],
        });
        const capablePeer = coordinatorNetwork.members[0]!;
        const legacyPeer = coordinatorNetwork.members[1]!;
        const capableNetwork = buildNetwork({
          role: "member",
          name: "CapableMac",
          secretHex: capSecret,
          coordinatorDigest: "c4".repeat(32),
          projects: [capableProjId],
        });
        const legacyNetwork = buildNetwork({
          role: "member",
          name: "LegacyMac",
          secretHex: legSecret,
          coordinatorDigest: "d4".repeat(32),
          projects: [legacyProjId],
        });

        let capableDowngradedTo212 = false;
        let capableDirectCancelCountWhenDowngraded = 0;
        let dropCapableSendReqId: string | null = null;
        let savedCapableDroppedSendBody: string | null = null;
        let dropLegacySendReqId: string | null = null;
        let savedLegacyDroppedSendBody: string | null = null;
        let failProjectionOnceThreadId: ThreadId | null = null;

        const capableMember = yield* makeHarness({
          network: capableNetwork,
          supervisorBinding: null,
          projects: [
            {
              id: capableProjId,
              title: "Capable Repo",
              workspaceRoot: capableRepoDir,
              deletedAt: null,
              archivedAt: null,
            },
          ],
        });
        const legacyMember = yield* makeHarness({
          network: legacyNetwork,
          supervisorBinding: null,
          projects: [
            {
              id: legacyProjId,
              title: "Legacy Repo",
              workspaceRoot: legacyRepoDir,
              deletedAt: null,
              archivedAt: null,
            },
          ],
        });

        const makePeerSender =
          (
            capableEngineRef: () => typeof capableMember.engine,
            legacyEngineRef: () => typeof legacyMember.engine,
          ): PavraTaskEngine.PavraPeerSender =>
          (peer, body) =>
            Effect.gen(function* () {
              const req = decodeJson(body) as {
                readonly action?: string;
                readonly id?: string;
                readonly requestId?: string;
                readonly expectedRequestKey?: string;
              };
              if (peer.id === capablePeer.id) {
                if (req.action === "directSend" && req.requestId === dropCapableSendReqId) {
                  dropCapableSendReqId = null;
                  savedCapableDroppedSendBody = body;
                  return yield* new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Target machine timed out.",
                  });
                }
                if (capableDowngradedTo212) {
                  // Simulate exact 2.12.0 peer: omits `directCancelFenced` in capabilities and
                  // silently strips unknown `expectedRequestKey` on `directCancel`!
                  if (req.action === "capabilities") {
                    return encodeJson({
                      ok: true,
                      directWorkers: true,
                      machineNotes: true,
                      probe: true,
                    });
                  }
                  if (req.action === "directCancel") {
                    capableDirectCancelCountWhenDowngraded += 1;
                    return yield* capableEngineRef().receive(
                      encodeJson({ action: "directCancel", id: req.id }),
                    );
                  }
                }
                return yield* capableEngineRef().receive(body);
              }
              if (req.action === "directSend" && req.requestId === dropLegacySendReqId) {
                dropLegacySendReqId = null;
                savedLegacyDroppedSendBody = body;
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Target machine timed out.",
                });
              }
              if (req.action === "capabilities") {
                return encodeJson({
                  ok: true,
                  directWorkers: true,
                  machineNotes: true,
                  probe: true,
                });
              }
              if (req.action === "directCancel") {
                // Exact 2.12.0 decoder strips unknown fields (never accepts `expectedRequestKey`).
                expect(req.expectedRequestKey).toBeUndefined();
              }
              return yield* legacyEngineRef().receive(body);
            });

        let activeCapableEngine = capableMember.engine;
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            {
              id: sparkProjId,
              title: "Spark Repo",
              workspaceRoot: sparkRepoDir,
              deletedAt: null,
              archivedAt: null,
            },
          ],
          onGetThreadProjection: (threadId) =>
            Effect.suspend(() => {
              if (failProjectionOnceThreadId === threadId) {
                failProjectionOnceThreadId = null;
                return Effect.fail(
                  new OrchestrationDispatchCommandError({
                    message: "Transient thread projection timeout",
                  }),
                );
              }
              return Effect.void;
            }),
          peerSender: makePeerSender(
            () => activeCapableEngine,
            () => legacyMember.engine,
          ),
        });
        const personal = coordinator.personalBinding!;
        const bridge = coordinator.engine.familyWorkerBridge;

        const dispatchAndSettle = (
          machineId: string,
          projectId: ProjectId,
          requestId: string,
          workerName: string,
          targetHarness: typeof coordinator,
        ) =>
          Effect.gen(function* () {
            const dispatched = decodeJson(
              (yield* coordinator.engine.run(personal.threadId, {
                action: "dispatch",
                machineId,
                requestId,
                workerName,
                projectId,
                text: `Init ${workerName}`,
              })).message,
            ) as { readonly taskId: string; readonly threadId: ThreadId };
            targetHarness.setRunStatus(
              dispatched.threadId,
              taskKey("direct-start", dispatched.taskId),
              "completed",
              `Init ${workerName} ok`,
            );
            yield* targetHarness.engine.tick;
            yield* coordinator.engine.tick;
            yield* coordinator.engine.tick;
            return dispatched;
          });

        const localWorker = yield* dispatchAndSettle(
          coordinatorNetwork.id,
          sparkProjId,
          "p2final-init-local",
          "local-worker",
          coordinator,
        );
        const capableWorker = yield* dispatchAndSettle(
          capablePeer.id,
          capableProjId,
          "p2final-init-cap",
          "cap-worker",
          capableMember,
        );
        const legacyWorker = yield* dispatchAndSettle(
          legacyPeer.id,
          legacyProjId,
          "p2final-init-leg",
          "leg-worker",
          legacyMember,
        );

        const awaitWorkerWorking = (workerId: string) =>
          coordinator.engine.subscribe(personal.threadId).pipe(
            Stream.filter((tasks) =>
              tasks.some((task) => task.id === workerId && task.status === "working"),
            ),
            Stream.runHead,
          );

        // 1. [P2-3] Exact 4-step delayed-commit regression for BOTH legacy & capable peers:
        //    (1a) Legacy peer: transient send fail -> extra coordinator `sync` tick (MUST NOT
        //         clear pendingSendKey or settle watcher!) -> delayed send commits (`Working`) ->
        //         retry `cancelRoomWorker` catches and cancels it!
        expect(PavraTaskEngine.DEFAULT_PENDING_SEND_UNCERTAINTY_MS).toBe(120_000);
        expect(yield* PavraTaskEngine.PavraPendingSendUncertaintyMs).toBe(120_000);
        const p23LegacyReqId = "family-room-p23-legacy-delayed";
        dropLegacySendReqId = p23LegacyReqId;
        let legacyTimedOutRes: { readonly confirmedTerminal: boolean } | null = null;
        let legacySettledFired = false;

        const legacyDropOutcome = yield* Effect.result(
          bridge.invokeRoomWorker({
            workerId: legacyWorker.taskId,
            requestId: p23LegacyReqId,
            prompt: "Delayed commit on legacy 2.12.0 peer",
            roomTrigger: { authorKind: "member", roomTitle: "Family Plan" },
            onTimedOut: (res) => {
              legacyTimedOutRes = res;
            },
            onSettled: () => {
              legacySettledFired = true;
            },
          }),
        );
        expect(Result.isFailure(legacyDropOutcome)).toBe(true);
        expect(legacyTimedOutRes).toEqual({ confirmedTerminal: false });
        expect(legacySettledFired).toBe(false);
        expect(savedLegacyDroppedSendBody).not.toBeNull();

        // Step 2: Extra coordinator `sync` tick sees legacy peer `Completed` at old generation!
        // MUST keep `pendingSendKey` set AND keep watcher active (NOT abandon!).
        yield* coordinator.engine.tick;
        expect(legacySettledFired).toBe(false);
        const legLedgerAfterTick = (yield* coordinator.readRawLedger()) as {
          readonly outbox: ReadonlyArray<{
            readonly id: string;
            readonly pendingSendKey?: string;
          }>;
        };
        expect(
          legLedgerAfterTick.outbox.find((r) => r.id === legacyWorker.taskId)?.pendingSendKey,
        ).toBe(taskKey("direct-send", legacyWorker.taskId, p23LegacyReqId));

        // Step 3: Delayed `directSend` now arrives and commits (`Working`) on legacy peer!
        yield* legacyMember.engine.receive(savedLegacyDroppedSendBody!);

        // Step 4: Retry `cancelRoomWorker` detects the late-committed turn (`Working`) and cancels it!
        const legRetryCancel = yield* bridge.cancelRoomWorker!({
          workerId: legacyWorker.taskId,
          requestId: p23LegacyReqId,
        });
        expect(legRetryCancel).toEqual({ confirmedTerminal: false });
        yield* legacyMember.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        expect(legacySettledFired).toBe(true);
        expect((yield* bridge.getAttachableWorker(legacyWorker.taskId))?.status).toBe("cancelled");

        // (1b) Capable peer (`directCancelFenced: true`): durable tombstone survives peer restart
        //      and rejects a delayed `directSend` as terminal `"cancelled"` without starting a run!
        const p23CapReqId = "family-room-p23-capable-tombstone";
        dropCapableSendReqId = p23CapReqId;
        let capTimedOutRes: { readonly confirmedTerminal: boolean } | null = null;
        const capDropOutcome = yield* Effect.result(
          bridge.invokeRoomWorker({
            workerId: capableWorker.taskId,
            requestId: p23CapReqId,
            prompt: "Delayed commit on capable peer",
            roomTrigger: { authorKind: "member", roomTitle: "Family Plan" },
            onTimedOut: (res) => {
              capTimedOutRes = res;
            },
          }),
        );
        expect(Result.isFailure(capDropOutcome)).toBe(true);
        expect(capTimedOutRes).toEqual({ confirmedTerminal: true });
        expect(savedCapableDroppedSendBody).not.toBeNull();

        // Restart the capable peer from disk to prove the cancel tombstone is durable (`0o600`)!
        const fencingPath = NodePath.join(capableMember.secretsDir, "pavra-tasks-fencing.json");
        if (process.getuid !== undefined) {
          expect((yield* Effect.promise(() => NodeFSP.stat(fencingPath))).mode & 0o777).toBe(0o600);
        }
        activeCapableEngine = yield* capableMember.recreateEngine();
        const delayedCapSendRes = decodeJson(
          yield* activeCapableEngine.receive(savedCapableDroppedSendBody!),
        ) as {
          readonly ok: boolean;
          readonly status?: string;
          readonly activeRequestKey?: string;
          readonly fencedRejectRecorded?: boolean;
        };
        expect(delayedCapSendRes.ok).toBe(true);
        expect(delayedCapSendRes.status).toBe("cancelled");
        expect(delayedCapSendRes.activeRequestKey).toBe(
          taskKey("direct-send", capableWorker.taskId, p23CapReqId),
        );
        expect(delayedCapSendRes.fencedRejectRecorded).toBe(true);
        // Verify worker did NOT start a run!
        const capStatusAfterDelayed = decodeJson(
          yield* activeCapableEngine.receive(
            encodeJson({ action: "directStatus", id: capableWorker.taskId }),
          ),
        ) as { readonly status: string };
        expect(capStatusAfterDelayed.status).toBe("completed");

        // 2. [P2-4] Downgrade cached capable peer to 2.12.0 after ordinary RPCs; cancel via BOTH
        //    `cancelRoomWorker` and `sync` while newer owner turn B runs -> turn B stays untouched.
        yield* coordinator.engine.run(personal.threadId, {
          action: "projects",
          machineId: capablePeer.id,
        });
        yield* TestClock.adjust("45 seconds");
        yield* coordinator.engine.run(personal.threadId, {
          action: "projects",
          machineId: capablePeer.id,
        });

        // Start room turn A on capable peer while still capable, then downgrade peer to 2.12.0!
        const p24TurnAReqId = "family-room-p24-turn-a";
        const p24TurnAKey = taskKey("direct-send", capableWorker.taskId, p24TurnAReqId);
        const p24TurnBReqId = "owner-p24-turn-b";
        const p24TurnBKey = taskKey("direct-send", capableWorker.taskId, p24TurnBReqId);
        const p24AWorking = yield* awaitWorkerWorking(capableWorker.taskId).pipe(Effect.forkScoped);
        const p24AFiber = yield* bridge
          .invokeRoomWorker({
            workerId: capableWorker.taskId,
            requestId: p24TurnAReqId,
            prompt: "Room turn A before downgrade",
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Fiber.join(p24AWorking);

        // Complete turn A on the peer and start newer owner turn B directly on the peer (before
        // coordinator observes turn B), AND downgrade peer to 2.12.0!
        capableMember.setRunStatus(capableWorker.threadId, p24TurnAKey, "completed", "Turn A ok");
        yield* activeCapableEngine.tick;
        yield* activeCapableEngine.receive(
          encodeJson({
            action: "directSend",
            id: capableWorker.taskId,
            requestId: p24TurnBReqId,
            text: "Newer owner turn B",
          }),
        );
        capableDowngradedTo212 = true;
        capableDirectCancelCountWhenDowngraded = 0;

        // (2a) Trigger cancellation via `cancelRoomWorker` -> fresh capabilities probe detects
        //      downgrade -> queries `directStatus` -> sees turn B -> ZERO `directCancel` sent!
        const p24CancelViaBridge = yield* bridge.cancelRoomWorker!({
          workerId: capableWorker.taskId,
          requestId: p24TurnAReqId,
        });
        expect(p24CancelViaBridge).toEqual({ confirmedTerminal: true });
        expect(capableDirectCancelCountWhenDowngraded).toBe(0);

        // (2b) Now ALSO trigger cancellation via `sync` (putting coordinator outbox into
        //      `cancelling` for old turn A via personal `action: "cancel"`!) -> `sync` uses the
        //      shared fresh-probed `sendFencedRemoteDirectCancel` -> ZERO `directCancel` sent!
        yield* coordinator.engine.run(personal.threadId, {
          action: "cancel",
          taskId: capableWorker.taskId,
        });
        yield* coordinator.engine.tick;
        expect(capableDirectCancelCountWhenDowngraded).toBe(0);

        // Verify owner turn B on the downgraded 2.12.0 peer is STILL `"working"` untouched!
        const capStatusTurnB = decodeJson(
          yield* activeCapableEngine.receive(
            encodeJson({ action: "directStatus", id: capableWorker.taskId }),
          ),
        ) as { readonly status: string; readonly activeRequestKey?: string };
        expect(capStatusTurnB.status).toBe("working");
        expect(capStatusTurnB.activeRequestKey).toBe(p24TurnBKey);

        // Finish turn B cleanly and restore peer to capable mode.
        capableMember.setRunStatus(
          capableWorker.threadId,
          p24TurnBKey,
          "completed",
          "Owner turn B survived downgrade cancel!",
        );
        yield* activeCapableEngine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        yield* Fiber.join(p24AFiber);
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).at(-1)?.text,
        ).toContain("Owner turn B survived downgrade cancel!");
        capableDowngradedTo212 = false;

        // 3. [P2-5] Transient `getThreadProjection` failure during cancel MUST keep worker in
        //    `"cancelling"` with `confirmedTerminal: false`, then next tick/retry commits true
        //    `status: "completed"` with real reply and `.pavra-output/<taskId>/` deliverables!
        const p25ReqId = "family-room-p25-transient-inspect";
        const p25Key = taskKey("direct-send", localWorker.taskId, p25ReqId);
        const noticesBeforeP25 = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;
        const p25Working = yield* awaitWorkerWorking(localWorker.taskId).pipe(Effect.forkScoped);
        const p25Fiber = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: p25ReqId,
            prompt: "Produce deliverable before transient inspect failure",
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Fiber.join(p25Working);

        const p25OutputDir = NodePath.join(sparkRepoDir, PAVRA_OUTPUT_DIR_NAME, localWorker.taskId);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(p25OutputDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(p25OutputDir, "report.txt"), "True deliverable!\n");
        });
        coordinator.setRunStatus(
          localWorker.threadId,
          p25Key,
          "completed",
          "Real completed reply preserved despite transient inspect error",
        );

        // Inject ONE transient `getThreadProjection` failure during cancel!
        failProjectionOnceThreadId = localWorker.threadId;
        const p25Cancel1 = yield* bridge.cancelRoomWorker!({
          workerId: localWorker.taskId,
          requestId: p25ReqId,
        });
        expect(p25Cancel1).toEqual({ confirmedTerminal: false });
        expect((yield* bridge.getAttachableWorker(localWorker.taskId))?.status).toBe("cancelling");

        // Next tick / retry succeeds and commits real `"completed"` status + reply + deliverables!
        const p25Cancel2 = yield* bridge.cancelRoomWorker!({
          workerId: localWorker.taskId,
          requestId: p25ReqId,
        });
        expect(p25Cancel2).toEqual({ confirmedTerminal: true });
        yield* coordinator.engine.tick;
        yield* Fiber.join(p25Fiber);
        expect((yield* bridge.getAttachableWorker(localWorker.taskId))?.status).toBe("completed");
        const p25Notices = coordinator.sentMessages.filter((m) => m.threadId === personal.threadId);
        expect(p25Notices.length).toBe(noticesBeforeP25 + 1);
        expect(p25Notices.at(-1)?.text).toContain('"status":"completed"');
        expect(p25Notices.at(-1)?.text).toContain(
          "Real completed reply preserved despite transient inspect error",
        );
        expect(p25Notices.at(-1)?.text).toContain('"deliveredFiles":["report.txt"]');

        // 4. [P2-6] Settle room turn A (unacknowledged) -> start personal follow-up turn B ->
        //    simulate room A persistence failure -> `clearSilentReturnKeys(A)` delivers A's exact
        //    result from `pavra-room-deliveries.json` without disrupting B (and is idempotent)!
        const p26TurnAReqId = "family-room-p26-turn-a";
        const p26TurnAKey = taskKey("direct-send", localWorker.taskId, p26TurnAReqId);
        const p26TurnBReqId = "owner-p26-turn-b";
        const p26TurnBKey = taskKey("direct-send", localWorker.taskId, p26TurnBReqId);
        const noticesBeforeP26 = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;

        const p26AWorking = yield* awaitWorkerWorking(localWorker.taskId).pipe(Effect.forkScoped);
        const p26AFiber = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: p26TurnAReqId,
            prompt: "Room turn A before personal follow-up B",
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(p26AWorking);

        coordinator.setRunStatus(
          localWorker.threadId,
          p26TurnAKey,
          "completed",
          "Turn A exact unacknowledged result",
        );
        yield* coordinator.engine.tick;
        expect(yield* Fiber.join(p26AFiber)).toBe("Turn A exact unacknowledged result");
        // Verify durable 0o600 receipt sidecar exists in stateDir!
        const roomDeliveriesPath = NodePath.join(
          coordinator.serverConfig.stateDir,
          "pavra-room-deliveries.json",
        );
        if (process.getuid !== undefined) {
          expect((yield* Effect.promise(() => NodeFSP.stat(roomDeliveriesPath))).mode & 0o777).toBe(
            0o600,
          );
        }

        // Start personal follow-up turn B BEFORE acknowledging turn A!
        yield* coordinator.engine.run(personal.threadId, {
          action: "send",
          taskId: localWorker.taskId,
          requestId: p26TurnBReqId,
          text: "Personal follow-up B",
        });
        expect((yield* bridge.getAttachableWorker(localWorker.taskId))?.status).toBe("working");

        // Room A persistence fails -> `clearSilentReturnKeys(A)` delivers A's exact result to
        // personal chat WITHOUT disrupting turn B!
        yield* bridge.clearSilentReturnKeys!([
          { workerId: localWorker.taskId, requestId: p26TurnAReqId },
        ]);
        const noticesAfterP26Clear = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        );
        expect(noticesAfterP26Clear.length).toBe(noticesBeforeP26 + 1);
        expect(noticesAfterP26Clear.at(-1)?.text).toContain("Turn A exact unacknowledged result");
        // Turn B is STILL working undisturbed!
        expect((yield* bridge.getAttachableWorker(localWorker.taskId))?.status).toBe("working");

        // Idempotency check: second `clearSilentReturnKeys(A)` does NOT double-deliver!
        yield* bridge.clearSilentReturnKeys!([
          { workerId: localWorker.taskId, requestId: p26TurnAReqId },
        ]);
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).length,
        ).toBe(noticesBeforeP26 + 1);

        // Finish turn B cleanly and confirm B delivers too!
        coordinator.setRunStatus(
          localWorker.threadId,
          p26TurnBKey,
          "completed",
          "Personal turn B completed cleanly",
        );
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        const noticesAfterP26B = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        );
        expect(noticesAfterP26B.length).toBe(noticesBeforeP26 + 2);
        expect(noticesAfterP26B.at(-1)?.text).toContain("Personal turn B completed cleanly");

        // 5. [P2-7 Window 3] Crash AFTER local direct worker commits gen N+1 BEFORE coordinator
        //    outbox commits gen N+1 -> startup + sync reconcile outbox from `directWorkers`
        //    even when `outbox.returned === true`, delivering both personal & room outcomes!
        const rawBeforeW3 = (yield* coordinator.readRawLedger()) as {
          readonly version: 1;
          readonly machineId: string;
          readonly inbox: unknown[];
          readonly outbox: Array<Record<string, unknown>>;
          readonly directWorkers: Array<Record<string, unknown>>;
        };
        const localOutboxBeforeW3 = rawBeforeW3.outbox.find((r) => r.id === localWorker.taskId)!;
        const localDirectBeforeW3 = rawBeforeW3.directWorkers.find(
          (r) => r.id === localWorker.taskId,
        )!;
        const prevGen = (localOutboxBeforeW3.activeGeneration as number | undefined) ?? 0;
        const w3PersonalKey = taskKey("direct-send", localWorker.taskId, "w3-personal-crash");

        // Simulate crash: `directWorkers` already committed gen N+1 (`completed`), while `outbox`
        // is STILL stuck at gen N with `returned: true`!
        yield* coordinator.writeRawLedger({
          ...rawBeforeW3,
          directWorkers: rawBeforeW3.directWorkers.map((d) =>
            d.id === localWorker.taskId
              ? {
                  ...d,
                  status: "completed",
                  runGeneration: prevGen + 1,
                  activeRequestKey: w3PersonalKey,
                  result: "Recovered local gen N+1 personal outcome!",
                }
              : d,
          ),
          outbox: rawBeforeW3.outbox.map((o) =>
            o.id === localWorker.taskId
              ? {
                  ...o,
                  status: "completed",
                  returned: true,
                  activeGeneration: prevGen,
                }
              : o,
          ),
        });

        const noticesBeforeW3Personal = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;
        const restartedCoord1 = yield* coordinator.recreateEngine();
        yield* restartedCoord1.tick;
        const noticesAfterW3Personal = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        );
        expect(noticesAfterW3Personal.length).toBe(noticesBeforeW3Personal + 1);
        expect(noticesAfterW3Personal.at(-1)?.text).toContain(
          "Recovered local gen N+1 personal outcome!",
        );

        // Sub-case (5b): Room turn gen N+2 crashed after `directWorkers` committed gen N+2 while
        // `outbox` still has `returned: true`, `activeGeneration: prevGen + 1`, and staged
        // `silentReturnKey: w3RoomKey` -> startup saves receipt to `pavra-room-deliveries.json`
        // (stays silent before fallback), then `clearSilentReturnKeys` delivers it to personal chat!
        const w3RoomReqId = "family-room-w3-room-crash";
        const w3RoomKey = taskKey("direct-send", localWorker.taskId, w3RoomReqId);
        const rawBeforeW3Room = (yield* coordinator.readRawLedger()) as {
          readonly version: 1;
          readonly machineId: string;
          readonly inbox: unknown[];
          readonly outbox: Array<Record<string, unknown>>;
          readonly directWorkers: Array<Record<string, unknown>>;
        };
        expect(localDirectBeforeW3).toBeDefined();
        yield* coordinator.writeRawLedger({
          ...rawBeforeW3Room,
          directWorkers: rawBeforeW3Room.directWorkers.map((d) =>
            d.id === localWorker.taskId
              ? {
                  ...d,
                  status: "completed",
                  runGeneration: prevGen + 2,
                  activeRequestKey: w3RoomKey,
                  result: "Recovered local gen N+2 room outcome!",
                }
              : d,
          ),
          outbox: rawBeforeW3Room.outbox.map((o) =>
            o.id === localWorker.taskId
              ? {
                  ...o,
                  status: "completed",
                  returned: true,
                  activeGeneration: prevGen + 1,
                  silentReturnKey: w3RoomKey,
                }
              : o,
          ),
        });

        const noticesBeforeW3Room = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;
        const restartedCoord2 = yield* coordinator.recreateEngine();
        yield* restartedCoord2.tick;
        // Suppressed while awaiting room ack or orphan cleanup!
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).length,
        ).toBe(noticesBeforeW3Room);

        // Orphan reconciliation calls `clearSilentReturnKeys` -> delivers gen N+2 room outcome!
        yield* restartedCoord2.familyWorkerBridge.clearSilentReturnKeys!([
          { workerId: localWorker.taskId, requestId: w3RoomReqId },
        ]);
        const noticesAfterW3Room = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        );
        expect(noticesAfterW3Room.length).toBe(noticesBeforeW3Room + 1);
        expect(noticesAfterW3Room.at(-1)?.text).toContain("Recovered local gen N+2 room outcome!");
      }),
    ),
);

it.effect(
  "fixes remaining Phase 2 engine findings: in-flight dispatch reservation & crash recovery (P1-2), busy rejection & explicit requestKey sync matching (P1-3), single-delivery personal fallback across crashes (P2-6), non-swallowed ack errors (P2-7), legacy check-to-cancel lock (P2-8), and zero-eviction backpressure with replay-bound tombstone pruning (P2-9)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-20T12:00:00.000Z"));
        const coordProjId = ProjectId.make("proj-coord-final10");
        const memberProjId = ProjectId.make("proj-member-final10");
        const memberSecret = "66".repeat(32);

        const coordNet = buildNetwork({
          role: "coordinator",
          name: "Spark",
          coordinatorGrantsV2: true,
          projects: [coordProjId],
          members: [{ name: "Mac", secretHex: memberSecret }],
        });
        const macPeer = coordNet.members[0]!;
        const memberNet = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: memberSecret,
          coordinatorDigest: "77".repeat(32),
          projects: [memberProjId],
        });

        let sendHookPause: {
          readonly matchMessageId: MessageId;
          readonly entered: Deferred.Deferred<void>;
          readonly release: Deferred.Deferred<void>;
        } | null = null;

        const member = yield* makeHarness({
          network: memberNet,
          supervisorBinding: null,
          projects: [{ id: memberProjId, title: "Member Repo", deletedAt: null, archivedAt: null }],
          onSendToThread: (input) => {
            if (sendHookPause !== null && input.messageId === sendHookPause.matchMessageId) {
              const hook = sendHookPause;
              return Deferred.succeed(hook.entered, undefined).pipe(
                Effect.andThen(Deferred.await(hook.release)),
              );
            }
            return Effect.void;
          },
        });

        const coordinator = yield* makeHarness({
          network: coordNet,
          projects: [{ id: coordProjId, title: "Coord Repo", deletedAt: null, archivedAt: null }],
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        const personal = coordinator.personalBinding!;
        const bridge = coordinator.engine.familyWorkerBridge;
        const awaitWorkerWorking = (engine: typeof coordinator.engine, workerId: string) =>
          engine.subscribe(personal.threadId).pipe(
            Stream.filter((tasks) =>
              tasks.some((task) => task.id === workerId && task.status === "working"),
            ),
            Stream.runHead,
          );

        // Dispatch a remote worker on Mac and a local worker on Spark, settling both.
        const remoteWorker = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: macPeer.id,
            requestId: "final10-remote-init",
            workerName: "remote-coder",
            projectId: memberProjId,
            text: "Initial remote work",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };
        const remoteInitKey = taskKey("direct-start", remoteWorker.taskId);
        member.setRunStatus(remoteWorker.threadId, remoteInitKey, "completed", "Remote init done");
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        const localWorker = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordNet.id,
            requestId: "final10-local-init",
            workerName: "local-coder",
            projectId: coordProjId,
            text: "Initial local work",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };
        const localInitKey = taskKey("direct-start", localWorker.taskId);
        coordinator.setRunStatus(
          localWorker.threadId,
          localInitKey,
          "completed",
          "Local init done",
        );
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        // 1. [P1-2a] Racing `localDirectCancel` while paused in `native.sendDirectFollowUp`
        // persists `pendingDispatches` and returns `fencedRejectRecorded: false` until settled.
        const p12ReqId = "family-room-p12-race";
        const p12Key = taskKey("direct-send", remoteWorker.taskId, p12ReqId);
        const p12Entered = yield* Deferred.make<void>();
        const p12Release = yield* Deferred.make<void>();
        sendHookPause = {
          matchMessageId: MessageId.make("pavra-message-" + p12Key),
          entered: p12Entered,
          release: p12Release,
        };

        const racingSendFiber = yield* member.engine
          .receive(
            encodeJson({
              action: "directSend",
              id: remoteWorker.taskId,
              requestId: p12ReqId,
              text: "Room request racing with cancel",
              origin: "room",
            }),
          )
          .pipe(Effect.forkScoped);

        yield* Deferred.await(p12Entered);

        // Durable `pendingDispatches[workerId]` MUST already exist on disk BEFORE native finishes!
        const memberFencingStore = taskFencingStore(member.serverConfig.secretsDir, memberNet.id);
        const fencingDuringSend = yield* Effect.promise(() => memberFencingStore.read());
        expect(fencingDuringSend.pendingDispatches?.[remoteWorker.taskId]?.requestKey).toBe(p12Key);

        // Racing `directCancel(expectedRequestKey = p12Key)` arrives while paused inside send!
        const racingCancelReply = decodeJson(
          yield* member.engine.receive(
            encodeJson({
              action: "directCancel",
              id: remoteWorker.taskId,
              expectedRequestKey: p12Key,
            }),
          ),
        ) as {
          readonly ok: true;
          readonly status: string;
          readonly activeRequestKey?: string;
          readonly fencedRejectRecorded?: boolean;
        };
        expect(racingCancelReply.ok).toBe(true);
        expect(racingCancelReply.status).toBe("cancelling");
        expect(racingCancelReply.activeRequestKey).toBe(p12Key);
        expect(racingCancelReply.fencedRejectRecorded).toBe(false);

        const fencingAfterCancel = yield* Effect.promise(() => memberFencingStore.read());
        expect(fencingAfterCancel.pendingDispatches?.[remoteWorker.taskId]?.cancelRequested).toBe(
          true,
        );

        // Release `native.sendDirectFollowUp`: commits turn, clears `pendingDispatches`,
        // transitions to `cancelling`, and interrupts the native run!
        sendHookPause = null;
        yield* Deferred.succeed(p12Release, undefined);
        const sendReplyAfterCancel = decodeJson(yield* Fiber.join(racingSendFiber)) as {
          readonly ok: true;
          readonly status: string;
          readonly activeRequestKey?: string;
        };
        expect(sendReplyAfterCancel.ok).toBe(true);
        expect(sendReplyAfterCancel.activeRequestKey).toBe(p12Key);
        expect(
          sendReplyAfterCancel.status === "cancelling" ||
            sendReplyAfterCancel.status === "cancelled",
        ).toBe(true);
        yield* member.engine.tick;
        const memberAfterSettle = decodeJson(
          yield* member.engine.receive(
            encodeJson({ action: "directStatus", id: remoteWorker.taskId }),
          ),
        ) as { readonly status: string; readonly activeRequestKey?: string };
        expect(memberAfterSettle.status).toBe("cancelled");
        expect(memberAfterSettle.activeRequestKey).toBe(p12Key);
        expect(
          (yield* Effect.promise(() => memberFencingStore.read())).pendingDispatches,
        ).toBeUndefined();

        // Sync coordinator outbox up to date with member.
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        // 2. [P1-2b] Startup recovery for a lingering `pendingDispatches[workerId]` reconciles
        // against `native.inspectDirectWorker` and tracks/interrupts the active native run.
        const p12CrashReqId = "family-room-p12-crash";
        const p12CrashKey = taskKey("direct-send", remoteWorker.taskId, p12CrashReqId);
        const memberThread = member.threads.get(remoteWorker.threadId)!;
        memberThread.runs.push(
          makeFakeRun(
            remoteWorker.threadId,
            MessageId.make("pavra-message-" + p12CrashKey),
            memberThread.runs.length + 1,
            "running",
          ),
        );
        const curMemberFencing = yield* Effect.promise(() => memberFencingStore.read());
        yield* Effect.promise(() =>
          memberFencingStore.write({
            ...curMemberFencing,
            pendingDispatches: {
              [remoteWorker.taskId]: {
                requestKey: p12CrashKey,
                requestId: p12CrashReqId,
                generation: 99,
                startedAt: "2026-12-20T12:00:05.000Z",
                text: "Crash between sendToThread and ledger commit",
                origin: "room",
                cancelRequested: true,
              },
            },
          }),
        );

        const restartedMember = yield* member.recreateEngine();
        yield* restartedMember.tick;
        const statusAfterCrashReconcile = decodeJson(
          yield* restartedMember.receive(
            encodeJson({ action: "directStatus", id: remoteWorker.taskId }),
          ),
        ) as {
          readonly status: string;
          readonly activeRequestKey?: string;
          readonly runGeneration?: number;
        };
        expect(statusAfterCrashReconcile.activeRequestKey).toBe(p12CrashKey);
        expect(statusAfterCrashReconcile.runGeneration).toBeGreaterThanOrEqual(99);
        expect(statusAfterCrashReconcile.status).toBe("cancelled");
        expect(
          (yield* Effect.promise(() => memberFencingStore.read())).pendingDispatches,
        ).toBeUndefined();

        // Point coordinator at restarted member and sync.
        coordinator.setPeerSender((_peer, body) => restartedMember.receive(body));
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        // 3. [P1-3] Reject distinct personal send B while room send A has unresolved
        // `pendingSendKey`, and require exact `activeRequestKey` matching in `sync`.
        const p13RoomReqA = "family-room-p13-a";
        const p13RoomKeyA = taskKey("direct-send", remoteWorker.taskId, p13RoomReqA);
        let p13SettledWatcherFired = false;
        let p13DropSendA = true;
        coordinator.setPeerSender((_peer, body) => {
          const parsed = decodeJson(body) as {
            readonly action: string;
            readonly requestId?: string;
          };
          if (parsed.action === "directSend" && parsed.requestId === p13RoomReqA && p13DropSendA) {
            p13DropSendA = false;
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Simulated transport timeout on room send A",
              }),
            );
          }
          if (parsed.action === "directCancel") {
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Peer temporarily unreachable during cancel",
              }),
            );
          }
          return restartedMember.receive(body);
        });

        const roomSendAOutcome = yield* Effect.result(
          bridge.invokeRoomWorker({
            workerId: remoteWorker.taskId,
            requestId: p13RoomReqA,
            prompt: "Room turn A that times out inconclusively",
            roomTrigger: { authorKind: "member", roomTitle: "Family" },
            onSettled: () => {
              p13SettledWatcherFired = true;
            },
          }),
        );
        expect(Result.isFailure(roomSendAOutcome)).toBe(true);

        const coordFencingStore = taskFencingStore(
          coordinator.serverConfig.secretsDir,
          coordNet.id,
        );
        const fencingBeforeSendB = yield* Effect.promise(() => coordFencingStore.read());
        const recordedAtA = fencingBeforeSendB.pendingSendTimestamps[remoteWorker.taskId];
        expect(recordedAtA?.key).toBe(p13RoomKeyA);

        // Attempt distinct personal send B while A's `pendingSendKey` is unresolved -> MUST reject!
        const personalSendBOutcome = yield* Effect.result(
          coordinator.engine.run(personal.threadId, {
            action: "send",
            taskId: remoteWorker.taskId,
            requestId: "personal-send-b-blocked",
            text: "Distinct personal send B must be rejected",
          }),
        );
        expect(Result.isFailure(personalSendBOutcome)).toBe(true);
        if (Result.isFailure(personalSendBOutcome)) {
          expect(personalSendBOutcome.failure.code).toBe("orchestration_error");
          expect(personalSendBOutcome.failure.message.toLowerCase()).toContain("busy");
        }
        // Verify A's pendingSendKey, fencing timestamp, and watcher are 100% preserved!
        const ledgerAfterBlockedB = (yield* coordinator.readRawLedger()) as {
          readonly outbox: ReadonlyArray<{
            readonly id: string;
            readonly pendingSendKey?: string;
            readonly pendingSendMinGeneration?: number;
          }>;
        };
        const outboxAfterBlockedB = ledgerAfterBlockedB.outbox.find(
          (row) => row.id === remoteWorker.taskId,
        )!;
        expect(outboxAfterBlockedB.pendingSendKey).toBe(p13RoomKeyA);
        const fencingAfterBlockedB = yield* Effect.promise(() => coordFencingStore.read());
        expect(fencingAfterBlockedB.pendingSendTimestamps[remoteWorker.taskId]).toEqual(
          recordedAtA,
        );
        expect(p13SettledWatcherFired).toBe(false);

        // [P1-3b] `sync` receives a remote status reply with `runGeneration >= pendingSendMinGeneration`
        // BUT a DIFFERENT explicit `activeRequestKey` (`otherExplicitKey !== p13RoomKeyA`) ->
        // MUST NOT falsely match or clear `pendingSendKey = p13RoomKeyA`!
        const otherExplicitKey = taskKey("direct-send", remoteWorker.taskId, "unrelated-explicit");
        const minGenA = outboxAfterBlockedB.pendingSendMinGeneration!;
        coordinator.setPeerSender((_peer, body) => {
          const parsed = decodeJson(body) as { readonly action: string };
          if (parsed.action === "directStatus") {
            return Effect.succeed(
              encodeJson({
                ok: true,
                id: remoteWorker.taskId,
                workerName: "remote-coder",
                threadId: remoteWorker.threadId,
                projectId: memberProjId,
                kind: "project",
                status: "completed",
                runGeneration: minGenA,
                activeRequestKey: otherExplicitKey,
                result: "Unrelated turn result",
              }),
            );
          }
          return restartedMember.receive(body);
        });
        yield* coordinator.engine.tick;
        const ledgerAfterDifferentKey = (yield* coordinator.readRawLedger()) as {
          readonly outbox: ReadonlyArray<{ readonly id: string; readonly pendingSendKey?: string }>;
        };
        expect(
          ledgerAfterDifferentKey.outbox.find((row) => row.id === remoteWorker.taskId)
            ?.pendingSendKey,
        ).toBe(p13RoomKeyA);
        expect(p13SettledWatcherFired).toBe(false);

        // Now deliver A cleanly on remote and confirm A's settle watcher fires once A settles!
        coordinator.setPeerSender((_peer, body) => restartedMember.receive(body));
        yield* restartedMember.receive(
          encodeJson({
            action: "directSend",
            id: remoteWorker.taskId,
            requestId: p13RoomReqA,
            text: "Room turn A actually landed",
            origin: "room",
          }),
        );
        member.setRunStatus(remoteWorker.threadId, p13RoomKeyA, "completed", "Turn A settled");
        yield* restartedMember.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        expect(p13SettledWatcherFired).toBe(true);
        const ledgerAfterASettled = (yield* coordinator.readRawLedger()) as {
          readonly outbox: ReadonlyArray<{ readonly id: string; readonly pendingSendKey?: string }>;
        };
        expect(
          ledgerAfterASettled.outbox.find((row) => row.id === remoteWorker.taskId)?.pendingSendKey,
        ).toBeUndefined();

        // 4. [P2-8] Legacy 2.12.0 check-to-cancel race: coordinator send B submitted while
        // legacy cancel is paused between `directStatus` and `directCancel` must wait.
        const p28ReqA = "family-room-p28-legacy-a";
        const p28KeyA = taskKey("direct-send", remoteWorker.taskId, p28ReqA);
        const p28ReqB = "personal-p28-legacy-b";
        const p28KeyB = taskKey("direct-send", remoteWorker.taskId, p28ReqB);

        // Start room turn A and wait until coordinator records it as `"working"`.
        const p28WorkingFiber = yield* awaitWorkerWorking(
          coordinator.engine,
          remoteWorker.taskId,
        ).pipe(Effect.forkScoped);
        const p28RoomFiber = yield* bridge
          .invokeRoomWorker({
            workerId: remoteWorker.taskId,
            requestId: p28ReqA,
            prompt: "Legacy peer turn A",
            roomTrigger: { authorKind: "member", roomTitle: "Family" },
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(p28WorkingFiber);
        expect(
          (
            decodeJson(
              yield* restartedMember.receive(
                encodeJson({ action: "directStatus", id: remoteWorker.taskId }),
              ),
            ) as { readonly activeRequestKey?: string }
          ).activeRequestKey,
        ).toBe(p28KeyA);

        // Simulate peer downgraded to legacy 2.12.0 (`directCancelFenced: false`), pausing
        // right AFTER `directStatus` and BEFORE `directCancel`!
        const legacyStatusReturned = yield* Deferred.make<void>();
        const releaseLegacyCancel = yield* Deferred.make<void>();
        const rpcSequence: string[] = [];
        coordinator.setPeerSender((_peer, body) => {
          const parsed = decodeJson(body) as {
            readonly action: string;
            readonly requestId?: string;
          };
          if (parsed.action === "capabilities") {
            rpcSequence.push("capabilities");
            return Effect.succeed(
              encodeJson({
                ok: true,
                directWorkers: true,
                machineNotes: true,
                probe: true,
                roomWorkerPrompts: false,
                directCancelFenced: false,
              }),
            );
          }
          if (parsed.action === "directStatus") {
            rpcSequence.push("directStatus");
            return restartedMember
              .receive(body)
              .pipe(Effect.tap(() => Deferred.succeed(legacyStatusReturned, undefined)));
          }
          if (parsed.action === "directCancel") {
            rpcSequence.push("directCancel");
            return Deferred.await(releaseLegacyCancel).pipe(
              Effect.andThen(restartedMember.receive(body)),
              Effect.andThen(restartedMember.tick),
              Effect.andThen(
                restartedMember.receive(
                  encodeJson({ action: "directStatus", id: remoteWorker.taskId }),
                ),
              ),
            );
          }
          if (parsed.action === "directSend") {
            rpcSequence.push(`directSend:${parsed.requestId}`);
            return restartedMember.receive(body);
          }
          return restartedMember.receive(body);
        });

        const legacyCancelFiber = yield* bridge.cancelRoomWorker!({
          workerId: remoteWorker.taskId,
          requestId: p28ReqA,
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(legacyStatusReturned);

        // Concurrently submit personal send B while legacy cancel is between `directStatus` & `directCancel`!
        const concurrentSendBFiber = yield* coordinator.engine
          .run(personal.threadId, {
            action: "send",
            taskId: remoteWorker.taskId,
            requestId: p28ReqB,
            text: "Follow-up B must wait for legacy cancel",
          })
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(rpcSequence).not.toContain(`directSend:${p28ReqB}`);

        // Release `directCancel` -> cancels A first, THEN B runs and stays `"working"`!
        yield* Deferred.succeed(releaseLegacyCancel, undefined);
        const legacyCancelRes = yield* Fiber.join(legacyCancelFiber);
        expect(legacyCancelRes.confirmedTerminal).toBe(true);
        const sendBResult = decodeJson((yield* Fiber.join(concurrentSendBFiber)).message) as {
          readonly status: string;
        };
        expect(sendBResult.status).toBe("working");
        const cancelIdx = rpcSequence.indexOf("directCancel");
        const sendBIdx = rpcSequence.indexOf(`directSend:${p28ReqB}`);
        expect(cancelIdx).toBeGreaterThanOrEqual(0);
        expect(sendBIdx).toBeGreaterThan(cancelIdx);

        // Clean up p28RoomFiber and finish B cleanly.
        yield* Fiber.interrupt(p28RoomFiber);
        coordinator.setPeerSender((_peer, body) => restartedMember.receive(body));
        member.setRunStatus(
          remoteWorker.threadId,
          p28KeyB,
          "completed",
          "Turn B completed cleanly",
        );
        yield* restartedMember.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        // 5. [P2-6] Personal fallback delivered exactly once across crashes before outbox
        // `returned: true` commit and before receipt deletion.
        const p26ReqId = "family-room-p26-dedup";
        const p26Key = taskKey("direct-send", localWorker.taskId, p26ReqId);
        const p26WorkingFiber = yield* awaitWorkerWorking(
          coordinator.engine,
          localWorker.taskId,
        ).pipe(Effect.forkScoped);
        const p26Fiber = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: p26ReqId,
            prompt: "Local room turn for P2-6 dedup test",
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(p26WorkingFiber);
        coordinator.setRunStatus(
          localWorker.threadId,
          p26Key,
          "completed",
          "P2-6 fallback unique outcome",
        );
        yield* coordinator.engine.tick;
        expect(yield* Fiber.join(p26Fiber)).toBe("P2-6 fallback unique outcome");

        const deliveriesStore = roomWorkerDeliveriesStore(
          coordinator.serverConfig.stateDir,
          coordNet.id,
        );
        const savedReceiptBeforeCrash = (yield* Effect.promise(() => deliveriesStore.read()))
          .receipts[p26Key];
        expect(savedReceiptBeforeCrash).toBeDefined();
        const savedLedgerBeforeCrash = yield* coordinator.readRawLedger();

        const personalCountBeforeP26 = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;

        // First `clearSilentReturnKeys` delivers fallback to owner personal chat!
        yield* bridge.clearSilentReturnKeys!([
          { workerId: localWorker.taskId, requestId: p26ReqId },
        ]);
        const personalAfterFirstDeliver = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        );
        expect(personalAfterFirstDeliver.length).toBe(personalCountBeforeP26 + 1);
        expect(personalAfterFirstDeliver.at(-1)?.messageId).toBe(
          MessageId.make(`pavra-message-result-${localWorker.taskId}-${p26Key}`),
        );

        // (5a) Simulate crash right after `native.tell` BEFORE outbox `returned: true` commit
        //      (restore pre-commit ledger with `silentReturnKey` cleared so ordinary `sync` ALSO
        //      attempts delivery, plus restore receipt in `pavra-room-deliveries.json`)!
        const rolledBackLedgerA = savedLedgerBeforeCrash as {
          readonly version: 1;
          readonly machineId: string;
          readonly inbox: unknown[];
          readonly outbox: Array<Record<string, unknown>>;
          readonly directWorkers: unknown[];
        };
        yield* coordinator.writeRawLedger({
          ...rolledBackLedgerA,
          outbox: rolledBackLedgerA.outbox.map((row) => {
            if (row.id !== localWorker.taskId) return row;
            const { silentReturnKey: _drop, ...rest } = row;
            return { ...rest, returned: false };
          }),
        });
        yield* Effect.promise(() =>
          deliveriesStore.write({
            version: 1,
            machineId: coordNet.id,
            receipts: { [p26Key]: savedReceiptBeforeCrash! },
          }),
        );
        const restartedP26A = yield* coordinator.recreateEngine();
        // Both `sync` (via `tick`) AND `clearSilentReturnKeys` retry after crash ->
        // native receipt dedup catches BOTH using the exact same deterministic key!
        yield* restartedP26A.tick;
        yield* restartedP26A.familyWorkerBridge.clearSilentReturnKeys!([
          { workerId: localWorker.taskId, requestId: p26ReqId },
        ]);
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).length,
        ).toBe(personalCountBeforeP26 + 1);

        // (5b) Simulate crash AFTER outbox `returned: true` commit BEFORE receipt deletion ->
        //      restore receipt while `outbox.returned === true` -> restart + retry deletes receipt
        //      with ZERO duplicate personal messages!
        yield* Effect.promise(() =>
          deliveriesStore.write({
            version: 1,
            machineId: coordNet.id,
            receipts: { [p26Key]: savedReceiptBeforeCrash! },
          }),
        );
        const restartedP26B = yield* coordinator.recreateEngine();
        yield* restartedP26B.familyWorkerBridge.clearSilentReturnKeys!([
          { workerId: localWorker.taskId, requestId: p26ReqId },
        ]);
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).length,
        ).toBe(personalCountBeforeP26 + 1);
        expect(
          (yield* Effect.promise(() => deliveriesStore.read())).receipts[p26Key],
        ).toBeUndefined();

        // 6. [P2-7] `acknowledgeRoomWorkerDelivery` propagates storage errors and retries cleanly.
        const p27ReqId = "family-room-p27-ack-err";
        const p27Key = taskKey("direct-send", localWorker.taskId, p27ReqId);
        yield* Effect.promise(() =>
          deliveriesStore.write({
            version: 1,
            machineId: coordNet.id,
            receipts: {
              [p27Key]: {
                ...savedReceiptBeforeCrash!,
                requestKey: p27Key,
              },
            },
          }),
        );
        // Make `pavra-room-deliveries.json` unsafe (group-readable 0o644) to force storage error!
        yield* Effect.promise(() => NodeFSP.chmod(deliveriesStore.path, 0o644));
        const ackErrEngine = yield* coordinator.recreateEngine();
        const ackErr = yield* Effect.flip(
          ackErrEngine.familyWorkerBridge.acknowledgeRoomWorkerDelivery!({
            workerId: localWorker.taskId,
            requestId: p27ReqId,
          }),
        );
        expect(ackErr.code).toBe("unavailable");
        // Restore 0o600 permissions -> retry succeeds and deletes the receipt!
        yield* Effect.promise(() => NodeFSP.chmod(deliveriesStore.path, 0o600));
        yield* ackErrEngine.familyWorkerBridge.acknowledgeRoomWorkerDelivery!({
          workerId: localWorker.taskId,
          requestId: p27ReqId,
        });
        expect(
          (yield* Effect.promise(() => deliveriesStore.read())).receipts[p27Key],
        ).toBeUndefined();

        // 7. [P2-9] Zero silent eviction for receipts & unexpired tombstones, backpressure at
        // capacity, and automatic pruning past the transport replay bound.
        let fullReceipts = yield* Effect.promise(() => deliveriesStore.read());
        for (let i = 0; i < MAX_ROOM_DELIVERY_RECEIPTS + 1; i += 1) {
          const rk = taskKey("direct-send", localWorker.taskId, `receipt-cap-${i}`);
          fullReceipts = withRoomWorkerDeliveryReceipt(fullReceipts, {
            ...savedReceiptBeforeCrash!,
            requestKey: rk,
          });
        }
        expect(Object.keys(fullReceipts.receipts)).toHaveLength(MAX_ROOM_DELIVERY_RECEIPTS + 1);
        yield* Effect.promise(() => deliveriesStore.write(fullReceipts));
        const bpReceiptsEngine = yield* coordinator.recreateEngine();
        const bpReceiptsErr = yield* Effect.flip(
          bpReceiptsEngine.familyWorkerBridge.invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: "family-room-bp-receipts",
            prompt: "Blocked by receipt backpressure",
          }),
        );
        expect(bpReceiptsErr.code).toBe("limit");
        // Clear receipts -> backpressure lifts!
        yield* Effect.promise(() =>
          deliveriesStore.write({ version: 1, machineId: coordNet.id, receipts: {} }),
        );

        // Legacy string-array tombstones decode cleanly without error alongside timestamped entries.
        const legacyTombstoneKey = taskKey("direct-send", localWorker.taskId, "legacy-str-tomb");
        const rawFencingWithLegacy = {
          version: 1 as const,
          machineId: coordNet.id,
          pendingSendTimestamps: {},
          cancelledRequestKeys: {
            [localWorker.taskId]: [legacyTombstoneKey],
          },
        };
        yield* Effect.promise(() =>
          NodeFSP.writeFile(coordFencingStore.path, JSON.stringify(rawFencingWithLegacy), {
            mode: 0o600,
          }),
        );
        const decodedLegacyFencing = yield* Effect.promise(() => coordFencingStore.read());
        expect(decodedLegacyFencing.cancelledRequestKeys[localWorker.taskId]).toEqual([
          legacyTombstoneKey,
        ]);

        // (7b) Tombstones: timestamped `{ key, recordedAt }` (+ legacy string compatibility),
        //      zero silent eviction for 65 unexpired tombstones, `"limit"` backpressure at 64,
        //      and automatic pruning once clock advances past `tombstoneRetentionMs`!
        let fencingState: typeof decodedLegacyFencing = {
          version: 1,
          machineId: coordNet.id,
          pendingSendTimestamps: {},
          cancelledRequestKeys: {},
        };
        const baseNowIso = DateTime.formatIso(yield* DateTime.now);
        for (let i = 0; i < MAX_CANCELLED_REQUEST_KEYS_PER_WORKER + 1; i += 1) {
          const tk = taskKey("direct-send", localWorker.taskId, `tombstone-cap-${i}`);
          fencingState = withCancelledRequestKey(
            fencingState,
            localWorker.taskId,
            tk,
            baseNowIso,
            15 * 60_000,
          );
        }
        expect(fencingState.cancelledRequestKeys[localWorker.taskId]).toHaveLength(
          MAX_CANCELLED_REQUEST_KEYS_PER_WORKER + 1,
        );
        yield* Effect.promise(() => coordFencingStore.write(fencingState));

        const bpTombstoneEngine = yield* coordinator.recreateEngine();
        const bpTombstoneErr = yield* Effect.flip(
          bpTombstoneEngine.familyWorkerBridge.invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: "family-room-bp-tombstone",
            prompt: "Blocked by unexpired tombstone backpressure",
          }),
        );
        expect(bpTombstoneErr.code).toBe("limit");

        // Advance TestClock past replay retention bound (16 minutes > 15 min) -> expired
        // tombstones prune cleanly and a new room turn succeeds!
        yield* TestClock.adjust(Duration.minutes(16));
        const afterExpiryKey = taskKey(
          "direct-send",
          localWorker.taskId,
          "family-room-after-tombstone-expiry",
        );
        const afterExpiryWorkingFiber = yield* awaitWorkerWorking(
          bpTombstoneEngine,
          localWorker.taskId,
        ).pipe(Effect.forkScoped);
        const afterExpiryFiber = yield* bpTombstoneEngine.familyWorkerBridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: "family-room-after-tombstone-expiry",
            prompt: "Succeeds once expired tombstones prune",
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(afterExpiryWorkingFiber);
        coordinator.setRunStatus(
          localWorker.threadId,
          afterExpiryKey,
          "completed",
          "Unblocked after tombstone expiry",
        );
        yield* bpTombstoneEngine.tick;
        expect(yield* Fiber.join(afterExpiryFiber)).toBe("Unblocked after tombstone expiry");
        expect(
          (yield* Effect.promise(() => coordFencingStore.read())).cancelledRequestKeys[
            localWorker.taskId
          ],
        ).toBeUndefined();
      }),
    ),
);

it.effect(
  "clears inFlightLocalDispatches on real Fiber.interrupt inside native.sendDirectFollowUp (P1-1), reconciles nonterminal outbox rows before deleting receipts (P2-5), and durably migrates 64 legacy string tombstones so they expire past retention (P2-7)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-20T12:00:00.000Z"));
        const coordProjId = ProjectId.make("proj-final7-coord");
        const memberProjId = ProjectId.make("proj-final7-member");
        const memberSecret = "66".repeat(32);

        const coordNet = buildNetwork({
          role: "coordinator",
          name: "Spark",
          coordinatorGrantsV2: true,
          projects: [coordProjId],
          members: [{ name: "Mac", secretHex: memberSecret }],
        });
        const macPeer = coordNet.members[0]!;
        const memberNet = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: memberSecret,
          coordinatorDigest: "77".repeat(32),
          projects: [memberProjId],
        });

        let localSendHook: {
          readonly matchMessageId: MessageId;
          readonly startNativeRunBeforeSuspend: boolean;
          readonly entered: Deferred.Deferred<void>;
          readonly suspendForever: Deferred.Deferred<void>;
        } | null = null;
        let injectedStartedRunId: RunId | null = null;

        const member = yield* makeHarness({
          network: memberNet,
          supervisorBinding: null,
          projects: [{ id: memberProjId, title: "Member Repo", deletedAt: null, archivedAt: null }],
        });

        let coordinatorThreadsRef: Map<ThreadId, FakeThread> | null = null;
        const coordinator = yield* makeHarness({
          network: coordNet,
          projects: [{ id: coordProjId, title: "Coord Repo", deletedAt: null, archivedAt: null }],
          peerSender: (_peer, body) => member.engine.receive(body),
          onSendToThread: (input) => {
            if (localSendHook !== null && input.messageId === localSendHook.matchMessageId) {
              const hook = localSendHook;
              return Effect.gen(function* () {
                if (hook.startNativeRunBeforeSuspend && coordinatorThreadsRef !== null) {
                  const thread = coordinatorThreadsRef.get(input.threadId);
                  if (thread) {
                    const startedRun = makeFakeRun(
                      input.threadId,
                      input.messageId,
                      thread.runs.length + 1,
                      "running",
                    );
                    injectedStartedRunId = startedRun.id;
                    thread.runs.push(startedRun);
                  }
                }
                yield* Deferred.succeed(hook.entered, undefined);
                yield* Deferred.await(hook.suspendForever);
              });
            }
            return Effect.void;
          },
        });
        coordinatorThreadsRef = coordinator.threads;
        const personal = coordinator.personalBinding!;
        const bridge = coordinator.engine.familyWorkerBridge;
        const coordFencingStore = taskFencingStore(
          coordinator.serverConfig.secretsDir,
          coordNet.id,
        );
        const deliveriesStore = roomWorkerDeliveriesStore(
          coordinator.serverConfig.stateDir,
          coordNet.id,
        );
        const awaitWorkerWorking = (engine: typeof coordinator.engine, workerId: string) =>
          engine.subscribe(personal.threadId).pipe(
            Stream.filter((tasks) =>
              tasks.some((task) => task.id === workerId && task.status === "working"),
            ),
            Stream.runHead,
          );

        // Dispatch & settle a local worker and a remote worker.
        const localWorker = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordNet.id,
            requestId: "final7-local-init",
            workerName: "local-coder",
            projectId: coordProjId,
            text: "Initial local work",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };
        coordinator.setRunStatus(
          localWorker.threadId,
          taskKey("direct-start", localWorker.taskId),
          "completed",
          "Local init done",
        );
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        const remoteWorker = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: macPeer.id,
            requestId: "final7-remote-init",
            workerName: "remote-coder",
            projectId: memberProjId,
            text: "Initial remote work",
          })).message,
        ) as { readonly taskId: string; readonly threadId: ThreadId };
        member.setRunStatus(
          remoteWorker.threadId,
          taskKey("direct-start", remoteWorker.taskId),
          "completed",
          "Remote init done",
        );
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        // 1. [P1-1] Real `Fiber.interrupt` inside `native.sendDirectFollowUp` (after native run
        //    started) clears `inFlightLocalDispatches` immediately while keeping durable
        //    `pendingDispatches` so `cancelRoomWorker` reconciles & interrupts cleanly.
        const p11StartedReqId = "family-room-p11-interrupt-started";
        const p11StartedKey = taskKey("direct-send", localWorker.taskId, p11StartedReqId);
        const p11StartedEntered = yield* Deferred.make<void>();
        const p11StartedSuspend = yield* Deferred.make<void>();
        injectedStartedRunId = null;
        localSendHook = {
          matchMessageId: MessageId.make("pavra-message-" + p11StartedKey),
          startNativeRunBeforeSuspend: true,
          entered: p11StartedEntered,
          suspendForever: p11StartedSuspend,
        };

        const interruptedRoomFiberA = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: p11StartedReqId,
            prompt: "Room turn interrupted mid-send after native run started",
            roomTrigger: { authorKind: "member", roomTitle: "Dev Room" },
          })
          .pipe(Effect.forkScoped);

        yield* Deferred.await(p11StartedEntered);
        // Reservation is durably written before native dispatch finishes.
        expect(
          (yield* Effect.promise(() => coordFencingStore.read())).pendingDispatches?.[
            localWorker.taskId
          ]?.requestKey,
        ).toBe(p11StartedKey);
        expect(injectedStartedRunId).not.toBeNull();

        // Perform a REAL `Fiber.interrupt` while suspended inside `native.sendDirectFollowUp`!
        localSendHook = null;
        yield* Fiber.interrupt(interruptedRoomFiberA);

        // Durable `pendingDispatches[workerId]` MUST still exist on disk (not silently lost!)
        // so `reconcilePendingDispatches` can inspect & interrupt the started native run.
        expect(
          (yield* Effect.promise(() => coordFencingStore.read())).pendingDispatches?.[
            localWorker.taskId
          ]?.requestKey,
        ).toBe(p11StartedKey);

        // Immediately invoke `cancelRoomWorker`: because `inFlightLocalDispatches` was cleared on
        // interruption, `reconcilePendingDispatches` immediately reconciles the reservation,
        // clears `pendingDispatches`, and requests interruption on the started native run!
        const cancelStartedFirst = yield* bridge.cancelRoomWorker!({
          workerId: localWorker.taskId,
          requestId: p11StartedReqId,
        });
        expect(coordinator.interruptedRunIds).toContain(injectedStartedRunId);
        expect(
          (yield* Effect.promise(() => coordFencingStore.read())).pendingDispatches,
        ).toBeUndefined();
        // On the follow-up check (once the requested interrupt is observed settled), cancellation
        // confirms terminal cleanly!
        const cancelStartedRes = cancelStartedFirst.confirmedTerminal
          ? cancelStartedFirst
          : yield* bridge.cancelRoomWorker!({
              workerId: localWorker.taskId,
              requestId: p11StartedReqId,
            });
        expect(cancelStartedRes.confirmedTerminal).toBe(true);

        // Subsequent send on the SAME worker MUST NOT be stranded!
        const p11FollowUpReqId = "family-room-p11-after-interrupt-a";
        const p11FollowUpKey = taskKey("direct-send", localWorker.taskId, p11FollowUpReqId);
        const p11FollowUpWorking = yield* awaitWorkerWorking(
          coordinator.engine,
          localWorker.taskId,
        ).pipe(Effect.forkScoped);
        const p11FollowUpFiber = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: p11FollowUpReqId,
            prompt: "Follow-up after interrupted started dispatch",
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(p11FollowUpWorking);
        coordinator.setRunStatus(
          localWorker.threadId,
          p11FollowUpKey,
          "completed",
          "Recovered cleanly after started-run interrupt",
        );
        yield* coordinator.engine.tick;
        expect(yield* Fiber.join(p11FollowUpFiber)).toBe(
          "Recovered cleanly after started-run interrupt",
        );
        yield* bridge.acknowledgeRoomWorkerDelivery!({
          workerId: localWorker.taskId,
          requestId: p11FollowUpReqId,
        });

        // (b) Also verify `Fiber.interrupt` when native dispatch had NOT created a run yet (`unconfirmed`):
        const p11UnconfirmedReqId = "family-room-p11-interrupt-unconfirmed";
        const p11UnconfirmedKey = taskKey("direct-send", localWorker.taskId, p11UnconfirmedReqId);
        const p11UnconfirmedEntered = yield* Deferred.make<void>();
        const p11UnconfirmedSuspend = yield* Deferred.make<void>();
        localSendHook = {
          matchMessageId: MessageId.make("pavra-message-" + p11UnconfirmedKey),
          startNativeRunBeforeSuspend: false,
          entered: p11UnconfirmedEntered,
          suspendForever: p11UnconfirmedSuspend,
        };
        const interruptedRoomFiberB = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: p11UnconfirmedReqId,
            prompt: "Room turn interrupted before native run creation",
            roomTrigger: { authorKind: "member", roomTitle: "Dev Room" },
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(p11UnconfirmedEntered);
        localSendHook = null;
        yield* Fiber.interrupt(interruptedRoomFiberB);

        const cancelUnconfirmedRes = yield* bridge.cancelRoomWorker!({
          workerId: localWorker.taskId,
          requestId: p11UnconfirmedReqId,
        });
        expect(cancelUnconfirmedRes.confirmedTerminal).toBe(true);
        expect(
          (yield* Effect.promise(() => coordFencingStore.read())).pendingDispatches,
        ).toBeUndefined();
        yield* bridge.clearSilentReturnKeys!([
          { workerId: localWorker.taskId, requestId: p11UnconfirmedReqId },
        ]);

        // 2. [P2-5] `acknowledgeRoomWorkerDelivery` & `clearSilentReturnKeys` synchronize
        //    nonterminal outbox rows to terminal `returned: true` before deleting receipts so
        //    subsequent `sync` never double-delivers to owner personal chat.
        const p25ReqA = "family-room-p25-ack-sync-outbox";
        const p25KeyA = taskKey("direct-send", localWorker.taskId, p25ReqA);
        const p25WorkingA = yield* awaitWorkerWorking(coordinator.engine, localWorker.taskId).pipe(
          Effect.forkScoped,
        );
        const p25FiberA = yield* bridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: p25ReqA,
            prompt: "Turn whose outbox stays working when ack runs",
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(p25WorkingA);
        coordinator.setRunStatus(
          localWorker.threadId,
          p25KeyA,
          "completed",
          "P2-5 room-only answer",
        );
        yield* coordinator.engine.tick;
        expect(yield* Fiber.join(p25FiberA)).toBe("P2-5 room-only answer");

        // Simulate outbox sync having failed after local `directWorker` completed + wrote receipt:
        // rewind ONLY `outbox` row back to `status: "working"`, `returned: false`, `silentReturnKey: p25KeyA`
        // while keeping `directWorkers` `completed` and durable receipt in `pavra-room-deliveries.json`!
        const ledgerBeforeP25A = (yield* coordinator.readRawLedger()) as {
          readonly version: 1;
          readonly machineId: string;
          readonly inbox: unknown[];
          readonly outbox: Array<Record<string, unknown>>;
          readonly directWorkers: Array<Record<string, unknown>>;
        };
        yield* coordinator.writeRawLedger({
          ...ledgerBeforeP25A,
          outbox: ledgerBeforeP25A.outbox.map((row) =>
            row.id === localWorker.taskId
              ? {
                  ...row,
                  status: "working",
                  returned: false,
                  activeRequestKey: p25KeyA,
                  silentReturnKey: p25KeyA,
                }
              : row,
          ),
        });
        expect(
          (yield* Effect.promise(() => deliveriesStore.read())).receipts[p25KeyA],
        ).toBeDefined();

        const p25EngineA = yield* coordinator.recreateEngine();
        const personalBeforeP25A = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;

        yield* p25EngineA.familyWorkerBridge.acknowledgeRoomWorkerDelivery!({
          workerId: localWorker.taskId,
          requestId: p25ReqA,
        });

        // Outbox MUST now be terminal `"completed"` + `returned: true` + `silentReturnKey` cleared,
        // and receipt deleted!
        const ledgerAfterP25A = (yield* coordinator.readRawLedger()) as {
          readonly outbox: Array<Record<string, unknown>>;
        };
        const outboxAfterP25A = ledgerAfterP25A.outbox.find((row) => row.id === localWorker.taskId);
        expect(outboxAfterP25A?.status).toBe("completed");
        expect(outboxAfterP25A?.returned).toBe(true);
        expect(outboxAfterP25A?.silentReturnKey).toBeUndefined();
        expect(
          (yield* Effect.promise(() => deliveriesStore.read())).receipts[p25KeyA],
        ).toBeUndefined();

        // Subsequent `tick`/`sync` MUST NOT double-deliver to owner personal chat!
        yield* p25EngineA.tick;
        yield* p25EngineA.tick;
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).length,
        ).toBe(personalBeforeP25A);

        // (a2) Same for `clearSilentReturnKeys` receipt finalization against a still-`"working"` outbox row:
        const p25ReqA2 = "family-room-p25-clear-sync-outbox";
        const p25KeyA2 = taskKey("direct-send", localWorker.taskId, p25ReqA2);
        const p25WorkingA2 = yield* awaitWorkerWorking(p25EngineA, localWorker.taskId).pipe(
          Effect.forkScoped,
        );
        const p25FiberA2 = yield* p25EngineA.familyWorkerBridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: p25ReqA2,
            prompt: "Turn whose outbox stays working when clearSilentReturnKeys finalizes receipt",
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(p25WorkingA2);
        coordinator.setRunStatus(
          localWorker.threadId,
          p25KeyA2,
          "completed",
          "P2-5 clear fallback answer",
        );
        yield* p25EngineA.tick;
        expect(yield* Fiber.join(p25FiberA2)).toBe("P2-5 clear fallback answer");

        const ledgerBeforeP25A2 = (yield* coordinator.readRawLedger()) as {
          readonly version: 1;
          readonly machineId: string;
          readonly inbox: unknown[];
          readonly outbox: Array<Record<string, unknown>>;
          readonly directWorkers: Array<Record<string, unknown>>;
        };
        yield* coordinator.writeRawLedger({
          ...ledgerBeforeP25A2,
          outbox: ledgerBeforeP25A2.outbox.map((row) =>
            row.id === localWorker.taskId
              ? {
                  ...row,
                  status: "working",
                  returned: false,
                  activeRequestKey: p25KeyA2,
                  silentReturnKey: p25KeyA2,
                }
              : row,
          ),
        });
        const p25EngineA2 = yield* coordinator.recreateEngine();
        const personalBeforeP25A2 = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId,
        ).length;
        yield* p25EngineA2.familyWorkerBridge.clearSilentReturnKeys!([
          { workerId: localWorker.taskId, requestId: p25ReqA2 },
        ]);
        const ledgerAfterP25A2 = (yield* coordinator.readRawLedger()) as {
          readonly outbox: Array<Record<string, unknown>>;
        };
        const outboxAfterP25A2 = ledgerAfterP25A2.outbox.find(
          (row) => row.id === localWorker.taskId,
        );
        expect(outboxAfterP25A2?.status).toBe("completed");
        expect(outboxAfterP25A2?.returned).toBe(true);
        expect(outboxAfterP25A2?.silentReturnKey).toBeUndefined();
        expect(
          (yield* Effect.promise(() => deliveriesStore.read())).receipts[p25KeyA2],
        ).toBeUndefined();
        // Delivered ONCE to personal chat; subsequent `tick` does NOT double-deliver!
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).length,
        ).toBe(personalBeforeP25A2 + 1);
        yield* p25EngineA2.tick;
        expect(
          coordinator.sentMessages.filter((m) => m.threadId === personal.threadId).length,
        ).toBe(personalBeforeP25A2 + 1);

        // (b) Non-reconcilable nonterminal outbox MUST fail retryably WITHOUT clearing
        //     `silentReturnKey` OR deleting any durable receipt!
        const p25ReqBLocal = "family-room-p25-nonreconcilable-local";
        const p25KeyBLocal = taskKey("direct-send", localWorker.taskId, p25ReqBLocal);
        const ledgerForP25B = (yield* coordinator.readRawLedger()) as {
          readonly version: 1;
          readonly machineId: string;
          readonly inbox: unknown[];
          readonly outbox: Array<Record<string, unknown>>;
          readonly directWorkers: Array<Record<string, unknown>>;
        };
        const p25ReqBRemote = "family-room-p25-nonreconcilable-remote";
        const p25KeyBRemote = taskKey("direct-send", remoteWorker.taskId, p25ReqBRemote);
        yield* coordinator.writeRawLedger({
          ...ledgerForP25B,
          outbox: ledgerForP25B.outbox.map((row) => {
            if (row.id === localWorker.taskId) {
              return {
                ...row,
                status: "working",
                returned: false,
                activeRequestKey: p25KeyBLocal,
                silentReturnKey: p25KeyBLocal,
              };
            }
            if (row.id === remoteWorker.taskId) {
              return {
                ...row,
                status: "working",
                returned: false,
                activeRequestKey: p25KeyBRemote,
                silentReturnKey: p25KeyBRemote,
              };
            }
            return row;
          }),
          directWorkers: ledgerForP25B.directWorkers.map((row) =>
            row.id === localWorker.taskId
              ? {
                  ...row,
                  status: "working",
                  activeRequestKey: p25KeyBLocal,
                }
              : row,
          ),
        });
        const prematureFinishedAt = DateTime.formatIso(yield* DateTime.now);
        yield* Effect.promise(() =>
          deliveriesStore.write({
            version: 1,
            machineId: coordNet.id,
            receipts: {
              [p25KeyBLocal]: {
                workerId: localWorker.taskId,
                requestKey: p25KeyBLocal,
                generation: 9,
                status: "completed",
                assistant: personal.threadId,
                machineId: coordNet.id,
                reply: "Premature receipt while local worker still working",
                finishedAt: prematureFinishedAt,
              },
            },
          }),
        );
        const p25EngineB = yield* coordinator.recreateEngine();
        const errLocalNonTerm = yield* Effect.flip(
          p25EngineB.familyWorkerBridge.acknowledgeRoomWorkerDelivery!({
            workerId: localWorker.taskId,
            requestId: p25ReqBLocal,
          }),
        );
        expect(errLocalNonTerm.code).toBe("unavailable");
        const errRemoteNonTerm = yield* Effect.flip(
          p25EngineB.familyWorkerBridge.acknowledgeRoomWorkerDelivery!({
            workerId: remoteWorker.taskId,
            requestId: p25ReqBRemote,
          }),
        );
        expect(errRemoteNonTerm.code).toBe("unavailable");

        // BOTH `silentReturnKey` AND the durable receipt MUST remain preserved!
        const ledgerAfterP25B = (yield* coordinator.readRawLedger()) as {
          readonly outbox: Array<Record<string, unknown>>;
        };
        expect(
          ledgerAfterP25B.outbox.find((row) => row.id === localWorker.taskId)?.silentReturnKey,
        ).toBe(p25KeyBLocal);
        expect(
          ledgerAfterP25B.outbox.find((row) => row.id === remoteWorker.taskId)?.silentReturnKey,
        ).toBe(p25KeyBRemote);
        expect(
          (yield* Effect.promise(() => deliveriesStore.read())).receipts[p25KeyBLocal],
        ).toBeDefined();

        // Restore clean terminal state for local worker before P2-7 test.
        yield* coordinator.writeRawLedger(ledgerForP25B);
        yield* Effect.promise(() =>
          deliveriesStore.write({ version: 1, machineId: coordNet.id, receipts: {} }),
        );

        // 3. [P2-5 / P2-7] 64 legacy plain-string tombstones stamp compact top-level
        //    `legacyTombstoneObservedAt` on load (without expanding strings into objects), hold
        //    backpressure before `t0 + retentionMs`, expire cleanly afterward, and clear
        //    `legacyTombstoneObservedAt` once no legacy plain-string entries remain.
        const t0Ms = DateTime.toEpochMillis(yield* DateTime.now);
        const legacy64Keys = Array.from({ length: MAX_CANCELLED_REQUEST_KEYS_PER_WORKER }, (_, i) =>
          taskKey("direct-send", localWorker.taskId, `legacy-string-tombstone-${i}`),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            coordFencingStore.path,
            JSON.stringify({
              version: 1,
              machineId: coordNet.id,
              pendingSendTimestamps: {},
              cancelledRequestKeys: {
                [localWorker.taskId]: legacy64Keys,
              },
            }),
            { mode: 0o600 },
          ),
        );

        // Loading the engine at `t0` stamps compact top-level `legacyTombstoneObservedAt`!
        const p27Engine = yield* coordinator.recreateEngine();
        const migratedOnDisk = yield* Effect.promise(() => coordFencingStore.read());
        expect(migratedOnDisk.legacyTombstoneObservedAt).toBe(t0Ms);
        const migratedEntries = migratedOnDisk.cancelledRequestKeys[localWorker.taskId] ?? [];
        expect(migratedEntries).toEqual(legacy64Keys);

        // Before `t0 + retentionMs` (default 15 minutes): backpressure MUST hold (`"limit"`).
        yield* TestClock.adjust(Duration.minutes(10));
        const stillBlockedErr = yield* Effect.flip(
          p27Engine.familyWorkerBridge.invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: "family-room-p27-still-blocked",
            prompt: "Should still hit backpressure before retention window elapses",
          }),
        );
        expect(stillBlockedErr.code).toBe("limit");

        // Advance past `t0 + retentionMs` (+6 more minutes -> total 16 minutes > 15 min):
        // migrated legacy tombstones expire cleanly and a new room send succeeds!
        yield* TestClock.adjust(Duration.minutes(6));
        const p27SuccessReqId = "family-room-p27-after-legacy-expiry";
        const p27SuccessKey = taskKey("direct-send", localWorker.taskId, p27SuccessReqId);
        const p27WorkingFiber = yield* awaitWorkerWorking(p27Engine, localWorker.taskId).pipe(
          Effect.forkScoped,
        );
        const p27SendFiber = yield* p27Engine.familyWorkerBridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: p27SuccessReqId,
            prompt: "Succeeds after migrated legacy string tombstones expire",
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(p27WorkingFiber);
        coordinator.setRunStatus(
          localWorker.threadId,
          p27SuccessKey,
          "completed",
          "Legacy string tombstones expired cleanly",
        );
        yield* p27Engine.tick;
        expect(yield* Fiber.join(p27SendFiber)).toBe("Legacy string tombstones expired cleanly");
        const afterSingleExpiry = yield* Effect.promise(() => coordFencingStore.read());
        expect(afterSingleExpiry.cancelledRequestKeys[localWorker.taskId]).toBeUndefined();
        expect(afterSingleExpiry.legacyTombstoneObservedAt).toBeUndefined();

        // 4. [P2-5 Scale Regression] 300 workers × 64 legacy plain-string keys (~1.31 MB):
        //    migration persists a single top-level `legacyTombstoneObservedAt` with < 100 bytes
        //    growth (staying well under the 2 MiB fencing cap), holds backpressure while
        //    `< t0 + retentionMs`, and expires all 19,200 legacy keys cleanly past retention!
        const scaleT0Ms = DateTime.toEpochMillis(yield* DateTime.now);
        const scaleCancelled: Record<string, string[]> = {};
        const scaleWorkerIds: string[] = [localWorker.taskId];
        for (let w = 1; w < 300; w += 1) {
          scaleWorkerIds.push(taskKey("scale-legacy-worker", `worker-${w}`));
        }
        for (const wId of scaleWorkerIds) {
          scaleCancelled[wId] = Array.from(
            { length: MAX_CANCELLED_REQUEST_KEYS_PER_WORKER },
            (_, k) => taskKey("direct-send", wId, `scale-legacy-${k}`),
          );
        }
        const scaleRawBefore = JSON.stringify({
          version: 1,
          machineId: coordNet.id,
          pendingSendTimestamps: {},
          cancelledRequestKeys: scaleCancelled,
        });
        const scaleBytesBefore = Buffer.byteLength(scaleRawBefore, "utf8");
        expect(scaleBytesBefore).toBeGreaterThan(1_200_000);
        expect(scaleBytesBefore).toBeLessThan(1_500_000);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(coordFencingStore.path, scaleRawBefore, { mode: 0o600 }),
        );

        const scaleEngine = yield* coordinator.recreateEngine();
        const scaleBytesAfter = (yield* Effect.promise(() => NodeFSP.stat(coordFencingStore.path)))
          .size;
        expect(scaleBytesAfter - scaleBytesBefore).toBeGreaterThan(0);
        expect(scaleBytesAfter - scaleBytesBefore).toBeLessThan(100);
        expect(scaleBytesAfter).toBeLessThan(2 * 1024 * 1024);

        const scaleMigrated = yield* Effect.promise(() => coordFencingStore.read());
        expect(scaleMigrated.legacyTombstoneObservedAt).toBe(scaleT0Ms);
        expect(Object.keys(scaleMigrated.cancelledRequestKeys)).toHaveLength(300);
        expect(typeof scaleMigrated.cancelledRequestKeys[localWorker.taskId]![0]).toBe("string");

        // Before `scaleT0Ms + retentionMs`: backpressure MUST hold (`"limit"`).
        yield* TestClock.adjust(Duration.minutes(10));
        const scaleBlockedErr = yield* Effect.flip(
          scaleEngine.familyWorkerBridge.invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: "family-room-p25-scale-blocked",
            prompt: "Blocked by 300x64 legacy tombstone retention window",
          }),
        );
        expect(scaleBlockedErr.code).toBe("limit");

        // Advance past `scaleT0Ms + retentionMs` and run `tick`: ALL 19,200 legacy keys across
        // all 300 workers MUST expire cleanly and `legacyTombstoneObservedAt` MUST be cleared!
        yield* TestClock.adjust(Duration.minutes(6));
        yield* scaleEngine.tick;
        const scaleAfterExpiry = yield* Effect.promise(() => coordFencingStore.read());
        expect(Object.keys(scaleAfterExpiry.cancelledRequestKeys)).toHaveLength(0);
        expect(scaleAfterExpiry.legacyTombstoneObservedAt).toBeUndefined();

        // Confirm a fresh room send on `localWorker` succeeds cleanly afterward:
        const scaleAfterReqId = "family-room-p25-scale-unblocked";
        const scaleAfterKey = taskKey("direct-send", localWorker.taskId, scaleAfterReqId);
        const scaleWorkingFiber = yield* awaitWorkerWorking(scaleEngine, localWorker.taskId).pipe(
          Effect.forkScoped,
        );
        const scaleSendFiber = yield* scaleEngine.familyWorkerBridge
          .invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: scaleAfterReqId,
            prompt: "Succeeds cleanly after all 19,200 legacy keys expire",
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(scaleWorkingFiber);
        coordinator.setRunStatus(
          localWorker.threadId,
          scaleAfterKey,
          "completed",
          "All 19,200 legacy tombstones expired cleanly",
        );
        yield* scaleEngine.tick;
        expect(yield* Fiber.join(scaleSendFiber)).toBe(
          "All 19,200 legacy tombstones expired cleanly",
        );

        // 5. [P2-3 Boundary Headroom] 481x64 + 18 legacy plain-string keys (2,097,136 B, 16 B below
        //    2 MiB): stamping `legacyTombstoneObservedAt` (+42 B) succeeds via 256 B headroom,
        //    reloads after restart, holds backpressure before retention, and expires cleanly after.
        const boundaryT0Ms = DateTime.toEpochMillis(yield* DateTime.now);
        const boundaryCancelled: Record<string, string[]> = {};
        const boundaryWorkerIds: string[] = [localWorker.taskId];
        for (let w = 1; w < 481; w += 1) {
          boundaryWorkerIds.push(taskKey("boundary-legacy-worker", `worker-${w}`));
        }
        for (const wId of boundaryWorkerIds) {
          boundaryCancelled[wId] = Array.from(
            { length: MAX_CANCELLED_REQUEST_KEYS_PER_WORKER },
            (_, k) => taskKey("direct-send", wId, `boundary-legacy-${k}`),
          );
        }
        const extraWorkerId = taskKey("boundary-legacy-worker", "worker-481-extra");
        boundaryCancelled[extraWorkerId] = Array.from({ length: 18 }, (_, k) =>
          taskKey("direct-send", extraWorkerId, `boundary-legacy-extra-${k}`),
        );
        const boundaryRawBefore = JSON.stringify({
          version: 1,
          machineId: coordNet.id,
          pendingSendTimestamps: {},
          cancelledRequestKeys: boundaryCancelled,
        });
        const boundaryBytesBefore = Buffer.byteLength(boundaryRawBefore, "utf8");
        expect(boundaryBytesBefore).toBeLessThanOrEqual(2 * 1024 * 1024);
        expect(2 * 1024 * 1024 - boundaryBytesBefore).toBeLessThan(40);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(coordFencingStore.path, boundaryRawBefore, { mode: 0o600 }),
        );

        const boundaryEngine1 = yield* coordinator.recreateEngine();
        const boundaryBytesAfter = (yield* Effect.promise(() =>
          NodeFSP.stat(coordFencingStore.path),
        )).size;
        expect(boundaryBytesAfter).toBeGreaterThan(2 * 1024 * 1024);
        expect(boundaryBytesAfter).toBeLessThanOrEqual(2 * 1024 * 1024 + 256);

        // Restart and reload the migrated >2 MiB (within 256 B headroom) file cleanly:
        const boundaryEngine2 = yield* coordinator.recreateEngine();
        const boundaryMigrated = yield* Effect.promise(() => coordFencingStore.read());
        expect(boundaryMigrated.legacyTombstoneObservedAt).toBe(boundaryT0Ms);
        expect(Object.keys(boundaryMigrated.cancelledRequestKeys)).toHaveLength(482);
        expect(boundaryMigrated.cancelledRequestKeys[extraWorkerId]).toHaveLength(18);

        // Hold backpressure during retention window (preserving every unexpired key):
        yield* TestClock.adjust(Duration.minutes(10));
        const boundaryBlockedErr = yield* Effect.flip(
          boundaryEngine2.familyWorkerBridge.invokeRoomWorker({
            workerId: localWorker.taskId,
            requestId: "family-room-p23-boundary-blocked",
            prompt: "Blocked while 2 MiB boundary legacy tombstones are unexpired",
          }),
        );
        expect(boundaryBlockedErr.code).toBe("limit");

        // Advance past retention window -> all 30,802 legacy keys expire cleanly and file shrinks!
        yield* TestClock.adjust(Duration.minutes(6));
        yield* boundaryEngine2.tick;
        const boundaryAfterExpiry = yield* Effect.promise(() => coordFencingStore.read());
        expect(Object.keys(boundaryAfterExpiry.cancelledRequestKeys)).toHaveLength(0);
        expect(boundaryAfterExpiry.legacyTombstoneObservedAt).toBeUndefined();
        expect(
          (yield* Effect.promise(() => NodeFSP.stat(coordFencingStore.path))).size,
        ).toBeLessThan(1024);
        void boundaryEngine1;
      }),
    ),
);

it.effect(
  "operates Main Chat as a multi-machine Hub with scope controls, idempotent waiting/completion briefings, silent/archive/delete isolation, and owner-only mutations",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkProj = ProjectId.make("proj-spark-hub");
        const macProj = ProjectId.make("proj-mac-hub");
        const macSecret = "91".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [sparkProj],
          coordinatorGrantsV2: true,
          members: [{ name: "Mac", secretHex: macSecret }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          projects: [macProj],
          coordinatorDigest: coordinatorNetwork.id,
        });
        const wsRoot = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-hub-ws-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );

        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [
            {
              id: macProj,
              title: "Mac App",
              workspaceRoot: wsRoot,
              deletedAt: null,
              archivedAt: null,
            },
          ],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            {
              id: sparkProj,
              title: "Spark Backend",
              workspaceRoot: wsRoot,
              deletedAt: null,
              archivedAt: null,
            },
          ],
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        const personal = coordinator.personalBinding!;
        const sideLocal = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}11111111-aaaa-4aaa-8aaa-111111111111`,
        );
        const sideRemote = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}22222222-bbbb-4bbb-8bbb-222222222222`,
        );
        const sideLocalEntry = coordinator.registerSideChat(
          sideLocal,
          ProjectId.make(`pavra-home-side-${personal.id}-11111111`),
        );
        const sideRemoteEntry = coordinator.registerSideChat(
          sideRemote,
          ProjectId.make(`pavra-home-side-${personal.id}-22222222`),
        );

        // 1. Dispatch tasks from Main, sideLocal (local Spark direct worker), and sideRemote (remote Mac direct worker).
        const mainDispatch = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "spark-audit",
            requestId: "hub-main-1",
            text: "Audit Spark config",
          })).message,
        ) as { readonly taskId: string };
        const sideLocalDispatch = decodeJson(
          (yield* coordinator.engine.run(sideLocal, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "spark-migrate",
            requestId: "hub-side-local-1",
            text: "Run Spark migrations",
          })).message,
        ) as { readonly taskId: string };
        const sideRemoteDispatch = decodeJson(
          (yield* coordinator.engine.run(sideRemote, {
            action: "dispatch",
            machineId: mac.id,
            projectId: macProj,
            workerName: "mac-release",
            requestId: "hub-side-remote-1",
            text: "Build Mac release",
          })).message,
        ) as { readonly taskId: string };
        const silentRemoteDispatch = decodeJson(
          (yield* coordinator.engine.run(sideRemote, {
            action: "dispatch",
            machineId: mac.id,
            projectId: macProj,
            workerName: "mac-silent",
            requestId: "hub-side-silent-1",
            text: "Silent telemetry check",
            handoffMode: "silent",
          })).message,
        ) as { readonly taskId: string };

        // 2. Scope controls: Main Chat defaults to scope:"all" (seeing main + active side chats with originChatId),
        //    scope:"this_chat" restricts to main only, and side chats are denied scope:"all".
        const mainAllStatus = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, { action: "status" })).message,
        ) as ReadonlyArray<{ readonly taskId: string; readonly originChatId?: string }>;
        expect(new Set(mainAllStatus.map((t) => t.taskId))).toEqual(
          new Set([
            mainDispatch.taskId,
            sideLocalDispatch.taskId,
            sideRemoteDispatch.taskId,
            silentRemoteDispatch.taskId,
          ]),
        );
        expect(mainAllStatus.find((t) => t.taskId === sideLocalDispatch.taskId)?.originChatId).toBe(
          sideLocal,
        );
        expect(
          mainAllStatus.find((t) => t.taskId === sideRemoteDispatch.taskId)?.originChatId,
        ).toBe(sideRemote);

        const mainOnlyStatus = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "status",
            scope: "this_chat",
          })).message,
        ) as ReadonlyArray<{ readonly taskId: string }>;
        expect(mainOnlyStatus.map((t) => t.taskId)).toEqual([mainDispatch.taskId]);

        const sideAllDenied = yield* Effect.result(
          coordinator.engine.run(sideLocal, { action: "status", scope: "all" }),
        );
        expect(Result.isFailure(sideAllDenied)).toBe(true);

        // Sibling side chats remain strictly isolated and cannot cancel or send follow-ups to another side chat's task.
        expect(
          yield* Effect.isFailure(
            coordinator.engine.run(sideRemote, {
              action: "cancel",
              taskId: sideLocalDispatch.taskId,
            }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            coordinator.engine.run(sideRemote, {
              action: "send",
              taskId: sideLocalDispatch.taskId,
              requestId: "side-hijack",
              text: "Hijack sibling side worker",
            }),
          ),
        ).toBe(true);

        // 3. Waiting approval on remote side-chat task pushes an idempotent hub briefing to Main Chat.
        yield* coordinator.engine.tick;
        const remoteWorkerThread = ThreadId.make("pavra-worker-" + sideRemoteDispatch.taskId);
        const remoteWorkerKey = taskKey("direct-start", sideRemoteDispatch.taskId);
        const remoteThreadState = member.threads.get(remoteWorkerThread)!;
        remoteThreadState.runs[0] = { ...remoteThreadState.runs[0]!, status: "waiting" };
        remoteThreadState.pendingRuntimeRequest = {
          id: RuntimeRequestId.make("req-hub-approval-1"),
          kind: "permission",
          createdAt: DateTime.makeUnsafe("2026-12-20T00:01:00.000Z"),
        };
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        const waitingBriefings = coordinator.sentMessages.filter(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-") &&
            m.text.includes("waiting_approval"),
        );
        expect(waitingBriefings).toHaveLength(1);
        expect(waitingBriefings[0]?.text).toContain(sideRemoteDispatch.taskId);

        // Repeated ticks and coordinator restart MUST NOT duplicate the waiting_approval briefing.
        yield* coordinator.engine.tick;
        const restarted = yield* coordinator.recreateEngine();
        yield* restarted.tick;
        const waitingAfterRestart = coordinator.sentMessages.filter(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-") &&
            m.text.includes("waiting_approval"),
        );
        expect(waitingAfterRestart).toHaveLength(1);

        // 4. Complete remote task (with secret in output + delivery file) & silent task; fail local Spark task.
        const outDir = NodePath.join(wsRoot, PAVRA_OUTPUT_DIR_NAME, sideRemoteDispatch.taskId);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(outDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(outDir, "build.txt"), "MAC RELEASE OK");
        });
        member.setRunStatus(
          remoteWorkerThread,
          remoteWorkerKey,
          "completed",
          "Build OK with key sk-ant-api03-1234567890abcdefghijklmnop",
        );
        const silentWorkerThread = ThreadId.make("pavra-worker-" + silentRemoteDispatch.taskId);
        const silentWorkerKey = taskKey("direct-start", silentRemoteDispatch.taskId);
        member.setRunStatus(silentWorkerThread, silentWorkerKey, "completed", "Silent done");
        yield* member.engine.tick;

        const localWorkerThread = ThreadId.make("pavra-worker-" + sideLocalDispatch.taskId);
        const localWorkerKey = taskKey("direct-start", sideLocalDispatch.taskId);
        coordinator.setRunStatus(localWorkerThread, localWorkerKey, "failed", "Migration failed");
        yield* restarted.tick;
        yield* restarted.tick;

        const hubMessages = coordinator.sentMessages.filter(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-"),
        );
        // Exactly 3 briefings: waiting_approval (remote), completed (remote), failed (local). ZERO for silent task!
        expect(hubMessages).toHaveLength(3);
        const completedHub = hubMessages.find((m) => m.text.includes('"event":"completed"'));
        expect(completedHub?.text).toContain(sideRemoteDispatch.taskId);
        expect(completedHub?.text).not.toContain("sk-ant-api03-1234567890abcdefghijklmnop");
        expect(hubMessages.some((m) => m.text.includes(silentRemoteDispatch.taskId))).toBe(false);
        expect(
          hubMessages.some(
            (m) => m.text.includes(sideLocalDispatch.taskId) && m.text.includes('"event":"failed"'),
          ),
        ).toBe(true);

        // Main Chat Hub can read delivery files from active sideRemote task.
        const remoteDetails = decodeDetails(
          yield* restarted.details(personal.threadId, sideRemoteDispatch.taskId),
        );
        expect(remoteDetails.deliveries).toHaveLength(1);
        const deliveryRead = yield* readAllDelivery(
          restarted,
          personal.threadId,
          sideRemoteDispatch.taskId,
          remoteDetails.deliveries![0]!.id,
        );
        expect(Buffer.from(deliveryRead.bytes).toString("utf8")).toBe("MAC RELEASE OK");

        // 5. Deleting sideRemote immediately revokes Main Chat visibility, details, and delivery reads.
        sideRemoteEntry.deleted = true;
        yield* restarted.tick;
        const afterDeleteStatus = decodeJson(
          (yield* restarted.run(personal.threadId, { action: "status" })).message,
        ) as ReadonlyArray<{ readonly taskId: string }>;
        expect(afterDeleteStatus.some((t) => t.taskId === sideRemoteDispatch.taskId)).toBe(false);
        expect(
          yield* Effect.isFailure(restarted.details(personal.threadId, sideRemoteDispatch.taskId)),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            restarted.readDelivery(
              personal.threadId,
              sideRemoteDispatch.taskId,
              remoteDetails.deliveries![0]!.id,
              0,
            ),
          ),
        ).toBe(true);

        void sideLocalEntry;
      }),
    ),
);

it.effect(
  "closes Astra Round 1 hub review findings: crash-safe hub persistence, transient lookup preservation, live subscriber eviction, archived batch deferral, superseded waiting cleanup, owner-only journal subscribe, and contact observation order",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkProj = ProjectId.make("proj-spark-r1");
        const macProj = ProjectId.make("proj-mac-r1");
        const macSecret = "92".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [sparkProj],
          coordinatorGrantsV2: true,
          members: [{ name: "Mac", secretHex: macSecret }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          projects: [macProj],
          coordinatorDigest: coordinatorNetwork.id,
        });
        const wsRoot = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-hub-r1-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );

        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [
            {
              id: macProj,
              title: "Mac App",
              workspaceRoot: wsRoot,
              deletedAt: null,
              archivedAt: null,
            },
          ],
        });
        let failMacPeer = false;
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            {
              id: sparkProj,
              title: "Spark App",
              workspaceRoot: wsRoot,
              deletedAt: null,
              archivedAt: null,
            },
          ],
          peerSender: (_peer, body) =>
            failMacPeer
              ? Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Member offline.",
                  }),
                )
              : member.engine.receive(body),
        });
        const personal = coordinator.personalBinding!;
        const side1 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}11111111-1111-4111-8111-111111111111`,
        );
        const side1Entry = coordinator.registerSideChat(
          side1,
          ProjectId.make(`pavra-home-side-${personal.id}-11111111`),
        );

        // P1-5: Temporarily make task-hub directory unwritable (replace with regular file blocker)
        // when a side-chat task completes -> delivery defers cleanly instead of losing the briefing!
        const hubBlockerPath = NodePath.join(
          coordinator.serverConfig.stateDir,
          "pavra",
          "task-hub",
        );
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.dirname(hubBlockerPath), { recursive: true, mode: 0o700 });
          await NodeFSP.writeFile(hubBlockerPath, "blocker", { mode: 0o600 });
        });
        const t1 = decodeJson(
          (yield* coordinator.engine.run(side1, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "spark-crash-safe",
            requestId: "r1-p15-1",
            text: "Crash safe check",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + t1.taskId),
          taskKey("direct-start", t1.taskId),
          "completed",
          "Finished safely",
        );
        yield* coordinator.engine.tick;
        // Hub storage was unavailable -> neither side chat nor Main Chat closed delivery prematurely!
        expect(coordinator.sentMessages.filter((m) => m.threadId === personal.threadId)).toEqual(
          [],
        );

        // Restore hub storage and restart coordinator -> BOTH side chat and Main Chat receive cleanly!
        yield* Effect.promise(() => NodeFSP.rm(hubBlockerPath, { force: true }));
        const restarted = yield* coordinator.recreateEngine();
        yield* restarted.tick;
        expect(
          coordinator.sentMessages.some(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-") &&
              m.text.includes(t1.taskId),
          ),
        ).toBe(true);

        // P2-8: Live Main Chat subscriber evicts deleted settled side-chat tasks on tick, AND
        // delivered-only hub receipts are pruned!
        const mainSub = yield* startSubscriber(restarted, personal.threadId);
        expect(mainSub.initial.some((item) => item.id === t1.taskId)).toBe(true);

        side1Entry.deleted = true;
        yield* restarted.tick;
        const evictedSnap = yield* mainSub.take;
        expect(evictedSnap.some((item) => item.id === t1.taskId)).toBe(false);
        const hubAfterDelete = yield* Effect.promise(() =>
          taskHubStore(coordinator.serverConfig.stateDir).read(personal.id),
        );
        expect(hubAfterDelete.delivered.some((d) => d.originChatId === side1)).toBe(false);
        yield* mainSub.stop;

        // P2-10: Stale turn-1 waiting_approval alert is dropped when turn-2 enters waiting_approval.
        const side2 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}22222222-2222-4222-8222-222222222222`,
        );
        coordinator.registerSideChat(
          side2,
          ProjectId.make(`pavra-home-side-${personal.id}-22222222`),
        );
        const t2 = decodeJson(
          (yield* restarted.run(side2, {
            action: "dispatch",
            machineId: mac.id,
            projectId: macProj,
            workerName: "mac-followup-wait",
            requestId: "r1-p210-1",
            text: "Followup waiting test",
          })).message,
        ) as { readonly taskId: string };
        yield* restarted.tick;
        const t2Worker = ThreadId.make("pavra-worker-" + t2.taskId);
        member.setRunStatus(t2Worker, taskKey("direct-start", t2.taskId), "completed", "Turn 1 OK");
        yield* member.engine.tick;
        yield* restarted.tick;
        // Seed a stale undelivered turn-1 waiting_approval pending notice directly into hub store,
        // then start turn-2 and put turn-2 into waiting_approval!
        const hubStore = taskHubStore(coordinator.serverConfig.stateDir);
        const staleKey = buildHubEventKey({
          taskId: t2.taskId,
          activeRequestKey: taskKey("direct-start", t2.taskId),
          turnSeq: 0,
          event: "waiting_approval",
        });
        yield* Effect.promise(() =>
          hubStore.enqueuePending(personal.id, {
            eventKey: staleKey,
            taskId: t2.taskId,
            originChatId: side2,
            originChatTitle: "Side chat",
            machineId: mac.id,
            machineName: "Mac",
            title: "Followup waiting test",
            status: "waiting",
            pendingAttention: "approval",
            event: "waiting_approval",
            createdAt: IsoDateTime.make("2026-12-25T10:00:00.000Z"),
          }),
        );
        yield* restarted.run(side2, {
          action: "send",
          taskId: t2.taskId,
          requestId: "r1-p210-turn2",
          text: "Turn 2 step",
        });
        yield* restarted.tick;
        const t2Thread = member.threads.get(t2Worker)!;
        const turn2Run = t2Thread.runs.at(-1)!;
        t2Thread.runs[t2Thread.runs.length - 1] = { ...turn2Run, status: "waiting" };
        t2Thread.pendingRuntimeRequest = {
          id: RuntimeRequestId.make("req-turn2-approval"),
          kind: "permission",
          createdAt: DateTime.makeUnsafe("2026-12-25T10:05:00.000Z"),
        };
        const beforeTurn2WaitCount = coordinator.sentMessages.filter(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-") &&
            m.text.includes("waiting_approval"),
        ).length;
        yield* member.engine.tick;
        yield* restarted.tick;
        const afterTurn2Wait = coordinator.sentMessages.filter(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-") &&
            m.text.includes("waiting_approval"),
        );
        // Only ONE waiting_approval alert delivered (turn 2); stale turn-1 alert was dropped!
        expect(afterTurn2Wait.length - beforeTurn2WaitCount).toBe(1);
        const hubAfterWait = yield* Effect.promise(() => hubStore.read(personal.id));
        expect(hubAfterWait.pending.some((p) => p.eventKey === staleKey)).toBe(false);

        // P3-15: Main succeeds contacting Mac, then side2 fails contacting Mac -> Main overview
        // reports state: "unreachable" while preserving Main's lastContactAt!
        const tMainContact = decodeJson(
          (yield* restarted.run(personal.threadId, {
            action: "notify",
            machineId: mac.id,
            requestId: "r1-p315-main",
            text: "Main Mac contact",
          })).message,
        ) as { readonly taskId: string };
        yield* TestClock.adjust(Duration.seconds(10));
        yield* restarted.tick;
        const afterMainOk = decodeOverview(
          yield* restarted.overview({ threadId: personal.threadId }),
        );
        const macAfterOk = afterMainOk.machines.find((m) => m.id === mac.id)!;
        expect(macAfterOk.state).toBe("contacted");
        expect(macAfterOk.lastContactAt).not.toBeNull();

        failMacPeer = true;
        yield* TestClock.adjust(Duration.seconds(5));
        yield* restarted.tick;
        const afterSideFail = decodeOverview(
          yield* restarted.overview({ threadId: personal.threadId }),
        );
        const macAfterFail = afterSideFail.machines.find((m) => m.id === mac.id)!;
        expect(macAfterFail.state).toBe("unreachable");
        expect(macAfterFail.lastContactAt).toBe(macAfterOk.lastContactAt);

        // P2-12: Owner-only subscribe (`includeSideChats: false`) preserves Main's own failed task
        // even when 8 newer side-chat tasks settle!
        failMacPeer = false;
        const mainFail = decodeJson(
          (yield* restarted.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "spark-main-fail",
            requestId: "r1-p212-main-fail",
            text: "Main failing task",
          })).message,
        ) as { readonly taskId: string };
        yield* restarted.tick;
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + mainFail.taskId),
          taskKey("direct-start", mainFail.taskId),
          "failed",
          "Main failed",
        );
        yield* TestClock.adjust(Duration.seconds(1));
        yield* restarted.tick;
        for (let i = 0; i < 8; i += 1) {
          const sideDone = decodeJson(
            (yield* restarted.run(side2, {
              action: "dispatch",
              machineId: coordinatorNetwork.id,
              projectId: sparkProj,
              workerName: `spark-side-done-${i}`,
              requestId: `r1-p212-side-${i}`,
              text: `Side settled ${i}`,
            })).message,
          ) as { readonly taskId: string };
          yield* restarted.tick;
          coordinator.setRunStatus(
            ThreadId.make("pavra-worker-" + sideDone.taskId),
            taskKey("direct-start", sideDone.taskId),
            "completed",
            `Side ok ${i}`,
          );
          yield* TestClock.adjust(Duration.seconds(1));
          yield* restarted.tick;
        }
        const ownerOnlyMainSnap = yield* restarted
          .subscribe(personal.threadId, { includeSideChats: false })
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        expect(ownerOnlyMainSnap.some((item) => item.id === mainFail.taskId)).toBe(true);
        expect(ownerOnlyMainSnap.every((item) => item.originChatId === undefined)).toBe(true);
        void tMainContact;
      }),
    ),
);

it.effect(
  "Astra Round 2 regressions: batch crash recovery blocks during hub outage, follow-up send never overwrites undelivered completion, status/subscribe revalidation catches races, and title redacts before truncation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkProj = ProjectId.make("proj-spark-r2");
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [sparkProj],
          coordinatorGrantsV2: true,
          members: [],
        });

        let holdMainSend = false;
        let onResolveHook: ((threadId: ThreadId) => void) | null = null;
        let onActiveSideHook: (() => void) | null = null;
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            {
              id: sparkProj,
              title: "Spark App",
              workspaceRoot: "/tmp/spark-r2",
              deletedAt: null,
              archivedAt: null,
            },
          ],
          onSendToThread: ({ threadId }) => {
            if (holdMainSend && threadId === coordinator.personalBinding?.threadId) {
              return Effect.fail(
                new OrchestrationDispatchCommandError({ message: "Main temporarily offline" }),
              );
            }
            return Effect.void;
          },
          onResolvePersonalConversation: (tid) =>
            Effect.sync(() => {
              onResolveHook?.(tid);
            }),
          onActiveSideChats: () =>
            Effect.sync(() => {
              onActiveSideHook?.();
            }),
        });
        const personal = coordinator.personalBinding!;
        const hubBlockerPath = NodePath.join(
          coordinator.serverConfig.stateDir,
          "pavra",
          "task-hub",
        );
        const handoffStore = taskHandoffStore(coordinator.serverConfig.stateDir);
        const hubStore = taskHubStore(coordinator.serverConfig.stateDir);

        // 1. Batch crash reconciliation (BOTH unsealed pendingBatch AND sealed inFlightBatches)
        //    must block batch delivery while task-hub is unavailable so restart never duplicates!
        const sideBatch1 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}33333333-3333-4333-8333-333333333333`,
        );
        const sideBatch2 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}44444444-4444-4444-8444-444444444444`,
        );
        coordinator.registerSideChat(
          sideBatch1,
          ProjectId.make(`pavra-home-side-${personal.id}-33333333`),
          { title: "Batch Pending Chat" },
        );
        coordinator.registerSideChat(
          sideBatch2,
          ProjectId.make(`pavra-home-side-${personal.id}-44444444`),
          { title: "Batch Sealed Chat" },
        );
        yield* Effect.promise(() => handoffStore.setDefaultMode(personal.id, "batch"));

        const b1 = decodeJson(
          (yield* coordinator.engine.run(sideBatch1, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "batch-pending-w",
            requestId: "r2-batch-pending-1",
            text: "Batch pending crash task",
          })).message,
        ) as { readonly taskId: string };
        const b2 = decodeJson(
          (yield* coordinator.engine.run(sideBatch2, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "batch-sealed-w",
            requestId: "r2-batch-sealed-1",
            text: "Batch sealed crash task",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;

        // Simulate crash: outbox rows are completed + returned:false while handoffStore already
        // holds an unsealed pendingBatch entry (b1) and a sealed inFlightBatch (b2)!
        const rawLedgerForBatch = (yield* coordinator.readRawLedger()) as {
          readonly version: number;
          readonly machineId: string;
          readonly outbox: ReadonlyArray<Outbox>;
          readonly inbox: ReadonlyArray<Inbox>;
          readonly directWorkers?: ReadonlyArray<DirectWorkerRecord>;
        };
        yield* coordinator.writeRawLedger({
          ...rawLedgerForBatch,
          outbox: rawLedgerForBatch.outbox.map((row) =>
            row.id === b1.taskId || row.id === b2.taskId
              ? { ...row, status: "completed" as const, returned: false, result: `Done ${row.id}` }
              : row,
          ),
          directWorkers: (rawLedgerForBatch.directWorkers ?? []).map((w) =>
            w.id === b1.taskId || w.id === b2.taskId
              ? { ...w, status: "completed" as const, result: `Done ${w.id}` }
              : w,
          ),
        });
        yield* Effect.promise(async () => {
          await handoffStore.enqueueBatchCompletion(personal.id, {
            taskId: b1.taskId,
            assistant: sideBatch1,
            machineId: coordinatorNetwork.id,
            machineName: "Spark",
            workerName: "batch-pending-w",
            title: "Batch pending crash task",
            status: "completed",
            result: `Done ${b1.taskId}`,
            resultKey: `result-${b1.taskId}`,
            bufferedAt: "2026-12-25T00:00:00.000Z",
          });
          await handoffStore.enqueueBatchCompletion(personal.id, {
            taskId: b2.taskId,
            assistant: sideBatch2,
            machineId: coordinatorNetwork.id,
            machineName: "Spark",
            workerName: "batch-sealed-w",
            title: "Batch sealed crash task",
            status: "completed",
            result: `Done ${b2.taskId}`,
            resultKey: `result-${b2.taskId}`,
            bufferedAt: "2026-12-25T00:00:00.000Z",
          });
          await handoffStore.sealBatchForDelivery(
            personal.id,
            sideBatch2,
            "2026-12-25T00:00:01.000Z",
          );
          await NodeFSP.rm(hubBlockerPath, { recursive: true, force: true });
          await NodeFSP.mkdir(NodePath.dirname(hubBlockerPath), { recursive: true, mode: 0o700 });
          await NodeFSP.writeFile(hubBlockerPath, "hub-blocker", { mode: 0o600 });
        });
        const sealedBeforeOutage = yield* Effect.promise(() => handoffStore.read(personal.id));
        const originalSealedReceipt = sealedBeforeOutage.inFlightBatches![0]!.deliveryReceiptKey;

        const restarted1 = yield* coordinator.recreateEngine();
        yield* TestClock.adjust(Duration.seconds(60));
        yield* restarted1.tick;
        // During outage: ZERO batch or result notifications sent to either side chat or Main!
        expect(
          coordinator.sentMessages.filter(
            (m) => m.threadId === sideBatch1 || m.threadId === sideBatch2,
          ),
        ).toEqual([]);
        expect(coordinator.sentMessages.filter((m) => m.threadId === personal.threadId)).toEqual(
          [],
        );
        const stateDuringOutage = yield* Effect.promise(() => handoffStore.read(personal.id));
        expect(stateDuringOutage.pendingBatch).toHaveLength(1);
        expect(stateDuringOutage.inFlightBatches![0]!.deliveryReceiptKey).toBe(
          originalSealedReceipt,
        );

        // Restore hub storage -> each side chat gets EXACTLY ONE batch message (zero result dupes)
        // and Main Chat gets ONE briefing per task!
        yield* Effect.promise(() => NodeFSP.rm(hubBlockerPath, { force: true }));
        yield* restarted1.tick;
        const b1SideMsgs = coordinator.sentMessages.filter((m) => m.threadId === sideBatch1);
        const b2SideMsgs = coordinator.sentMessages.filter((m) => m.threadId === sideBatch2);
        expect(b1SideMsgs).toHaveLength(1);
        expect(String(b1SideMsgs[0]!.messageId)).toMatch(/^pavra-message-batch-/);
        expect(b2SideMsgs).toHaveLength(1);
        expect(String(b2SideMsgs[0]!.messageId)).toBe(`pavra-message-${originalSealedReceipt}`);
        const hubMsgsAfterBatch = coordinator.sentMessages.filter(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-"),
        );
        expect(hubMsgsAfterBatch.filter((m) => m.text.includes(b1.taskId))).toHaveLength(1);
        expect(hubMsgsAfterBatch.filter((m) => m.text.includes(b2.taskId))).toHaveLength(1);

        // Switch back to immediate mode for remaining tests.
        yield* Effect.promise(() => handoffStore.setDefaultMode(personal.id, "immediate"));

        // 2. Follow-up `send` during hub outage must NOT overwrite undelivered turn-1 completion!
        const sideFollow = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}55555555-5555-4555-8555-555555555555`,
        );
        coordinator.registerSideChat(
          sideFollow,
          ProjectId.make(`pavra-home-side-${personal.id}-55555555`),
          { title: "Followup Outage Chat" },
        );
        const f1 = decodeJson(
          (yield* restarted1.run(sideFollow, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "outage-followup-w",
            requestId: "r2-followup-1",
            text: "Outage turn 1",
          })).message,
        ) as { readonly taskId: string };
        yield* restarted1.tick;
        yield* Effect.promise(async () => {
          await NodeFSP.rm(hubBlockerPath, { recursive: true, force: true });
          await NodeFSP.writeFile(hubBlockerPath, "hub-blocker", { mode: 0o600 });
        });
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + f1.taskId),
          taskKey("direct-start", f1.taskId),
          "completed",
          "Turn 1 precious report",
        );
        yield* restarted1.tick;
        // Turn 1 is completed + returned:false during hub outage -> distinct follow-up MUST fail!
        const blockedTurn2 = yield* restarted1
          .run(sideFollow, {
            action: "send",
            taskId: f1.taskId,
            requestId: "r2-followup-2",
            text: "Outage turn 2",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(blockedTurn2)).toBe(true);
        const preservedTurn1 = decodeDetails(yield* restarted1.details(sideFollow, f1.taskId));
        expect(preservedTurn1.status).toBe("completed");
        expect(preservedTurn1.result).toBe("Turn 1 precious report");

        // Restore hub storage -> turn 1 delivers to BOTH side chat and Main, then turn 2 runs cleanly!
        yield* Effect.promise(() => NodeFSP.rm(hubBlockerPath, { force: true }));
        yield* restarted1.tick;
        expect(
          coordinator.sentMessages.some(
            (m) => m.threadId === sideFollow && m.text.includes("Turn 1 precious report"),
          ),
        ).toBe(true);
        expect(
          coordinator.sentMessages.some(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-") &&
              m.text.includes("Turn 1 precious report"),
          ),
        ).toBe(true);
        yield* restarted1.run(sideFollow, {
          action: "send",
          taskId: f1.taskId,
          requestId: "r2-followup-2",
          text: "Outage turn 2",
        });
        yield* restarted1.tick;
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + f1.taskId),
          taskKey("direct-send", f1.taskId, "r2-followup-2"),
          "completed",
          "Turn 2 final report",
        );
        yield* restarted1.tick;
        expect(
          coordinator.sentMessages.some(
            (m) => m.threadId === sideFollow && m.text.includes("Turn 2 final report"),
          ),
        ).toBe(true);
        expect(
          coordinator.sentMessages.some(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-") &&
              m.text.includes("Turn 2 final report"),
          ),
        ).toBe(true);

        // 3. Title truncation must NOT defeat secret redaction on disk or in Main Chat briefing!
        const sideSecret = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}66666666-6666-4666-8666-666666666666`,
        );
        coordinator.registerSideChat(
          sideSecret,
          ProjectId.make(`pavra-home-side-${personal.id}-66666666`),
          { title: `${"B".repeat(101)} password="SIDEKEY" end` },
        );
        holdMainSend = true;
        const secretTask = decodeJson(
          (yield* restarted1.run(sideSecret, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "secret-trunc-w",
            requestId: "r2-secret-trunc-1",
            text: `${"A".repeat(101)} password="DEMOXYZ" continue`,
          })).message,
        ) as { readonly taskId: string };
        yield* restarted1.tick;
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + secretTask.taskId),
          taskKey("direct-start", secretTask.taskId),
          "completed",
          "Secret task finished",
        );
        yield* restarted1.tick;
        const pendingHub = yield* Effect.promise(() => hubStore.read(personal.id));
        const pendingSecretNotice = pendingHub.pending.find((p) => p.taskId === secretTask.taskId);
        expect(pendingSecretNotice).toBeDefined();
        expect(JSON.stringify(pendingSecretNotice)).not.toContain("DEMOXYZ");
        expect(JSON.stringify(pendingSecretNotice)).not.toContain("SIDEKEY");

        holdMainSend = false;
        yield* restarted1.tick;
        const secretHubBriefing = coordinator.sentMessages.find(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-") &&
            m.text.includes(secretTask.taskId),
        );
        expect(secretHubBriefing).toBeDefined();
        expect(secretHubBriefing!.text).not.toContain("DEMOXYZ");
        expect(secretHubBriefing!.text).not.toContain("SIDEKEY");

        // 4a. Delete a side origin during the Main lookup of an unqualified `status` request ->
        //     returned list must NOT contain its taskId or originChatId!
        const sideRace = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}77777777-7777-4777-8777-777777777777`,
        );
        const sideRaceEntry = coordinator.registerSideChat(
          sideRace,
          ProjectId.make(`pavra-home-side-${personal.id}-77777777`),
          { title: "Race Delete Chat" },
        );
        const raceTask = decodeJson(
          (yield* restarted1.run(sideRace, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "race-status-w",
            requestId: "r2-race-status-1",
            text: "Status delete race task",
          })).message,
        ) as { readonly taskId: string };
        yield* restarted1.tick;

        let mainLookupCount = 0;
        onResolveHook = (tid) => {
          if (tid === personal.threadId) {
            mainLookupCount += 1;
            if (mainLookupCount === 2) {
              sideRaceEntry.deleted = true;
            }
          }
        };
        const statusRes = decodeJson(
          (yield* restarted1.run(personal.threadId, { action: "status" })).message,
        ) as ReadonlyArray<{ readonly taskId: string; readonly originChatId?: string }>;
        onResolveHook = null;
        expect(mainLookupCount).toBeGreaterThanOrEqual(2);
        expect(statusRes.some((item) => item.taskId === raceTask.taskId)).toBe(false);
        expect(statusRes.some((item) => item.originChatId === sideRace)).toBe(false);

        // 4b. Replace Main's threadId while preserving binding UUID during initial `subscribe`
        //     directory enumeration -> retired Main subscriber MUST fail and receive nothing!
        const oldMainThreadId = personal.threadId;
        onActiveSideHook = () => {
          coordinator.personalBinding = {
            ...personal,
            threadId: ThreadId.make("pavra-assistant-replaced-r2-sub"),
          };
        };
        const replacedSubResult = yield* restarted1
          .subscribe(oldMainThreadId)
          .pipe(Stream.runHead, Effect.result);
        onActiveSideHook = null;
        expect(Result.isFailure(replacedSubResult)).toBe(true);
      }),
    ),
);

it.effect(
  "Astra Round 3 regressions: remote pre-poll preserves turn 1 on send, room invocation preserves undelivered personal completion, deleted origin during Main lookup suppresses briefing, and Main status redacts side titles",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkProj = ProjectId.make("proj-spark-r3");
        const macProj = ProjectId.make("proj-mac-r3");
        const macSecret = "a3".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [sparkProj],
          coordinatorGrantsV2: true,
          members: [{ name: "Mac", secretHex: macSecret }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          projects: [macProj],
          coordinatorDigest: coordinatorNetwork.id,
        });

        let holdMainSend = false;
        let onResolveHook: ((threadId: ThreadId) => void) | null = null;
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [
            {
              id: macProj,
              title: "Mac App",
              workspaceRoot: "/tmp/mac-r3",
              deletedAt: null,
              archivedAt: null,
            },
          ],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            {
              id: sparkProj,
              title: "Spark App",
              workspaceRoot: "/tmp/spark-r3",
              deletedAt: null,
              archivedAt: null,
            },
          ],
          peerSender: (_peer, body) => member.engine.receive(body),
          onSendToThread: ({ threadId }) => {
            if (holdMainSend && threadId === coordinator.personalBinding?.threadId) {
              return Effect.fail(
                new OrchestrationDispatchCommandError({ message: "Main offline" }),
              );
            }
            return Effect.void;
          },
          onResolvePersonalConversation: (tid) =>
            Effect.sync(() => {
              onResolveHook?.(tid);
            }),
        });
        const personal = coordinator.personalBinding!;
        const hubBlockerPath = NodePath.join(
          coordinator.serverConfig.stateDir,
          "pavra",
          "task-hub",
        );

        // 1. Remote completion finished BEFORE coordinator polls: personal `send` must poll
        //    `directStatus`, deliver turn 1 (side=1, Main=1), then run turn 2 (side=1, Main=1)!
        const sideRemote = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}88888888-8888-4888-8888-888888888888`,
        );
        coordinator.registerSideChat(
          sideRemote,
          ProjectId.make(`pavra-home-side-${personal.id}-88888888`),
          { title: `${"C".repeat(101)} password="STATUSKEY" end` },
        );
        const remTask = decodeJson(
          (yield* coordinator.engine.run(sideRemote, {
            action: "dispatch",
            machineId: mac.id,
            projectId: macProj,
            workerName: "mac-prepoll-w",
            requestId: "r3-remote-turn1",
            text: "Remote turn 1 work",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;

        // 4 (checked early while active): Main unqualified status, task-specific status, details,
        // and subscribe MUST redact the synthetic password in sideRemote's title!
        const statusListMsg = (yield* coordinator.engine.run(personal.threadId, {
          action: "status",
        })).message;
        const statusSingleMsg = (yield* coordinator.engine.run(personal.threadId, {
          action: "status",
          taskId: remTask.taskId,
        })).message;
        const detailsMain = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, remTask.taskId),
        );
        const subSnap = yield* coordinator.engine
          .subscribe(personal.threadId)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        expect(statusListMsg).not.toContain("STATUSKEY");
        expect(statusSingleMsg).not.toContain("STATUSKEY");
        expect(JSON.stringify(detailsMain)).not.toContain("STATUSKEY");
        expect(JSON.stringify(subSnap)).not.toContain("STATUSKEY");

        // Finish turn 1 on member WITHOUT running coordinator.engine.tick (coordinator still sees `working`).
        const remWorkerThread = ThreadId.make("pavra-worker-" + remTask.taskId);
        member.setRunStatus(
          remWorkerThread,
          taskKey("direct-start", remTask.taskId),
          "completed",
          "Remote turn 1 precious output",
        );
        yield* member.engine.tick;

        // Immediately send turn 2 before coordinator polled turn 1!
        yield* coordinator.engine.run(sideRemote, {
          action: "send",
          taskId: remTask.taskId,
          requestId: "r3-remote-turn2",
          text: "Remote turn 2 follow-up",
        });
        yield* coordinator.engine.tick;
        // Turn 1 reached BOTH side chat AND Main Chat even while turn 2 is working!
        expect(
          coordinator.sentMessages.filter(
            (m) => m.threadId === sideRemote && m.text.includes("Remote turn 1 precious output"),
          ),
        ).toHaveLength(1);
        expect(
          coordinator.sentMessages.filter(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-") &&
              m.text.includes("Remote turn 1 precious output"),
          ),
        ).toHaveLength(1);

        // Complete turn 2 -> BOTH side chat AND Main Chat receive turn 2!
        member.setRunStatus(
          remWorkerThread,
          taskKey("direct-send", remTask.taskId, "r3-remote-turn2"),
          "completed",
          "Remote turn 2 final output",
        );
        yield* member.engine.tick;
        yield* TestClock.adjust(Duration.seconds(10));
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.filter(
            (m) => m.threadId === sideRemote && m.text.includes("Remote turn 2 final output"),
          ),
        ).toHaveLength(1);
        expect(
          coordinator.sentMessages.filter(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-") &&
              m.text.includes("Remote turn 2 final output"),
          ),
        ).toHaveLength(1);

        // 2. Room invocation during hub outage must NOT overwrite undelivered personal completion!
        const sideRoom = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}99999999-9999-4999-8999-999999999999`,
        );
        coordinator.registerSideChat(
          sideRoom,
          ProjectId.make(`pavra-home-side-${personal.id}-99999999`),
          { title: "Room Outage Chat" },
        );
        const roomTask = decodeJson(
          (yield* coordinator.engine.run(sideRoom, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "room-outage-w",
            requestId: "r3-room-turn1",
            text: "Room outage turn 1",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        yield* Effect.promise(async () => {
          await NodeFSP.rm(hubBlockerPath, { recursive: true, force: true });
          await NodeFSP.writeFile(hubBlockerPath, "hub-blocker", { mode: 0o600 });
        });
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + roomTask.taskId),
          taskKey("direct-start", roomTask.taskId),
          "completed",
          "Original personal report preserved",
        );
        yield* coordinator.engine.tick;
        const roomInvokeDuringOutage = yield* coordinator.engine.familyWorkerBridge
          .invokeRoomWorker({
            workerId: roomTask.taskId,
            requestId: "r3-room-inv-1",
            prompt: "Room attempt during outage",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(roomInvokeDuringOutage)).toBe(true);

        // Restore hub storage -> original personal report delivers cleanly to side AND Main!
        yield* Effect.promise(() => NodeFSP.rm(hubBlockerPath, { force: true }));
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.some(
            (m) => m.threadId === sideRoom && m.text.includes("Original personal report preserved"),
          ),
        ).toBe(true);
        expect(
          coordinator.sentMessages.some(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-") &&
              m.text.includes("Original personal report preserved"),
          ),
        ).toBe(true);

        // 3. Deleting the side origin during syncMainChatHubBriefings's Main lookup must NOT send
        //    a hub briefing to Main Chat!
        const sideDel = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab`,
        );
        const sideDelEntry = coordinator.registerSideChat(
          sideDel,
          ProjectId.make(`pavra-home-side-${personal.id}-aaaaaaab`),
          { title: "Delete Race Briefing Chat" },
        );
        holdMainSend = true;
        const delTask = decodeJson(
          (yield* coordinator.engine.run(sideDel, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "del-briefing-w",
            requestId: "r3-del-briefing-1",
            text: "Delete race briefing task",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + delTask.taskId),
          taskKey("direct-start", delTask.taskId),
          "completed",
          "Should never brief after deletion",
        );
        yield* coordinator.engine.tick;
        holdMainSend = false;
        let mainChecksDuringBriefing = 0;
        onResolveHook = (tid) => {
          if (tid === personal.threadId) {
            mainChecksDuringBriefing += 1;
            // Call 1 is syncMainChatHubBriefings entry; call 2 is the pre-send Main re-check!
            if (mainChecksDuringBriefing === 2) {
              sideDelEntry.deleted = true;
            }
          }
        };
        yield* coordinator.engine.tick;
        onResolveHook = null;
        expect(mainChecksDuringBriefing).toBeGreaterThanOrEqual(2);
        expect(
          coordinator.sentMessages.some(
            (m) => m.threadId === personal.threadId && m.text.includes(delTask.taskId),
          ),
        ).toBe(false);
      }),
    ),
);

it.effect(
  "Astra Round 4 regressions: native completion before tick (remote & local), member settle between directStatus and directSend, Main briefing delivery before turn 2, deletion during native.tell Main lookup, and caller archive/delete during directStatus",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkProj = ProjectId.make("proj-spark-r4");
        const macProj = ProjectId.make("proj-mac-r4");
        const macSecret = "a4".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [sparkProj],
          coordinatorGrantsV2: true,
          members: [{ name: "Mac", secretHex: macSecret }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          projects: [macProj],
          coordinatorDigest: coordinatorNetwork.id,
        });

        let holdMainSend = false;
        let onResolveHook: ((threadId: ThreadId) => void) | null = null;
        let onPeerBodyHook: ((body: string) => Effect.Effect<void>) | null = null;
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [
            {
              id: macProj,
              title: "Mac App",
              workspaceRoot: "/tmp/mac-r4",
              deletedAt: null,
              archivedAt: null,
            },
          ],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            {
              id: sparkProj,
              title: "Spark App",
              workspaceRoot: "/tmp/spark-r4",
              deletedAt: null,
              archivedAt: null,
            },
          ],
          peerSender: (_peer, body) =>
            Effect.gen(function* () {
              if (onPeerBodyHook) yield* onPeerBodyHook(body);
              return yield* member.engine.receive(body);
            }),
          onSendToThread: ({ threadId }) => {
            if (holdMainSend && threadId === coordinator.personalBinding?.threadId) {
              return Effect.fail(
                new OrchestrationDispatchCommandError({ message: "Main offline" }),
              );
            }
            return Effect.void;
          },
          onResolvePersonalConversation: (tid) =>
            Effect.sync(() => {
              onResolveHook?.(tid);
            }),
        });
        const personal = coordinator.personalBinding!;

        // 1a. Remote native completion BEFORE member.engine.tick: turn 1 reaches BOTH side chat
        //     (1) AND Main Chat (1) BEFORE turn 2 reaches the member!
        const side1 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}11111111-4444-4111-8111-111111111111`,
        );
        coordinator.registerSideChat(
          side1,
          ProjectId.make(`pavra-home-side-${personal.id}-11114444`),
          { title: "Remote Native Chat" },
        );
        const r1 = decodeJson(
          (yield* coordinator.engine.run(side1, {
            action: "dispatch",
            machineId: mac.id,
            projectId: macProj,
            workerName: "mac-native-w",
            requestId: "r4-rem-1",
            text: "Remote native turn 1",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        const r1Worker = ThreadId.make("pavra-worker-" + r1.taskId);
        // Complete natively on member WITHOUT running member.engine.tick!
        member.setRunStatus(
          r1Worker,
          taskKey("direct-start", r1.taskId),
          "completed",
          "Remote native turn 1 report",
        );
        let mainCountWhenTurn2HitMember = -1;
        let sideCountWhenTurn2HitMember = -1;
        onPeerBodyHook = (body) =>
          Effect.sync(() => {
            const parsed = decodeJson(body) as {
              readonly action?: string;
              readonly requestId?: string;
            };
            if (parsed.action === "directSend" && parsed.requestId === "r4-rem-2") {
              sideCountWhenTurn2HitMember = coordinator.sentMessages.filter(
                (m) => m.threadId === side1 && m.text.includes("Remote native turn 1 report"),
              ).length;
              mainCountWhenTurn2HitMember = coordinator.sentMessages.filter(
                (m) =>
                  m.threadId === personal.threadId &&
                  String(m.messageId).startsWith("pavra-message-hub-") &&
                  m.text.includes("Remote native turn 1 report"),
              ).length;
            }
          });
        yield* coordinator.engine.run(side1, {
          action: "send",
          taskId: r1.taskId,
          requestId: "r4-rem-2",
          text: "Remote native turn 2",
        });
        onPeerBodyHook = null;
        expect(sideCountWhenTurn2HitMember).toBe(1);
        expect(mainCountWhenTurn2HitMember).toBe(1);

        // 1b. Member completes turn 2 BETWEEN `directStatus` response and `directSend` follow-up!
        let settledBetweenStatusAndSend = false;
        onPeerBodyHook = (body) =>
          Effect.gen(function* () {
            const parsed = decodeJson(body) as {
              readonly action?: string;
              readonly requestId?: string;
            };
            if (
              parsed.action === "directSend" &&
              parsed.requestId === "r4-rem-3" &&
              !settledBetweenStatusAndSend
            ) {
              settledBetweenStatusAndSend = true;
              member.setRunStatus(
                r1Worker,
                taskKey("direct-send", r1.taskId, "r4-rem-2"),
                "completed",
                "Turn 2 settled mid-flight",
              );
              yield* member.engine.tick;
            }
          });
        yield* coordinator.engine.run(side1, {
          action: "send",
          taskId: r1.taskId,
          requestId: "r4-rem-3",
          text: "Remote native turn 3",
        });
        onPeerBodyHook = null;
        expect(settledBetweenStatusAndSend).toBe(true);
        expect(
          coordinator.sentMessages.filter(
            (m) => m.threadId === side1 && m.text.includes("Turn 2 settled mid-flight"),
          ),
        ).toHaveLength(1);
        expect(
          coordinator.sentMessages.filter(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-") &&
              m.text.includes("Turn 2 settled mid-flight"),
          ),
        ).toHaveLength(1);

        // 1c. Local native completion BEFORE coordinator tick -> side=1 & Main=1 delivered before turn 2!
        const sideLocal = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}22222222-4444-4222-8222-222222222222`,
        );
        coordinator.registerSideChat(
          sideLocal,
          ProjectId.make(`pavra-home-side-${personal.id}-22224444`),
          { title: "Local Native Chat" },
        );
        const l1 = decodeJson(
          (yield* coordinator.engine.run(sideLocal, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "local-native-w",
            requestId: "r4-loc-1",
            text: "Local native turn 1",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        // Finish natively WITHOUT calling coordinator.engine.tick!
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + l1.taskId),
          taskKey("direct-start", l1.taskId),
          "completed",
          "Local native turn 1 report",
        );
        yield* coordinator.engine.run(sideLocal, {
          action: "send",
          taskId: l1.taskId,
          requestId: "r4-loc-2",
          text: "Local native turn 2",
        });
        expect(
          coordinator.sentMessages.filter(
            (m) => m.threadId === sideLocal && m.text.includes("Local native turn 1 report"),
          ),
        ).toHaveLength(1);
        expect(
          coordinator.sentMessages.filter(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-") &&
              m.text.includes("Local native turn 1 report"),
          ),
        ).toHaveLength(1);

        // 2. Deleting side origin during native.tell's 3rd Main lookup suppresses the briefing!
        const sideDel3 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}33333333-4444-4333-8333-333333333333`,
        );
        const sideDel3Entry = coordinator.registerSideChat(
          sideDel3,
          ProjectId.make(`pavra-home-side-${personal.id}-33334444`),
          { title: "Delete In Tell Chat" },
        );
        holdMainSend = true;
        const d3 = decodeJson(
          (yield* coordinator.engine.run(sideDel3, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "del-tell-w",
            requestId: "r4-del-tell-1",
            text: "Delete in native.tell test",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + d3.taskId),
          taskKey("direct-start", d3.taskId),
          "completed",
          "Should never brief during native.tell delete",
        );
        yield* coordinator.engine.tick;
        holdMainSend = false;
        let mainLookupInSync = 0;
        onResolveHook = (tid) => {
          if (tid === personal.threadId) {
            mainLookupInSync += 1;
            // Lookup 1: syncMainChatHubBriefings entry; Lookup 2: pre-tell check; Lookup 3: native.tell!
            if (mainLookupInSync === 3) {
              sideDel3Entry.deleted = true;
            }
          }
        };
        yield* coordinator.engine.tick;
        onResolveHook = null;
        expect(mainLookupInSync).toBeGreaterThanOrEqual(3);
        expect(
          coordinator.sentMessages.some(
            (m) => m.threadId === personal.threadId && m.text.includes(d3.taskId),
          ),
        ).toBe(false);

        // 3. Archiving or deleting the originating chat during remote `directStatus` pre-poll
        //    must reject the follow-up WITHOUT sending `directSend`!
        const sideArchDuringPoll = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}44444444-4444-4444-8444-444444444444`,
        );
        const sideArchEntry = coordinator.registerSideChat(
          sideArchDuringPoll,
          ProjectId.make(`pavra-home-side-${personal.id}-44444444`),
          { title: "Archive During Status Chat" },
        );
        const archTask = decodeJson(
          (yield* coordinator.engine.run(sideArchDuringPoll, {
            action: "dispatch",
            machineId: mac.id,
            projectId: macProj,
            workerName: "mac-arch-poll-w",
            requestId: "r4-arch-1",
            text: "Archive during poll turn 1",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        let directSendForwarded = false;
        onPeerBodyHook = (body) =>
          Effect.sync(() => {
            const parsed = decodeJson(body) as { readonly action?: string };
            if (parsed.action === "directStatus") {
              sideArchEntry.archived = true;
            }
            if (parsed.action === "directSend") {
              directSendForwarded = true;
            }
          });
        const archSendRes = yield* coordinator.engine
          .run(sideArchDuringPoll, {
            action: "send",
            taskId: archTask.taskId,
            requestId: "r4-arch-2",
            text: "Should be rejected after archive",
          })
          .pipe(Effect.result);
        onPeerBodyHook = null;
        expect(Result.isFailure(archSendRes)).toBe(true);
        expect(directSendForwarded).toBe(false);

        // Repeat with deletion during `directStatus`!
        sideArchEntry.archived = false;
        onPeerBodyHook = (body) =>
          Effect.sync(() => {
            const parsed = decodeJson(body) as { readonly action?: string };
            if (parsed.action === "directStatus") {
              sideArchEntry.deleted = true;
            }
            if (parsed.action === "directSend") {
              directSendForwarded = true;
            }
          });
        const delSendRes = yield* coordinator.engine
          .run(sideArchDuringPoll, {
            action: "send",
            taskId: archTask.taskId,
            requestId: "r4-del-2",
            text: "Should be rejected after delete",
          })
          .pipe(Effect.result);
        onPeerBodyHook = null;
        expect(Result.isFailure(delSendRes)).toBe(true);
        expect(directSendForwarded).toBe(false);
      }),
    ),
);

it.effect(
  "Astra Round 5 regressions: transient inspection failure & project-auth late settle preserve turn 1, Main briefing ordering blocks turn 2 during outages/pending briefings, and legacy 2.17.0 member without directSendGuarded never loses turn 1",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkProj = ProjectId.make("proj-spark-r5");
        const macProj = ProjectId.make("proj-mac-r5");
        const macSecret = "a5".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [sparkProj],
          coordinatorGrantsV2: true,
          members: [{ name: "Mac", secretHex: macSecret }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          projects: [macProj],
          coordinatorDigest: coordinatorNetwork.id,
        });

        let failMainTell = false;
        let failLocalProjection = false;
        let onGetProjectHook: ((projectId: ProjectId) => void) | null = null;
        let onSideTellHook: ((threadId: ThreadId) => Effect.Effect<void>) | null = null;
        let legacy217MemberMode = false;
        let legacyDirectSendCount = 0;

        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [
            {
              id: macProj,
              title: "Mac App",
              workspaceRoot: "/tmp/mac-r5",
              deletedAt: null,
              archivedAt: null,
            },
          ],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            {
              id: sparkProj,
              title: "Spark App",
              workspaceRoot: "/tmp/spark-r5",
              deletedAt: null,
              archivedAt: null,
            },
          ],
          onGetProject: (pid) =>
            Effect.sync(() => {
              onGetProjectHook?.(pid);
            }),
          onGetThreadProjection: () =>
            failLocalProjection
              ? Effect.fail(
                  new OrchestrationDispatchCommandError({
                    message: "Transient projection failure",
                  }),
                )
              : Effect.void,
          onSendToThread: ({ threadId }) =>
            Effect.gen(function* () {
              if (failMainTell && threadId === coordinator.personalBinding?.threadId) {
                return yield* new OrchestrationDispatchCommandError({
                  message: "Main temporarily failed",
                });
              }
              if (onSideTellHook) {
                yield* onSideTellHook(threadId);
              }
            }),
          peerSender: (_peer, body) => {
            if (legacy217MemberMode) {
              const parsed = decodeJson(body) as { readonly action?: string };
              if (parsed.action === "capabilities") {
                return Effect.succeed(
                  encodeJson({
                    ok: true,
                    directWorkers: true,
                    machineNotes: true,
                    probe: true,
                    roomWorkerPrompts: true,
                    directCancelFenced: true,
                  }),
                );
              }
              if (parsed.action === "directSend") {
                legacyDirectSendCount += 1;
              }
              // Simulate legacy 2.17.0 member `directStatus` returning raw persisted status
              // without calling `advanceDirectWorker` first!
              if (parsed.action === "directStatus") {
                return Effect.gen(function* () {
                  const raw = (yield* member.readRawLedger()) as {
                    readonly directWorkers?: ReadonlyArray<DirectWorkerRecord>;
                  };
                  const rec = (raw.directWorkers ?? []).find(
                    (row) => row.id === (parsed as { readonly id?: string }).id,
                  )!;
                  return encodeJson({
                    ok: true,
                    id: rec.id,
                    workerName: rec.workerName,
                    threadId: rec.threadId,
                    projectId: rec.projectId,
                    kind: rec.kind,
                    status: rec.status,
                    runGeneration: rec.runGeneration ?? 0,
                    activeRequestKey: rec.activeRequestKey,
                    ...(rec.result !== undefined ? { result: rec.result } : {}),
                  });
                });
              }
            }
            return member.engine.receive(body);
          },
        });
        const personal = coordinator.personalBinding!;
        const hubBlockerPath = NodePath.join(
          coordinator.serverConfig.stateDir,
          "pavra",
          "task-hub",
        );

        // 1a. Transient projection failure after native completion must NOT let guarded send overwrite turn 1!
        const side1 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}11111111-5555-4111-8111-111111111111`,
        );
        coordinator.registerSideChat(
          side1,
          ProjectId.make(`pavra-home-side-${personal.id}-11115555`),
          { title: "Projection Fail Chat" },
        );
        const t1 = decodeJson(
          (yield* coordinator.engine.run(side1, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "proj-fail-w",
            requestId: "r5-proj-1",
            text: "Projection fail turn 1",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + t1.taskId),
          taskKey("direct-start", t1.taskId),
          "completed",
          "Turn 1 survived projection failure",
        );
        failLocalProjection = true;
        const failedSend = yield* coordinator.engine
          .run(side1, {
            action: "send",
            taskId: t1.taskId,
            requestId: "r5-proj-2",
            text: "Should defer during projection failure",
          })
          .pipe(Effect.result);
        failLocalProjection = false;
        expect(Result.isFailure(failedSend)).toBe(true);
        // Recovery delivers turn 1 to BOTH side chat and Main!
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.filter(
            (m) => m.threadId === side1 && m.text.includes("Turn 1 survived projection failure"),
          ),
        ).toHaveLength(1);
        expect(
          coordinator.sentMessages.filter(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-") &&
              m.text.includes("Turn 1 survived projection failure"),
          ),
        ).toHaveLength(1);

        // 1b. Completing turn 1 DURING project authorization inside `sendDirectFollowUp` (after
        //     pre-advance) is caught at the final dispatch boundary -> turn 1 delivered before turn 2!
        const side2 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}22222222-5555-4222-8222-222222222222`,
        );
        coordinator.registerSideChat(
          side2,
          ProjectId.make(`pavra-home-side-${personal.id}-22225555`),
          { title: "Project Auth Race Chat" },
        );
        const t2 = decodeJson(
          (yield* coordinator.engine.run(side2, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "proj-auth-race-w",
            requestId: "r5-auth-1",
            text: "Project auth race turn 1",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        let completedDuringAuth = false;
        onGetProjectHook = (pid) => {
          if (pid === sparkProj && !completedDuringAuth) {
            completedDuringAuth = true;
            coordinator.setRunStatus(
              ThreadId.make("pavra-worker-" + t2.taskId),
              taskKey("direct-start", t2.taskId),
              "completed",
              "Turn 1 settled during project auth",
            );
          }
        };
        yield* coordinator.engine.run(side2, {
          action: "send",
          taskId: t2.taskId,
          requestId: "r5-auth-2",
          text: "Project auth race turn 2",
        });
        onGetProjectHook = null;
        expect(completedDuringAuth).toBe(true);
        expect(
          coordinator.sentMessages.filter(
            (m) => m.threadId === side2 && m.text.includes("Turn 1 settled during project auth"),
          ),
        ).toHaveLength(1);
        expect(
          coordinator.sentMessages.filter(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-") &&
              m.text.includes("Turn 1 settled during project auth"),
          ),
        ).toHaveLength(1);

        // 2. Main briefing ordering blocks turn 2 during ALL 3 outage scenarios:
        //    (a) Main sendToThread fails, (b) hub unavailable after side delivery,
        //    (c) earlier tick delivered side report while Main remained pending!
        const side3 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}33333333-5555-4333-8333-333333333333`,
        );
        coordinator.registerSideChat(
          side3,
          ProjectId.make(`pavra-home-side-${personal.id}-33335555`),
          { title: "Main Outage Order Chat" },
        );
        const t3 = decodeJson(
          (yield* coordinator.engine.run(side3, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "main-outage-w",
            requestId: "r5-order-1",
            text: "Order turn 1",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + t3.taskId),
          taskKey("direct-start", t3.taskId),
          "completed",
          "Order turn 1 must reach Main first",
        );
        // (a) Main fails during send -> turn 2 blocked!
        failMainTell = true;
        const blockedByMainOutage = yield* coordinator.engine
          .run(side3, {
            action: "send",
            taskId: t3.taskId,
            requestId: "r5-order-2",
            text: "Order turn 2",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(blockedByMainOutage)).toBe(true);
        // (c) Side report is now already delivered (`returned: true`), while Main is still pending!
        // Retrying send while Main is still down MUST STILL fail without starting turn 2!
        const stillBlockedWhilePending = yield* coordinator.engine
          .run(side3, {
            action: "send",
            taskId: t3.taskId,
            requestId: "r5-order-2",
            text: "Order turn 2",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(stillBlockedWhilePending)).toBe(true);
        expect(coordinator.sentMessages.some((m) => m.text.includes("Order turn 2"))).toBe(false);

        // Restore Main -> send flushes Main briefing FIRST, then starts turn 2!
        failMainTell = false;
        yield* coordinator.engine.run(side3, {
          action: "send",
          taskId: t3.taskId,
          requestId: "r5-order-2",
          text: "Order turn 2",
        });
        const mainIdx = coordinator.sentMessages.findIndex(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-") &&
            m.text.includes("Order turn 1 must reach Main first"),
        );
        const turn2WorkerIdx = coordinator.sentMessages.findIndex((m) =>
          m.text.includes("Order turn 2"),
        );
        expect(mainIdx).toBeGreaterThanOrEqual(0);
        expect(turn2WorkerIdx).toBeGreaterThan(mainIdx);

        // (b) Hub becomes unavailable immediately AFTER side delivery -> turn 2 blocked!
        const side4 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}44444444-5555-4444-8444-444444444444`,
        );
        coordinator.registerSideChat(
          side4,
          ProjectId.make(`pavra-home-side-${personal.id}-44445555`),
          { title: "Post-Side Hub Fail Chat" },
        );
        const t4 = decodeJson(
          (yield* coordinator.engine.run(side4, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "post-side-hub-w",
            requestId: "r5-hub-1",
            text: "Post-side hub turn 1",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + t4.taskId),
          taskKey("direct-start", t4.taskId),
          "completed",
          "Post-side hub turn 1 report",
        );
        onSideTellHook = (tid) =>
          tid === side4
            ? Effect.promise(async () => {
                await NodeFSP.rm(hubBlockerPath, { recursive: true, force: true });
                await NodeFSP.writeFile(hubBlockerPath, "hub-blocker", { mode: 0o600 });
              })
            : Effect.void;
        const blockedByPostSideHubOutage = yield* coordinator.engine
          .run(side4, {
            action: "send",
            taskId: t4.taskId,
            requestId: "r5-hub-2",
            text: "Post-side hub turn 2",
          })
          .pipe(Effect.result);
        onSideTellHook = null;
        expect(Result.isFailure(blockedByPostSideHubOutage)).toBe(true);
        expect(coordinator.sentMessages.some((m) => m.text.includes("Post-side hub turn 2"))).toBe(
          false,
        );
        yield* Effect.promise(() => NodeFSP.rm(hubBlockerPath, { force: true }));

        // 3. Legacy 2.17.0 member without `directSendGuarded`: refuses blind send while working so
        //    an unticked native completion is NEVER overwritten; succeeds cleanly once settled!
        legacy217MemberMode = true;
        legacyDirectSendCount = 0;
        const side5 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}55555555-5555-4555-8555-555555555555`,
        );
        coordinator.registerSideChat(
          side5,
          ProjectId.make(`pavra-home-side-${personal.id}-55555555`),
          { title: "Legacy 2.17 Member Chat" },
        );
        const t5 = decodeJson(
          (yield* coordinator.engine.run(side5, {
            action: "dispatch",
            machineId: mac.id,
            projectId: macProj,
            workerName: "legacy-217-w",
            requestId: "r5-leg-1",
            text: "Legacy 2.17 turn 1",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        const t5Worker = ThreadId.make("pavra-worker-" + t5.taskId);
        // Complete natively on legacy member BEFORE member.engine.tick!
        member.setRunStatus(
          t5Worker,
          taskKey("direct-start", t5.taskId),
          "completed",
          "Legacy 2.17 turn 1 preserved",
        );
        const legacyBlocked = yield* coordinator.engine
          .run(side5, {
            action: "send",
            taskId: t5.taskId,
            requestId: "r5-leg-2",
            text: "Legacy 2.17 turn 2",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(legacyBlocked)).toBe(true);
        expect(legacyDirectSendCount).toBe(0);

        // Once legacy member ticks and settles turn 1, coordinator delivers turn 1 (1 side + 1 Main)
        // AND subsequent follow-up send succeeds!
        yield* member.engine.tick;
        yield* TestClock.adjust(Duration.seconds(10));
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.filter(
            (m) => m.threadId === side5 && m.text.includes("Legacy 2.17 turn 1 preserved"),
          ),
        ).toHaveLength(1);
        expect(
          coordinator.sentMessages.filter(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-") &&
              m.text.includes("Legacy 2.17 turn 1 preserved"),
          ),
        ).toHaveLength(1);
        yield* coordinator.engine.run(side5, {
          action: "send",
          taskId: t5.taskId,
          requestId: "r5-leg-2",
          text: "Legacy 2.17 turn 2",
        });
        expect(legacyDirectSendCount).toBe(1);
      }),
    ),
);

it.effect(
  "Astra Round 6 regressions: completion during hasReceipt (local & remote), paused older hub sync preserves newer completion, temporarily moved task-hub directory blocks premature turn 2, and current-member retries after transient/lost guarded send succeed",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkProj = ProjectId.make("proj-spark-r6");
        const macProj = ProjectId.make("proj-mac-r6");
        const macSecret = "b6".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [sparkProj],
          coordinatorGrantsV2: true,
          members: [{ name: "Mac Studio R6", secretHex: macSecret }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac Studio R6",
          secretHex: macSecret,
          projects: [macProj],
          coordinatorDigest: coordinatorNetwork.id,
        });

        let localHasReceiptHook: ((commandId: CommandId) => void) | null = null;
        let memberHasReceiptHook: ((commandId: CommandId) => void) | null = null;
        let failMemberProjection = false;
        let failMainTell = false;
        let mainThreadId: ThreadId | null = null;
        let onResolveMainHook: (() => Effect.Effect<void>) | null = null;
        let dropNextRemoteDirectSend = false;

        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [
            {
              id: macProj,
              title: "Mac App R6",
              workspaceRoot: "/tmp/mac-r6",
              deletedAt: null,
              archivedAt: null,
            },
          ],
          onHasReceipt: (cmdId) =>
            Effect.sync(() => {
              memberHasReceiptHook?.(cmdId);
            }),
          onGetThreadProjection: () =>
            failMemberProjection
              ? Effect.fail(
                  new OrchestrationDispatchCommandError({
                    message: "Member transient projection failure",
                  }),
                )
              : Effect.void,
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            {
              id: sparkProj,
              title: "Spark App R6",
              workspaceRoot: "/tmp/spark-r6",
              deletedAt: null,
              archivedAt: null,
            },
          ],
          onHasReceipt: (cmdId) =>
            Effect.sync(() => {
              localHasReceiptHook?.(cmdId);
            }),
          onResolvePersonalConversation: (tid) =>
            tid === mainThreadId && onResolveMainHook ? onResolveMainHook() : Effect.void,
          onSendToThread: ({ threadId }) =>
            failMainTell && threadId === mainThreadId
              ? Effect.fail(
                  new OrchestrationDispatchCommandError({
                    message: "Main temporarily offline",
                  }),
                )
              : Effect.void,
          peerSender: (_peer, body) => {
            const parsed = decodeJson(body) as { readonly action?: string };
            if (dropNextRemoteDirectSend && parsed.action === "directSend") {
              dropNextRemoteDirectSend = false;
              return Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Simulated transport drop during directSend.",
                }),
              );
            }
            return member.engine.receive(body);
          },
        });
        const personal = coordinator.personalBinding!;
        mainThreadId = personal.threadId;
        const hubDir = NodePath.join(coordinator.serverConfig.stateDir, "pavra", "task-hub");
        const movedHubDir = NodePath.join(
          coordinator.serverConfig.stateDir,
          "pavra",
          "task-hub.moved",
        );

        // 1a. Unarchived LOCAL worker: completing turn 1 DURING `hasReceipt` preserves turn 1!
        const side1 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}11111111-6666-4111-8111-111111111111`,
        );
        coordinator.registerSideChat(
          side1,
          ProjectId.make(`pavra-home-side-${personal.id}-11116666`),
          { title: "Local hasReceipt Race" },
        );
        const t1 = decodeJson(
          (yield* coordinator.engine.run(side1, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "local-receipt-w",
            requestId: "r6-loc-1",
            text: "Local receipt turn 1",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        let localCompletedDuringReceipt = false;
        localHasReceiptHook = () => {
          if (!localCompletedDuringReceipt) {
            localCompletedDuringReceipt = true;
            coordinator.setRunStatus(
              ThreadId.make("pavra-worker-" + t1.taskId),
              taskKey("direct-start", t1.taskId),
              "completed",
              "Local turn 1 settled during hasReceipt",
            );
          }
        };
        yield* coordinator.engine.run(side1, {
          action: "send",
          taskId: t1.taskId,
          requestId: "r6-loc-2",
          text: "Local receipt turn 2",
        });
        localHasReceiptHook = null;
        expect(localCompletedDuringReceipt).toBe(true);
        expect(
          coordinator.sentMessages.filter(
            (m) =>
              m.threadId === side1 && m.text.includes("Local turn 1 settled during hasReceipt"),
          ),
        ).toHaveLength(1);
        expect(
          coordinator.sentMessages.filter(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-") &&
              m.text.includes("Local turn 1 settled during hasReceipt"),
          ),
        ).toHaveLength(1);

        // 1b. Unarchived REMOTE worker: completing turn 1 DURING member's `hasReceipt` preserves turn 1!
        const side2 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}22222222-6666-4222-8222-222222222222`,
        );
        coordinator.registerSideChat(
          side2,
          ProjectId.make(`pavra-home-side-${personal.id}-22226666`),
          { title: "Remote hasReceipt Race" },
        );
        const t2 = decodeJson(
          (yield* coordinator.engine.run(side2, {
            action: "dispatch",
            machineId: mac.id,
            projectId: macProj,
            workerName: "remote-receipt-w",
            requestId: "r6-rem-1",
            text: "Remote receipt turn 1",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        let remoteCompletedDuringReceipt = false;
        memberHasReceiptHook = () => {
          if (!remoteCompletedDuringReceipt) {
            remoteCompletedDuringReceipt = true;
            member.setRunStatus(
              ThreadId.make("pavra-worker-" + t2.taskId),
              taskKey("direct-start", t2.taskId),
              "completed",
              "Remote turn 1 settled during hasReceipt",
            );
          }
        };
        yield* coordinator.engine.run(side2, {
          action: "send",
          taskId: t2.taskId,
          requestId: "r6-rem-2",
          text: "Remote receipt turn 2",
        });
        memberHasReceiptHook = null;
        expect(remoteCompletedDuringReceipt).toBe(true);
        expect(
          coordinator.sentMessages.filter(
            (m) =>
              m.threadId === side2 && m.text.includes("Remote turn 1 settled during hasReceipt"),
          ),
        ).toHaveLength(1);
        expect(
          coordinator.sentMessages.filter(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-") &&
              m.text.includes("Remote turn 1 settled during hasReceipt"),
          ),
        ).toHaveLength(1);

        // 2. Paused older `syncMainChatHubBriefings` tick MUST NOT drop a newly completed task's
        //    pending hub notice when resuming!
        const pauseStarted = yield* Deferred.make<void>();
        const releaseOlderTick = yield* Deferred.make<void>();
        let pausedOnce = false;
        onResolveMainHook = () => {
          if (!pausedOnce) {
            pausedOnce = true;
            return Deferred.succeed(pauseStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseOlderTick)),
            );
          }
          return Effect.void;
        };
        const olderTickFiber = yield* Effect.forkScoped(coordinator.engine.tick);
        yield* Deferred.await(pauseStarted);
        onResolveMainHook = null;

        // Dispatch & complete a brand-new task while the older tick is paused, with Main offline.
        const side3 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}33333333-6666-4333-8333-333333333333`,
        );
        coordinator.registerSideChat(
          side3,
          ProjectId.make(`pavra-home-side-${personal.id}-33336666`),
          { title: "Concurrent Sync Newer Task" },
        );
        const t3 = decodeJson(
          (yield* coordinator.engine.run(side3, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "newer-sync-w",
            requestId: "r6-sync-1",
            text: "Newer task turn 1",
          })).message,
        ) as { readonly taskId: string };
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + t3.taskId),
          taskKey("direct-start", t3.taskId),
          "completed",
          "Newer task turn 1 must survive older tick",
        );
        failMainTell = true;
        yield* coordinator.engine.tick;
        // Resume the older tick whose earlier snapshot lacked `t3`.
        yield* Deferred.succeed(releaseOlderTick, undefined);
        yield* Fiber.join(olderTickFiber);

        // Turn 2 MUST STILL be blocked while Main is offline (pending notice was NOT dropped)!
        const blockedAfterOlderTick = yield* coordinator.engine
          .run(side3, {
            action: "send",
            taskId: t3.taskId,
            requestId: "r6-sync-2",
            text: "Newer task turn 2",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(blockedAfterOlderTick)).toBe(true);
        expect(coordinator.sentMessages.some((m) => m.text.includes("Newer task turn 2"))).toBe(
          false,
        );

        // Restore Main -> recovery delivers turn 1 to Main BEFORE turn 2!
        failMainTell = false;
        yield* coordinator.engine.run(side3, {
          action: "send",
          taskId: t3.taskId,
          requestId: "r6-sync-2",
          text: "Newer task turn 2",
        });
        const t3MainIdx = coordinator.sentMessages.findIndex(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-") &&
            m.text.includes("Newer task turn 1 must survive older tick"),
        );
        const t3Turn2Idx = coordinator.sentMessages.findIndex((m) =>
          m.text.includes("Newer task turn 2"),
        );
        expect(t3MainIdx).toBeGreaterThanOrEqual(0);
        expect(t3Turn2Idx).toBeGreaterThan(t3MainIdx);

        // 3. Temporarily moving the `task-hub` directory immediately after side delivery MUST
        //    block turn 2 until hub storage is restored (`SIDE -> MAIN -> TURN 2`)!
        const side4 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}44444444-6666-4444-8444-444444444444`,
        );
        coordinator.registerSideChat(
          side4,
          ProjectId.make(`pavra-home-side-${personal.id}-44446666`),
          { title: "Moved Hub Dir Chat" },
        );
        const t4 = decodeJson(
          (yield* coordinator.engine.run(side4, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "moved-hub-w",
            requestId: "r6-move-1",
            text: "Moved hub turn 1",
          })).message,
        ) as { readonly taskId: string };
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + t4.taskId),
          taskKey("direct-start", t4.taskId),
          "completed",
          "Moved hub turn 1 must brief Main first",
        );
        failMainTell = true;
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.filter(
            (m) =>
              m.threadId === side4 && m.text.includes("Moved hub turn 1 must brief Main first"),
          ),
        ).toHaveLength(1);
        // Move `task-hub` directory away while Main comes back online -> turn 2 MUST fail!
        failMainTell = false;
        yield* Effect.promise(() => NodeFSP.rename(hubDir, movedHubDir));
        const blockedWhileHubMoved = yield* coordinator.engine
          .run(side4, {
            action: "send",
            taskId: t4.taskId,
            requestId: "r6-move-2",
            text: "Moved hub turn 2",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(blockedWhileHubMoved)).toBe(true);
        expect(coordinator.sentMessages.some((m) => m.text.includes("Moved hub turn 2"))).toBe(
          false,
        );
        // Restore `task-hub` directory -> retry flushes Main briefing FIRST, then launches turn 2!
        yield* Effect.promise(() => NodeFSP.rename(movedHubDir, hubDir));
        yield* coordinator.engine.run(side4, {
          action: "send",
          taskId: t4.taskId,
          requestId: "r6-move-2",
          text: "Moved hub turn 2",
        });
        const t4MainIdx = coordinator.sentMessages.findIndex(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-") &&
            m.text.includes("Moved hub turn 1 must brief Main first"),
        );
        const t4Turn2Idx = coordinator.sentMessages.findIndex((m) =>
          m.text.includes("Moved hub turn 2"),
        );
        expect(t4MainIdx).toBeGreaterThanOrEqual(0);
        expect(t4Turn2Idx).toBeGreaterThan(t4MainIdx);

        // 4a. Current-member same-ID retry after a transient guarded-send inspection failure MUST
        //     succeed (NOT falsely reject as an older member)!
        const side5 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}55555555-6666-4555-8555-555555555555`,
        );
        coordinator.registerSideChat(
          side5,
          ProjectId.make(`pavra-home-side-${personal.id}-55556666`),
          { title: "Transient Guard Retry Chat" },
        );
        const t5 = decodeJson(
          (yield* coordinator.engine.run(side5, {
            action: "dispatch",
            machineId: mac.id,
            projectId: macProj,
            workerName: "retry-inspect-w",
            requestId: "r6-insp-1",
            text: "Inspect retry turn 1",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        let trippedInspectFail = false;
        memberHasReceiptHook = () => {
          if (!trippedInspectFail) {
            trippedInspectFail = true;
            member.setRunStatus(
              ThreadId.make("pavra-worker-" + t5.taskId),
              taskKey("direct-start", t5.taskId),
              "completed",
              "Turn 1 survived transient member inspection",
            );
            failMemberProjection = true;
          }
        };
        const failedTransientGuard = yield* coordinator.engine
          .run(side5, {
            action: "send",
            taskId: t5.taskId,
            requestId: "r6-insp-2",
            text: "Inspect retry turn 2",
          })
          .pipe(Effect.result);
        memberHasReceiptHook = null;
        failMemberProjection = false;
        expect(Result.isFailure(failedTransientGuard)).toBe(true);
        // Same-ID retry MUST succeed cleanly without reporting an older member!
        yield* coordinator.engine.run(side5, {
          action: "send",
          taskId: t5.taskId,
          requestId: "r6-insp-2",
          text: "Inspect retry turn 2",
        });
        expect(
          coordinator.sentMessages.filter(
            (m) =>
              m.threadId === side5 &&
              m.text.includes("Turn 1 survived transient member inspection"),
          ),
        ).toHaveLength(1);
        expect(
          coordinator.sentMessages.filter(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-") &&
              m.text.includes("Turn 1 survived transient member inspection"),
          ),
        ).toHaveLength(1);

        // 4b. Current-member same-ID retry after a lost transmission while turn 1 stays active
        //     MUST succeed immediately AND expiring `pendingSendKey` after 180s unlocks new IDs!
        const side6 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}66666666-6666-4666-8666-666666666666`,
        );
        coordinator.registerSideChat(
          side6,
          ProjectId.make(`pavra-home-side-${personal.id}-66666666`),
          { title: "Lost Send Retry Chat" },
        );
        const t6 = decodeJson(
          (yield* coordinator.engine.run(side6, {
            action: "dispatch",
            machineId: mac.id,
            projectId: macProj,
            workerName: "lost-send-w",
            requestId: "r6-lost-1",
            text: "Lost send turn 1",
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        dropNextRemoteDirectSend = true;
        const lostFirstTry = yield* coordinator.engine
          .run(side6, {
            action: "send",
            taskId: t6.taskId,
            requestId: "r6-lost-2",
            text: "Lost send turn 2",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(lostFirstTry)).toBe(true);
        // Immediate same-ID retry succeeds without reporting an older member!
        yield* coordinator.engine.run(side6, {
          action: "send",
          taskId: t6.taskId,
          requestId: "r6-lost-2",
          text: "Lost send turn 2",
        });

        // 4c. Drop a second send while active, advance 180s + tick -> clears uncommitted
        //     `pendingSendKey` so even a distinct follow-up `requestId` succeeds while active!
        dropNextRemoteDirectSend = true;
        const lostThirdTry = yield* coordinator.engine
          .run(side6, {
            action: "send",
            taskId: t6.taskId,
            requestId: "r6-lost-3",
            text: "Lost send turn 3",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(lostThirdTry)).toBe(true);
        yield* TestClock.adjust(Duration.seconds(185));
        yield* coordinator.engine.tick;
        yield* coordinator.engine.run(side6, {
          action: "send",
          taskId: t6.taskId,
          requestId: "r6-lost-4",
          text: "Fresh request after 180s expiry",
        });

        // 5. Astra Round 7 regression (P2-1): Restoring an older valid hub snapshot containing 512
        //    unrelated delivered receipts MUST NOT bypass an unconfirmed `pendingHubEventKey`!
        const side7 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}77777777-7777-4777-8777-777777777777`,
        );
        coordinator.registerSideChat(
          side7,
          ProjectId.make(`pavra-home-side-${personal.id}-77777777`),
          { title: "512 Delivered Snapshot Chat" },
        );
        const t7 = decodeJson(
          (yield* coordinator.engine.run(side7, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "snap-512-w",
            requestId: "r7-512-1",
            text: "Snapshot 512 turn 1",
          })).message,
        ) as { readonly taskId: string };
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + t7.taskId),
          taskKey("direct-start", t7.taskId),
          "completed",
          "Snapshot 512 turn 1 must brief Main first",
        );
        failMainTell = true;
        yield* coordinator.engine.tick;
        // Overwrite hub file with an older valid snapshot containing 512 unrelated delivered items.
        const hubFile = NodePath.join(hubDir, `${personal.id}.json`);
        const fullDelivered = Array.from({ length: 512 }, (_, idx) => {
          const unrelatedId = taskKey("unrelated", personal.id, `entry-${idx}`);
          return {
            eventKey: `${unrelatedId}:seq-0:completed`,
            taskId: unrelatedId,
            originChatId: side7,
            event: "completed",
            deliveredAt: "2026-12-20T00:00:00.000Z",
          };
        });
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            hubFile,
            JSON.stringify({
              version: 1,
              bindingId: personal.id,
              pending: [],
              delivered: fullDelivered,
            }),
            { mode: 0o600 },
          ),
        );
        const restartedFor512 = yield* coordinator.recreateEngine();
        // While Main is still offline, turn 2 MUST fail (no premature `SIDE -> TURN 2`)!
        const blocked512Offline = yield* restartedFor512
          .run(side7, {
            action: "send",
            taskId: t7.taskId,
            requestId: "r7-512-2",
            text: "Snapshot 512 turn 2",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(blocked512Offline)).toBe(true);
        expect(coordinator.sentMessages.some((m) => m.text.includes("Snapshot 512 turn 2"))).toBe(
          false,
        );
        // Once Main recovers, turn 2 idempotently delivers turn 1 to Main FIRST, then launches turn 2!
        failMainTell = false;
        yield* restartedFor512.run(side7, {
          action: "send",
          taskId: t7.taskId,
          requestId: "r7-512-2",
          text: "Snapshot 512 turn 2",
        });
        const t7MainIdx = coordinator.sentMessages.findIndex(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-") &&
            m.text.includes("Snapshot 512 turn 1 must brief Main first"),
        );
        const t7Turn2Idx = coordinator.sentMessages.findIndex((m) =>
          m.text.includes("Snapshot 512 turn 2"),
        );
        expect(t7MainIdx).toBeGreaterThanOrEqual(0);
        expect(t7Turn2Idx).toBeGreaterThan(t7MainIdx);

        // 6. Astra Round 7 regression (P2-2): Failed ledger write during a silent-drop cleanup tick
        //    MUST NOT strand the worker after restoring writes, restarting, and selecting immediate!
        const side8 = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}88888888-8888-4888-8888-888888888888`,
        );
        coordinator.registerSideChat(
          side8,
          ProjectId.make(`pavra-home-side-${personal.id}-88888888`),
          { title: "Silent Drop Ledger Fail Chat" },
        );
        const t8 = decodeJson(
          (yield* restartedFor512.run(side8, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "silent-drop-w",
            requestId: "r7-sil-1",
            text: "Silent drop turn 1",
          })).message,
        ) as { readonly taskId: string };
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + t8.taskId),
          taskKey("direct-start", t8.taskId),
          "completed",
          "Silent drop turn 1 recovered",
        );
        failMainTell = true;
        yield* restartedFor512.tick;
        const handoffStore = taskHandoffStore(coordinator.serverConfig.stateDir);
        yield* Effect.promise(() =>
          handoffStore.setTaskMode(personal.id, t8.taskId, "silent", "2026-12-26T00:00:00.000Z"),
        );
        // Prevent ledger writes during the silent-drop cleanup tick (read-only secrets dir).
        const secretsDir = coordinator.secretsDir;
        yield* Effect.promise(() => NodeFSP.chmod(secretsDir, 0o500));
        try {
          yield* restartedFor512.tick;
        } finally {
          yield* Effect.promise(() => NodeFSP.chmod(secretsDir, 0o700));
        }
        // Restart, switch back to immediate, bring Main online -> turn 2 MUST succeed (not stranded)!
        const restartedAfterDrop = yield* coordinator.recreateEngine();
        yield* Effect.promise(() =>
          handoffStore.setTaskMode(personal.id, t8.taskId, "immediate", "2026-12-26T00:01:00.000Z"),
        );
        failMainTell = false;
        yield* restartedAfterDrop.run(side8, {
          action: "send",
          taskId: t8.taskId,
          requestId: "r7-sil-2",
          text: "Silent drop turn 2",
        });
        const t8MainIdx = coordinator.sentMessages.findIndex(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-") &&
            m.text.includes("Silent drop turn 1 recovered"),
        );
        const t8Turn2Idx = coordinator.sentMessages.findIndex((m) =>
          m.text.includes("Silent drop turn 2"),
        );
        expect(t8MainIdx).toBeGreaterThanOrEqual(0);
        expect(t8Turn2Idx).toBeGreaterThan(t8MainIdx);
      }),
    ),
);

it("sanitizes pending worker requests with secret redaction, userOnly filtering, wire byte cap, and managedPolicy autonomy clamping", () => {
  const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
  const baseReq = {
    id: RuntimeRequestId.make("req-secret-1"),
    threadId: ThreadId.make("pavra-worker-1"),
    runId: RunId.make("run-1"),
    attemptId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeRequestId: null,
    kind: "command" as const,
    status: "pending" as const,
    responseCapability: { type: "resumable" as const },
    payload: {},
    response: null,
    createdAt: now,
    resolvedAt: null,
  } as unknown as OrchestrationV2RuntimeRequest;
  const cmdTurnItem = {
    id: "item-cmd-1",
    type: "approval_request" as const,
    requestId: RuntimeRequestId.make("req-secret-1"),
    requestKind: "command" as const,
    appName: "Deploy sk-ant-api03-SECRETTOKEN1234567890abcdef",
    reason: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature",
    prompt:
      "curl -H 'Authorization: Bearer ghp_1234567890abcdef1234567890abcdef1234' https://api.example",
  } as unknown as OrchestrationV2TurnItem;

  const sanitized = sanitizeWorkerPendingRequest(baseReq, cmdTurnItem);
  expect(sanitized).toBeDefined();
  expect(sanitized?.attention).toBe("approval");
  expect(sanitized?.kind).toBe("command");
  expect(sanitized?.title).not.toContain("sk-ant-api03-");
  expect(sanitized?.summary).not.toContain("eyJhbGciOiJIUzI1NiJ9");
  expect(sanitized?.command).toBeDefined();
  expect(sanitized?.command).not.toContain("ghp_1234567890abcdef");
  expect(Buffer.byteLength(JSON.stringify(sanitized), "utf8")).toBeLessThanOrEqual(8_192);

  // userOnly secret/link requests and non-pending requests are NEVER relayed.
  expect(
    sanitizeWorkerPendingRequest({
      ...baseReq,
      kind: "secret_request",
      payload: { userOnly: true },
    } as unknown as OrchestrationV2RuntimeRequest),
  ).toBeUndefined();
  expect(
    sanitizeWorkerPendingRequest({
      ...baseReq,
      kind: "link_request",
      payload: {},
    } as unknown as OrchestrationV2RuntimeRequest),
  ).toBeUndefined();
  expect(
    sanitizeWorkerPendingRequest({
      ...baseReq,
      status: "resolved",
    } as unknown as OrchestrationV2RuntimeRequest),
  ).toBeUndefined();

  // Huge user-input payload (>8 questions or multibyte overflow) stays strictly within the 8 KiB
  // UTF-8 wire cap and sets inlineSubmitSupported: false instead of dropping required question IDs.
  const hugeInput = sanitizeWorkerPendingRequest(
    {
      ...baseReq,
      id: RuntimeRequestId.make("req-huge-1"),
      kind: "user_input",
      payload: {},
    } as unknown as OrchestrationV2RuntimeRequest,
    {
      id: "item-huge-1",
      type: "user_input_request" as const,
      requestId: RuntimeRequestId.make("req-huge-1"),
      questions: Array.from({ length: 12 }, (_, i) => ({
        id: `q-${i}`,
        header: `Header ${i}`,
        question: `Question ${i} ${"x".repeat(800)}`,
        options: Array.from({ length: 12 }, (_, j) => ({
          label: `Option ${j} ${"y".repeat(200)}`,
          description: `Desc ${"z".repeat(400)}`,
        })),
      })),
    } as unknown as OrchestrationV2TurnItem,
  );
  expect(hugeInput).toBeDefined();
  expect(hugeInput?.attention).toBe("input");
  expect(hugeInput?.inlineSubmitSupported).toBe(false);
  expect(hugeInput?.questions).toBeUndefined();
  expect(Buffer.byteLength(JSON.stringify(hugeInput), "utf8")).toBeLessThanOrEqual(8_192);

  // Worst-case 4-byte emoji + 3-byte CJK payload is strictly capped <= 8,192 UTF-8 bytes.
  const worstCaseUtf8 = sanitizeWorkerPendingRequest(
    {
      ...baseReq,
      id: RuntimeRequestId.make("req-utf8-1"),
      kind: "command",
      payload: {},
    } as unknown as OrchestrationV2RuntimeRequest,
    {
      id: "item-utf8-1",
      type: "approval_request" as const,
      requestId: RuntimeRequestId.make("req-utf8-1"),
      requestKind: "command" as const,
      appName: "🚀".repeat(80),
      reason: "中文测试🎉".repeat(600),
      prompt: "🔥命令".repeat(600),
      pushHooks: {
        files: Array.from({ length: 16 }, (_, i) => `/路径/文件_${i}_${"中".repeat(120)}.ts`),
        commands: [],
      },
    } as unknown as OrchestrationV2TurnItem,
  );
  expect(worstCaseUtf8).toBeDefined();
  expect(Buffer.byteLength(JSON.stringify(worstCaseUtf8), "utf8")).toBeLessThanOrEqual(8_192);

  // Empty user_input questions mark inlineSubmitSupported: false (never fabricating `{ response }`).
  const emptyInput = sanitizeWorkerPendingRequest(
    {
      ...baseReq,
      id: RuntimeRequestId.make("req-empty-1"),
      kind: "user_input",
      payload: {},
    } as unknown as OrchestrationV2RuntimeRequest,
    {
      id: "item-empty-1",
      type: "user_input_request" as const,
      requestId: RuntimeRequestId.make("req-empty-1"),
      questions: [],
    } as unknown as OrchestrationV2TurnItem,
  );
  expect(emptyInput?.inlineSubmitSupported).toBe(false);
  expect(emptyInput?.questions).toBeUndefined();

  // Shell-command credential redaction covers generic scheme URLs, auth/cookie headers, env vars, and CLI flags.
  const probeCommands = [
    "psql postgres://admin:PgSecret99@db.internal:5432/prod -c 'select 1'",
    "mysql mysql://root:MyDbPass42@127.0.0.1:3306/app",
    "redis-cli -u redis://:RedisPass77@cache.local:6379/0",
    "mongosh mongodb+srv://svc:MongoPass88@cluster.example.net/db",
    "amqp-consume --url amqp://rabbit:AmqpPass55@mq.internal:5672",
    "sftp sftp://deploy:SftpPass33@files.internal/upload",
    'curl -H "Authorization: Token tok_secret_987654" https://api.example.com/v1',
    'curl -H "Proxy-Authorization: Basic dXNlcjpwYXNz" https://api.example.com/v1',
    "curl -H 'Cookie: session=sess_secret_1; csrf=csrf_secret_2; sid=sid_secret_3' https://example.com",
    "Set-Cookie: auth_sid=set_cookie_secret_9; Path=/; HttpOnly",
    'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY STRIPE_API_KEY=live_stripe_999 MY_APP_TOKEN="quoted_tok_123" DB_PASSWD=hunter2_pass DB_PASS=short_db_pass_7 PGPASS=pg_env_secret_8 REDIS_PASS_PRIMARY="redis_pass_9" GCP_CREDENTIAL=cred_secret_1 SVC_AUTH=auth_secret_2 ./deploy.sh',
    "curl -u admin:CurlBasicPass https://example.com && curl --user=admin:CurlUserPass2 https://example.com",
    "mysql -u root -pMySqlAttachedPass && psql --password=PgFlagPass && cli --password SpacedPass --token FlagTok123 --api-key FlagKey456 --secret FlagSec789",
  ].join("\n");
  const redactedCmd = sanitizeWorkerPendingRequest(baseReq, {
    ...cmdTurnItem,
    reason: "Run probe commands",
    prompt: probeCommands,
  } as unknown as OrchestrationV2TurnItem);
  for (const leakedSecret of [
    "PgSecret99",
    "MyDbPass42",
    "RedisPass77",
    "MongoPass88",
    "AmqpPass55",
    "SftpPass33",
    "tok_secret_987654",
    "dXNlcjpwYXNz",
    "sess_secret_1",
    "csrf_secret_2",
    "sid_secret_3",
    "set_cookie_secret_9",
    "wJalrXUtnFEMI",
    "live_stripe_999",
    "quoted_tok_123",
    "hunter2_pass",
    "short_db_pass_7",
    "pg_env_secret_8",
    "redis_pass_9",
    "cred_secret_1",
    "auth_secret_2",
    "CurlBasicPass",
    "CurlUserPass2",
    "MySqlAttachedPass",
    "PgFlagPass",
    "SpacedPass",
    "FlagTok123",
    "FlagKey456",
    "FlagSec789",
  ]) {
    expect(redactedCmd?.command ?? "", leakedSecret).not.toContain(leakedSecret);
    expect(redactedCmd?.summary ?? "", leakedSecret).not.toContain(leakedSecret);
  }
  // Safe non-secret shell flags remain intact.
  const benignCmd = sanitizeWorkerPendingRequest(baseReq, {
    ...cmdTurnItem,
    reason: "Safe build command",
    prompt:
      "git push -u origin main && mkdir -p /tmp/build && docker run -p 8080:80 app && PWD=/tmp BYPASS=1 CACHE_BYPASS=true COMPASS=north PASSTHROUGH=1 GPU_PASSTHROUGH=on PGPASSFILE=/etc/pgpass ls",
  } as unknown as OrchestrationV2TurnItem);
  expect(benignCmd?.command).toContain("git push -u origin main");
  expect(benignCmd?.command).toContain("mkdir -p /tmp/build");
  expect(benignCmd?.command).toContain("docker run -p 8080:80 app");
  expect(benignCmd?.command).toContain("PWD=/tmp");
  expect(benignCmd?.command).toContain("BYPASS=1");
  expect(benignCmd?.command).toContain("CACHE_BYPASS=true");
  expect(benignCmd?.command).toContain("COMPASS=north");
  expect(benignCmd?.command).toContain("PASSTHROUGH=1");
  expect(benignCmd?.command).toContain("GPU_PASSTHROUGH=on");
  expect(benignCmd?.command).toContain("PGPASSFILE=/etc/pgpass");

  // Autonomy clamping enforces managedPolicy.limits.maxRuntimeMode, provider capabilities, and FAILS CLOSED (null) when no supported mode fits <= cap.
  expect(clampWorkerAutonomy("full-access", "auto-accept-edits")).toBe("auto-accept-edits");
  expect(clampWorkerAutonomy("auto", undefined, ["approval-required", "auto-accept-edits"])).toBe(
    "auto-accept-edits",
  );
  expect(clampWorkerAutonomy(undefined, undefined)).toBe("approval-required");
  expect(clampWorkerAutonomy("approval-required", undefined, ["auto", "full-access"])).toBeNull();
  expect(
    clampWorkerAutonomy("full-access", "approval-required", ["auto", "full-access"]),
  ).toBeNull();
  expect(clampWorkerAutonomy(undefined, "approval-required", ["auto", "full-access"])).toBeNull();
});

it.effect(
  "relays redacted pendingRequest, handles coordinator-local and remote peer directRespond approvals/input, enforces stale requestId and ownership boundaries, and clamps approve_for_task autonomy",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkSecret = "41".repeat(32);
        const macSecret = "42".repeat(32);
        const sparkProj = ProjectId.make("proj-spark-approval");
        const macProj = ProjectId.make("proj-mac-approval");
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          projects: [macProj],
          coordinatorDigest: "44".repeat(32),
        });
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          secretHex: sparkSecret,
          projects: [sparkProj],
          coordinatorGrantsV2: true,
          members: [{ name: "Mac", secretHex: macSecret }],
        });
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [{ id: macProj, title: "Mac Repo", deletedAt: null, archivedAt: null }],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [{ id: sparkProj, title: "Spark Repo", deletedAt: null, archivedAt: null }],
          managedPolicy: {
            organization: "Acme",
            limits: { maxRuntimeMode: "auto-accept-edits" },
          } as unknown as ManagedPolicySummary,
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        const personal = coordinator.personalBinding!;
        const sideA = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
        );
        const sideB = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
        );
        coordinator.registerSideChat(sideA, ProjectId.make(`pavra-home-side-${personal.id}-aaaa`), {
          title: "Side A",
        });
        coordinator.registerSideChat(sideB, ProjectId.make(`pavra-home-side-${personal.id}-bbbb`), {
          title: "Side B",
        });

        // 0. Non-routine LLM dispatch MUST NOT self-grant elevated autonomy (P2-2).
        const deniedSelfGrant = yield* coordinator.engine
          .run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "rogue-worker",
            requestId: "req-self-grant-denied",
            text: "Try to self-grant full access",
            autonomy: "full-access",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(deniedSelfGrant)).toBe(true);
        expect(coordinator.launchedWorkers).toHaveLength(0);

        // 1. Coordinator-local routine with requested full-access is clamped to managedPolicy ("auto-accept-edits")
        //    and persists the clamped value on DirectWorkerRecord & outbox, then relays redacted approval request.
        const localDispatched = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "spark-runner",
            requestId: "req-local-approval-1",
            text: "Run spark tests",
            autonomy: "full-access",
            routine: true,
          })).message,
        ) as { readonly taskId: string };
        expect(coordinator.launchedWorkers[0]?.runtimeMode).toBe("auto-accept-edits");
        const localInitialDetails = yield* coordinator.engine.details(
          personal.threadId,
          localDispatched.taskId,
        );
        expect(localInitialDetails.autonomy).toBe("auto-accept-edits");

        // Coordinator dispatch/notify idempotency preCheck rejects reusing requestId with different autonomy (P3-5).
        const mismatchedAutonomyRetry = yield* coordinator.engine
          .run(personal.threadId, {
            action: "notify",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "spark-runner",
            requestId: "req-local-approval-1",
            text: "Run spark tests",
            autonomy: "approval-required",
            routine: true,
          })
          .pipe(Effect.result);
        expect(Result.isFailure(mismatchedAutonomyRetry)).toBe(true);

        const localWorkerThreadId = ThreadId.make("pavra-worker-" + localDispatched.taskId);
        const localThread = coordinator.threads.get(localWorkerThreadId)!;
        const reqId1 = RuntimeRequestId.make("req-cmd-1");
        const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
        localThread.pendingRuntimeRequest = {
          id: reqId1,
          kind: "command",
          createdAt: now,
          userOnly: false,
        };
        localThread.runtimeRequests = [
          {
            id: reqId1,
            threadId: localWorkerThreadId,
            runId: localThread.runs[0]!.id,
            attemptId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeRequestId: null,
            kind: "command",
            status: "pending",
            responseCapability: { type: "resumable" as const },
            payload: {},
            response: null,
            createdAt: now,
            resolvedAt: null,
          } as unknown as OrchestrationV2RuntimeRequest,
        ];
        localThread.turnItems = [
          {
            id: "item-local-cmd-1",
            type: "approval_request" as const,
            requestId: reqId1,
            requestKind: "command" as const,
            reason: "Uses token sk-ant-api03-SUPERSECRET1234567890abcdef",
            prompt: "npm test --token=ghp_1234567890abcdef1234567890abcdef1234",
          } as unknown as OrchestrationV2TurnItem,
        ];
        yield* coordinator.engine.tick;

        const localDetails = yield* coordinator.engine.details(
          personal.threadId,
          localDispatched.taskId,
        );
        expect(localDetails.status).toBe("waiting");
        expect(localDetails.pendingRequest?.requestId).toBe(reqId1);
        expect(localDetails.pendingRequest?.summary).not.toContain("sk-ant-api03-");
        expect(localDetails.pendingRequest?.command).not.toContain("ghp_1234567890abcdef");

        // Stale / mismatched requestId MUST fail cleanly without dispatching.
        const staleRes = yield* coordinator.engine
          .respondTaskRequest({
            threadId: personal.threadId,
            taskId: localDispatched.taskId,
            requestId: "wrong-request-id",
            decision: "approve",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(staleRes)).toBe(true);
        expect(
          coordinator.dispatchedCommands.some((cmd) => cmd.type === "runtime-request.respond"),
        ).toBe(false);

        // approve_for_task dispatches acceptForSession and clamps runtimeMode upgrade to managedPolicy.
        yield* coordinator.engine.respondTaskRequest({
          threadId: personal.threadId,
          taskId: localDispatched.taskId,
          requestId: reqId1,
          decision: "approve_for_task",
        });
        const localAfterApprove = yield* coordinator.engine.details(
          personal.threadId,
          localDispatched.taskId,
        );
        expect(localAfterApprove.status).toBe("working");
        expect(localAfterApprove.pendingRequest).toBeUndefined();
        expect(
          coordinator.dispatchedCommands.some(
            (cmd) =>
              cmd.type === "runtime-request.respond" &&
              cmd.requestId === reqId1 &&
              cmd.decision === "acceptForSession",
          ),
        ).toBe(true);
        expect(localThread.runtimeMode).toBe("auto-accept-edits");

        // 2. Remote Mac member worker launched by Side A (defaults to approval-required; elevated autonomy
        //    cannot be self-granted by dispatch) with user-input pendingRequest:
        //    relayed over peer directStatus to Side A and Main Chat hub, blocked for Side B,
        //    and answered from Main Chat hub via encrypted peer directRespond!
        const remoteDispatched = decodeJson(
          (yield* coordinator.engine.run(sideA, {
            action: "dispatch",
            machineId: memberNetwork.id,
            projectId: macProj,
            workerName: "mac-builder",
            requestId: "req-remote-input-1",
            text: "Build Mac artifact",
          })).message,
        ) as { readonly taskId: string };
        expect(member.launchedWorkers[0]?.runtimeMode).toBe("approval-required");

        const remoteWorkerThreadId = ThreadId.make("pavra-worker-" + remoteDispatched.taskId);
        const remoteThread = member.threads.get(remoteWorkerThreadId)!;
        const remoteReqId = RuntimeRequestId.make("req-remote-q-1");
        remoteThread.pendingRuntimeRequest = {
          id: remoteReqId,
          kind: "user_input",
          createdAt: now,
          userOnly: false,
        };
        remoteThread.runtimeRequests = [
          {
            id: remoteReqId,
            threadId: remoteWorkerThreadId,
            runId: remoteThread.runs[0]!.id,
            attemptId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeRequestId: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "resumable" as const },
            payload: {},
            response: null,
            createdAt: now,
            resolvedAt: null,
          } as unknown as OrchestrationV2RuntimeRequest,
        ];
        remoteThread.turnItems = [
          {
            id: "item-remote-q-1",
            type: "user_input_request" as const,
            requestId: remoteReqId,
            questions: [
              {
                id: "target",
                question: "Which target?",
                options: [{ label: "arm64" }, { label: "x64" }],
              },
            ],
          } as unknown as OrchestrationV2TurnItem,
        ];
        yield* coordinator.engine.tick;

        // Both Side A and Main Chat hub observe the relayed pendingRequest from Mac.
        const sideDetails = yield* coordinator.engine.details(sideA, remoteDispatched.taskId);
        expect(sideDetails.pendingRequest?.requestId).toBe(remoteReqId);
        expect(sideDetails.pendingRequest?.questions?.[0]?.id).toBe("target");
        const mainDetails = yield* coordinator.engine.details(
          personal.threadId,
          remoteDispatched.taskId,
        );
        expect(mainDetails.pendingRequest?.requestId).toBe(remoteReqId);

        // Sibling Side B MUST be denied from responding to Side A's worker!
        const crossSideRes = yield* coordinator.engine
          .respondTaskRequest({
            threadId: sideB,
            taskId: remoteDispatched.taskId,
            requestId: remoteReqId,
            answers: { target: "arm64" },
          })
          .pipe(Effect.result);
        expect(Result.isFailure(crossSideRes)).toBe(true);

        // Main Chat hub answers Side A's remote Mac worker over peer directRespond!
        yield* coordinator.engine.respondTaskRequest({
          threadId: personal.threadId,
          taskId: remoteDispatched.taskId,
          requestId: remoteReqId,
          answers: { target: "arm64" },
        });
        const remoteAfterAnswer = yield* coordinator.engine.details(
          personal.threadId,
          remoteDispatched.taskId,
        );
        expect(remoteAfterAnswer.status).toBe("working");
        expect(remoteAfterAnswer.pendingRequest).toBeUndefined();
        expect(
          member.dispatchedCommands.some(
            (cmd) =>
              cmd.type === "runtime-request.respond" &&
              cmd.requestId === remoteReqId &&
              JSON.stringify(cmd.answers) === JSON.stringify({ target: "arm64" }),
          ),
        ).toBe(true);

        // 3. userOnly secret request on worker is NOT relayed and refuses respondTaskRequest.
        const secretReqId = RuntimeRequestId.make("req-secret-useronly");
        remoteThread.pendingRuntimeRequest = {
          id: secretReqId,
          kind: "user_input",
          createdAt: now,
          userOnly: true,
        };
        remoteThread.runtimeRequests = [
          {
            id: secretReqId,
            threadId: remoteWorkerThreadId,
            runId: remoteThread.runs[0]!.id,
            attemptId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeRequestId: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "resumable" as const },
            response: null,
            createdAt: now,
            resolvedAt: null,
          } as unknown as OrchestrationV2RuntimeRequest,
        ];
        yield* coordinator.engine.tick;
        const secretDetails = yield* coordinator.engine.details(sideA, remoteDispatched.taskId);
        expect(secretDetails.status).toBe("waiting");
        expect(secretDetails.pendingRequest).toBeUndefined();
        const secretRespond = yield* coordinator.engine
          .respondTaskRequest({
            threadId: sideA,
            taskId: remoteDispatched.taskId,
            requestId: secretReqId,
            decision: "approve",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(secretRespond)).toBe(true);
      }),
    ),
);

it.effect(
  "fails closed when provider supportedRuntimeModes exceeds policy, downgrades approve_for_task under approval-required policy, clamps sendDirectFollowUp downward, and rejects stale runId requests",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkSecret = "51".repeat(32);
        const sparkProj = ProjectId.make("proj-spark-policy");
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          secretHex: sparkSecret,
          projects: [sparkProj],
          coordinatorGrantsV2: true,
        });
        const restrictedProvider: ServerProvider = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "AutoOnly",
          enabled: true,
          installed: true,
          availability: "available",
          auth: { status: "authenticated" },
          models: [{ slug: "claude-auto", name: "Claude Auto", isDefault: true, isCustom: false }],
          supportedRuntimeModes: ["auto", "full-access"],
        } as unknown as ServerProvider;
        const normalProvider: ServerProvider = {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          displayName: "Normal",
          enabled: true,
          installed: true,
          availability: "available",
          auth: { status: "authenticated" },
          models: [{ slug: "gpt-normal", name: "GPT Normal", isDefault: true, isCustom: false }],
          supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
        } as unknown as ServerProvider;
        let failDownwardModeSet = false;
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [{ id: sparkProj, title: "Policy Repo", deletedAt: null, archivedAt: null }],
          providers: [restrictedProvider, normalProvider],
          managedPolicy: {
            organization: "Acme",
            limits: { maxRuntimeMode: "approval-required" },
          } as unknown as ManagedPolicySummary,
          onDispatch: (cmd) =>
            failDownwardModeSet && cmd.type === "thread.runtime-mode.set"
              ? Effect.fail(
                  new OrchestrationDispatchCommandError({
                    message: "provider rejected runtime mode change",
                  }),
                )
              : Effect.void,
        });
        const personal = coordinator.personalBinding!;

        // 1. P1-2: Provider whose supportedRuntimeModes has NO mode <= approval-required MUST fail closed!
        const failedClosed = yield* coordinator.engine
          .run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "auto-only-worker",
            requestId: "req-fail-closed-1",
            text: "Should fail closed",
            providerInstanceId: "claudeAgent",
            model: "claude-auto",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(failedClosed)).toBe(true);
        expect(Result.isFailure(failedClosed) ? failedClosed.failure.message : "").toContain(
          "runtime mode",
        );
        expect(coordinator.launchedWorkers).toHaveLength(0);

        // 2. P1-3: approve_for_task under maxRuntimeMode="approval-required" downgrades to single-action "accept" (NEVER acceptForSession) and clears autonomy.
        const dispatched = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "strict-worker",
            requestId: "req-strict-1",
            text: "Run strict checks",
            providerInstanceId: "codex",
            model: "gpt-normal",
          })).message,
        ) as { readonly taskId: string };
        const workerThreadId = ThreadId.make("pavra-worker-" + dispatched.taskId);
        const workerThread = coordinator.threads.get(workerThreadId)!;
        const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");

        // P3-1: A pending request from a stale/mismatched nodeId or runId MUST be rejected!
        const activeNodeId = NodeId.make("node-active-turn");
        workerThread.runs[0] = { ...workerThread.runs[0]!, rootNodeId: activeNodeId };
        const staleRunReqId = RuntimeRequestId.make("req-stale-run");
        workerThread.pendingRuntimeRequest = {
          id: staleRunReqId,
          kind: "command",
          createdAt: now,
          userOnly: false,
        };
        workerThread.runtimeRequests = [
          {
            id: staleRunReqId,
            nodeId: NodeId.make("node-from-other-turn"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: { type: "message" as const },
            createdAt: now,
            resolvedAt: null,
          } as unknown as OrchestrationV2RuntimeRequest,
        ];
        const staleRunResp = yield* coordinator.engine
          .respondTaskRequest({
            threadId: personal.threadId,
            taskId: dispatched.taskId,
            requestId: staleRunReqId,
            decision: "approve",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(staleRunResp)).toBe(true);

        // Now attach a live request on the active run and send approve_for_task under approval-required policy.
        const liveReqId = RuntimeRequestId.make("req-live-strict");
        workerThread.pendingRuntimeRequest = {
          id: liveReqId,
          kind: "command",
          createdAt: now,
          userOnly: false,
        };
        workerThread.runtimeRequests = [
          {
            id: liveReqId,
            nodeId: activeNodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: { type: "message" as const },
            createdAt: now,
            resolvedAt: null,
          } as unknown as OrchestrationV2RuntimeRequest,
        ];
        yield* coordinator.engine.tick;
        yield* coordinator.engine.respondTaskRequest({
          threadId: personal.threadId,
          taskId: dispatched.taskId,
          requestId: liveReqId,
          decision: "approve_for_task",
        });
        const respondCmd = coordinator.dispatchedCommands.find(
          (cmd) => cmd.type === "runtime-request.respond" && cmd.requestId === liveReqId,
        );
        expect(respondCmd?.decision).toBe("accept");
        expect(
          coordinator.dispatchedCommands.some(
            (cmd) => cmd.type === "runtime-request.respond" && cmd.decision === "acceptForSession",
          ),
        ).toBe(false);
        const afterStrictApprove = yield* coordinator.engine.details(
          personal.threadId,
          dispatched.taskId,
        );
        expect(afterStrictApprove.autonomy).toBeUndefined();

        // 3. P1-3: Policy tightening between Turn 1 and Turn 2 clamps shell.runtimeMode downward in sendDirectFollowUp and fails closed if lowering fails.
        workerThread.runtimeMode = "full-access";
        workerThread.runs[0] = { ...workerThread.runs[0]!, status: "completed" };
        workerThread.messages.push({
          id: MessageId.make("msg-t1-done"),
          threadId: workerThreadId,
          runId: workerThread.runs[0]!.id,
          role: "assistant",
          text: "Turn 1 complete",
          streaming: false,
          attachments: [],
          createdAt: now,
        } as unknown as OrchestrationV2ConversationMessage);
        yield* coordinator.engine.tick;

        failDownwardModeSet = true;
        const failedLower = yield* coordinator.engine
          .run(personal.threadId, {
            action: "send",
            taskId: dispatched.taskId,
            requestId: "req-followup-fail-lower",
            text: "Follow up while lowering fails",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(failedLower)).toBe(true);
        expect(workerThread.runtimeMode).toBe("full-access");

        failDownwardModeSet = false;
        yield* coordinator.engine.run(personal.threadId, {
          action: "send",
          taskId: dispatched.taskId,
          requestId: "req-followup-clamp-ok",
          text: "Follow up after policy tightened",
        });
        expect(workerThread.runtimeMode).toBe("approval-required");
        const afterClampDetails = yield* coordinator.engine.details(
          personal.threadId,
          dispatched.taskId,
        );
        expect(afterClampDetails.autonomy).toBeUndefined();
      }),
    ),
);

it.effect(
  "routes immediate settlement after localDirectRespond through full pipeline (result, deliveries, archive), omits stale Turn 1 result on Turn 2 waiting frames, and guards against cancel races",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkSecret = "61".repeat(32);
        const macSecret = "62".repeat(32);
        const macProj = ProjectId.make("proj-mac-settle");
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          projects: [macProj],
          coordinatorDigest: "64".repeat(32),
        });
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          secretHex: sparkSecret,
          coordinatorGrantsV2: true,
          members: [{ name: "Mac", secretHex: macSecret }],
        });
        const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
        let completeImmediatelyOnRespond = false;
        let onRespondStarted: Effect.Effect<void> | undefined;
        let releaseRespondGate: Deferred.Deferred<void> | undefined;

        const macRepoDir = yield* Effect.acquireRelease(
          Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-settle-repo-")),
          ),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [
            {
              id: macProj,
              title: "Mac Settle Repo",
              workspaceRoot: macRepoDir,
              deletedAt: null,
              archivedAt: null,
            },
          ],
          onDispatch: (cmd) =>
            Effect.gen(function* () {
              if (cmd.type === "runtime-request.respond") {
                if (onRespondStarted) yield* onRespondStarted;
                if (releaseRespondGate) {
                  yield* Deferred.await(releaseRespondGate);
                }
                if (completeImmediatelyOnRespond) {
                  const thread = member.threads.get(cmd.threadId)!;
                  const lastIdx = thread.runs.length - 1;
                  const activeRun = thread.runs[lastIdx]!;
                  thread.runs[lastIdx] = { ...activeRun, status: "completed" };
                  thread.messages.push({
                    id: MessageId.make(`msg-done-${lastIdx + 1}`),
                    threadId: cmd.threadId,
                    runId: activeRun.id,
                    role: "assistant",
                    text: `Fresh summary for turn ${lastIdx + 1}`,
                    streaming: false,
                    attachments: [],
                    createdAt: now,
                  } as unknown as OrchestrationV2ConversationMessage);
                }
              }
            }),
        });
        const peerFrames: string[] = [];
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          peerSender: (_peer, body) =>
            member.engine.receive(body).pipe(
              Effect.tap((reply) =>
                Effect.sync(() => {
                  peerFrames.push(reply);
                }),
              ),
            ),
        });
        const personal = coordinator.personalBinding!;

        const dispatched = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: memberNetwork.id,
            projectId: macProj,
            workerName: "settle-worker",
            requestId: "req-settle-turn1",
            text: "Produce report on turn 1",
          })).message,
        ) as { readonly taskId: string };
        const workerThreadId = ThreadId.make("pavra-worker-" + dispatched.taskId);
        const workerThread = member.threads.get(workerThreadId)!;

        // Create a deliverable file for Turn 1 in the project workspace.
        const projectRoot = member.projects.get(macProj)!.workspaceRoot!;
        const outputDir = NodePath.join(projectRoot, PAVRA_OUTPUT_DIR_NAME, dispatched.taskId);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(outputDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(outputDir, "turn1.txt"), "turn 1 artifact", "utf8");
        });

        // Turn 1 enters waiting; responding causes immediate turn completion -> MUST settle via advanceDirectWorker!
        const req1 = RuntimeRequestId.make("req-turn1-cmd");
        workerThread.pendingRuntimeRequest = {
          id: req1,
          kind: "command",
          createdAt: now,
          userOnly: false,
        };
        workerThread.runtimeRequests = [
          {
            id: req1,
            threadId: workerThreadId,
            runId: workerThread.runs[0]!.id,
            attemptId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeRequestId: null,
            kind: "command",
            status: "pending",
            responseCapability: { type: "resumable" as const },
            payload: {},
            response: null,
            createdAt: now,
            resolvedAt: null,
          } as unknown as OrchestrationV2RuntimeRequest,
        ];
        yield* coordinator.engine.tick;

        completeImmediatelyOnRespond = true;
        yield* coordinator.engine.respondTaskRequest({
          threadId: personal.threadId,
          taskId: dispatched.taskId,
          requestId: req1,
          decision: "approve",
        });

        // P1-4: Turn 1 MUST have recorded real summary, deliveries, AND auto-archived worker thread!
        const turn1Details = yield* coordinator.engine.details(
          personal.threadId,
          dispatched.taskId,
        );
        expect(turn1Details.status).toBe("completed");
        expect(turn1Details.result).toBe("Fresh summary for turn 1");
        expect(turn1Details.deliveries?.map((d) => d.name)).toEqual(["turn1.txt"]);
        expect(workerThread.archivedAt).not.toBeNull();
        yield* coordinator.engine.tick;

        // Turn 2 follow-up: put Turn 2 in waiting -> directStatus frame MUST omit Turn 1's result & deliveries (P2-1)!
        yield* coordinator.engine.run(personal.threadId, {
          action: "send",
          taskId: dispatched.taskId,
          requestId: "req-settle-turn2",
          text: "Do turn 2 work",
        });
        const req2 = RuntimeRequestId.make("req-turn2-cmd");
        workerThread.pendingRuntimeRequest = {
          id: req2,
          kind: "command",
          createdAt: now,
          userOnly: false,
        };
        workerThread.runtimeRequests = [
          {
            id: req2,
            threadId: workerThreadId,
            runId: workerThread.runs[1]!.id,
            attemptId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeRequestId: null,
            kind: "command",
            status: "pending",
            responseCapability: { type: "resumable" as const },
            payload: {},
            response: null,
            createdAt: now,
            resolvedAt: null,
          } as unknown as OrchestrationV2RuntimeRequest,
        ];
        peerFrames.length = 0;
        yield* coordinator.engine.tick;
        const waitingFrame = peerFrames
          .map((raw) => decodeJson(raw) as Record<string, unknown>)
          .find((frame) => frame.status === "waiting");
        expect(waitingFrame).toBeDefined();
        expect(waitingFrame?.result).toBeUndefined();
        expect(waitingFrame?.deliveries).toBeUndefined();

        // Respond to Turn 2 (completing immediately) -> MUST record Turn 2's fresh summary, NEVER Turn 1's stale summary!
        yield* coordinator.engine.respondTaskRequest({
          threadId: personal.threadId,
          taskId: dispatched.taskId,
          requestId: req2,
          decision: "approve",
        });
        const turn2Details = yield* coordinator.engine.details(
          personal.threadId,
          dispatched.taskId,
        );
        expect(turn2Details.status).toBe("completed");
        expect(turn2Details.result).toBe("Fresh summary for turn 2");
        yield* coordinator.engine.tick;

        // Turn 3 cancel race: cancel arrives while respondTaskRequest is in flight -> MUST NOT overwrite "cancelling"/"cancelled"!
        yield* coordinator.engine.run(personal.threadId, {
          action: "send",
          taskId: dispatched.taskId,
          requestId: "req-settle-turn3",
          text: "Do turn 3 work",
        });
        const req3 = RuntimeRequestId.make("req-turn3-cmd");
        workerThread.pendingRuntimeRequest = {
          id: req3,
          kind: "command",
          createdAt: now,
          userOnly: false,
        };
        workerThread.runtimeRequests = [
          {
            id: req3,
            threadId: workerThreadId,
            runId: workerThread.runs[2]!.id,
            attemptId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeRequestId: null,
            kind: "command",
            status: "pending",
            responseCapability: { type: "resumable" as const },
            payload: {},
            response: null,
            createdAt: now,
            resolvedAt: null,
          } as unknown as OrchestrationV2RuntimeRequest,
        ];
        yield* coordinator.engine.tick;

        completeImmediatelyOnRespond = false;
        const respondStarted = yield* Deferred.make<void>();
        releaseRespondGate = yield* Deferred.make<void>();
        onRespondStarted = Deferred.succeed(respondStarted, undefined).pipe(Effect.asVoid);
        const respondFiber = yield* Effect.forkChild(
          coordinator.engine
            .respondTaskRequest({
              threadId: personal.threadId,
              taskId: dispatched.taskId,
              requestId: req3,
              decision: "approve",
            })
            .pipe(Effect.result),
        );
        yield* Deferred.await(respondStarted);
        // Cancel while respond is blocked in-flight!
        yield* coordinator.engine.run(personal.threadId, {
          action: "cancel",
          taskId: dispatched.taskId,
        });
        yield* Deferred.succeed(releaseRespondGate, undefined);
        yield* Fiber.join(respondFiber);
        yield* coordinator.engine.tick;

        const postCancelDetails = yield* coordinator.engine.details(
          personal.threadId,
          dispatched.taskId,
        );
        expect(["cancelling", "cancelled"]).toContain(postCancelDetails.status);
      }),
    ),
);

it.effect(
  "propagates approved routine autonomy end-to-end from PavraRoutines through remote notify to member worker runtimeMode and populates pendingRequest on legacy promote-to-direct",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkSecret = "71".repeat(32);
        const macSecret = "72".repeat(32);
        const macProj = ProjectId.make("proj-mac-routine-e2e");
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          projects: [macProj],
          coordinatorDigest: "74".repeat(32),
        });
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          secretHex: sparkSecret,
          coordinatorGrantsV2: true,
          members: [{ name: "Mac", secretHex: macSecret }],
        });
        const now = DateTime.makeUnsafe("2026-12-10T00:00:00.000Z");
        yield* TestClock.setTime(Date.parse("2026-12-10T00:00:00.000Z"));
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [{ id: macProj, title: "Mac Routine Repo", deletedAt: null, archivedAt: null }],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        const personal = coordinator.personalBinding!;

        // Build REAL PavraRoutines wired to REAL coordinator PavraTaskEngine (ZERO mocking of engine.run!).
        const scheduledJobs: Array<{ readonly name: string; readonly run: Effect.Effect<void> }> =
          [];
        const routines = yield* PavraRoutines.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ServerConfig, coordinator.serverConfig),
              Layer.succeed(PavraAssistant, coordinator.assistantService),
              Layer.succeed(PavraTaskEngine.PavraTaskEngine, coordinator.engine),
              Layer.succeed(
                Scheduler.Scheduler,
                Scheduler.Scheduler.of({
                  register: (name, run) =>
                    Effect.contextWith((context) => {
                      scheduledJobs.push({
                        name,
                        run: run.pipe(Effect.provide(context), Effect.ignore),
                      });
                      return Effect.void;
                    }),
                }),
              ),
            ),
          ),
        );

        // Propose and authorize a remote project routine with autonomy: "auto".
        const proposed = yield* routines.propose(personal.threadId, {
          machineId: memberNetwork.id,
          projectId: macProj,
          workerName: "nightly-auto",
          text: "Run nightly checks on Mac",
          autonomy: "auto",
          schedule: {
            repeat: "daily",
            timeZone: "UTC",
            startAt: "2026-12-10T01:00:00.000Z",
          },
          requestId: "routine-e2e-autonomy-1",
        });
        const initialSnap = yield* routines
          .subscribe(personal.threadId)
          .pipe(Stream.take(1), Stream.runHead);
        const accepted = yield* routines.update({
          threadId: personal.threadId,
          revision: Option.getOrThrow(initialSnap).revision,
          change: { action: "decide", id: proposed.id, decision: "accept" },
        });
        expect(accepted.items[0]?.autonomy).toBe("auto");

        // Trigger the due routine tick and coordinator sync -> remote Mac worker MUST launch with runtimeMode="auto"!
        yield* TestClock.setTime(Date.parse("2026-12-10T01:00:00.000Z"));
        yield* scheduledJobs[0]!.run;
        yield* coordinator.engine.tick;

        expect(member.launchedWorkers).toHaveLength(1);
        expect(member.launchedWorkers[0]?.runtimeMode).toBe("auto");
        expect(member.launchedWorkers[0]?.projectId).toBe(macProj);
        const taskId = member.launchedWorkers[0]!.pavraWorker!.taskId;
        const details = yield* coordinator.engine.details(personal.threadId, taskId);
        expect(details.autonomy).toBe("auto");

        // Also verify remote sandbox routine (second remote notify branch) propagates autonomy too!
        const sandboxRoutine = yield* routines.propose(personal.threadId, {
          machineId: memberNetwork.id,
          workerName: "sandbox-auto",
          text: "Run sandbox routine on Mac",
          autonomy: "auto-accept-edits",
          schedule: {
            repeat: "daily",
            timeZone: "UTC",
            startAt: "2026-12-10T02:00:00.000Z",
          },
          requestId: "routine-e2e-autonomy-sandbox",
        });
        const snap2 = yield* routines
          .subscribe(personal.threadId)
          .pipe(Stream.take(1), Stream.runHead);
        yield* routines.update({
          threadId: personal.threadId,
          revision: Option.getOrThrow(snap2).revision,
          change: { action: "decide", id: sandboxRoutine.id, decision: "accept" },
        });
        yield* TestClock.setTime(Date.parse("2026-12-10T02:00:00.000Z"));
        yield* scheduledJobs[0]!.run;
        yield* coordinator.engine.tick;

        expect(member.launchedWorkers).toHaveLength(2);
        expect(member.launchedWorkers[1]?.runtimeMode).toBe("auto-accept-edits");

        // P3-6: Legacy notify promote-to-direct immediately populates pendingRequestsByTaskId from reply.pendingRequest.
        const promoteNotify = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: memberNetwork.id,
            requestId: "req-promote-pending-1",
            text: "Promote with pending request",
          })).message,
        ) as { readonly taskId: string };
        coordinator.setPeerSender((_peer, body) =>
          Effect.sync(() => {
            const req = decodeJson(body) as { readonly action: string; readonly id: string };
            if (req.action === "notify" && req.id === promoteNotify.taskId) {
              return encodeJson({
                id: req.id,
                status: "waiting",
                workerName: "promoted-worker",
                threadId: ThreadId.make("pavra-worker-" + req.id),
                projectId: ProjectId.make("pavra-worker-" + req.id),
                kind: "sandbox",
                runGeneration: 0,
                activeRequestKey: taskKey("direct-start", req.id),
                pendingAttention: "approval",
                pendingRequest: {
                  requestId: "req-promoted-immediate",
                  attention: "approval",
                  kind: "command",
                  title: "Run command",
                  summary: "Needs immediate approval",
                  command: "ls -la",
                },
              });
            }
            return encodeJson({ ok: true });
          }),
        );
        yield* coordinator.engine.tick;
        const promotedDetails = yield* coordinator.engine.details(
          personal.threadId,
          promoteNotify.taskId,
        );
        expect(promotedDetails.status).toBe("waiting");
        expect(promotedDetails.pendingRequest?.requestId).toBe("req-promoted-immediate");
        void now;
      }),
    ),
);

it.effect(
  "preserves original requestedAutonomy idempotency baseline after approve_for_task escalation on default-autonomy dispatches while rejecting mismatched explicit autonomy retries",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sparkSecret = "81".repeat(32);
        const macSecret = "82".repeat(32);
        const sparkProj = ProjectId.make("proj-spark-probe-b");
        const macProj = ProjectId.make("proj-mac-probe-b");
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          projects: [macProj],
          coordinatorDigest: "84".repeat(32),
        });
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          secretHex: sparkSecret,
          projects: [sparkProj],
          coordinatorGrantsV2: true,
          members: [{ name: "Mac", secretHex: macSecret }],
        });
        const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [{ id: macProj, title: "Mac Probe B", deletedAt: null, archivedAt: null }],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [{ id: sparkProj, title: "Spark Probe B", deletedAt: null, archivedAt: null }],
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        const personal = coordinator.personalBinding!;

        const attachPendingCommand = (
          harness: typeof coordinator | typeof member,
          taskId: string,
          reqId: string,
        ) => {
          const workerThreadId = ThreadId.make("pavra-worker-" + taskId);
          const workerThread = harness.threads.get(workerThreadId)!;
          const activeNodeId = NodeId.make(`node-${reqId}`);
          workerThread.runs[0] = { ...workerThread.runs[0]!, rootNodeId: activeNodeId };
          workerThread.pendingRuntimeRequest = {
            id: RuntimeRequestId.make(reqId),
            kind: "command",
            createdAt: now,
            userOnly: false,
          };
          workerThread.runtimeRequests = [
            {
              id: RuntimeRequestId.make(reqId),
              nodeId: activeNodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: { type: "message" as const },
              createdAt: now,
              resolvedAt: null,
            } as unknown as OrchestrationV2RuntimeRequest,
          ];
        };

        // 1. Coordinator-local default-autonomy dispatch -> approve_for_task escalates autonomy to "auto" ->
        //    retrying the exact same default-autonomy dispatch MUST succeed idempotently!
        const localDispatchInput = {
          action: "dispatch" as const,
          machineId: coordinatorNetwork.id,
          projectId: sparkProj,
          workerName: "probe-b-local",
          requestId: "req-probe-b-local-1",
          text: "Run local probe B task",
        };
        const localFirst = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, localDispatchInput)).message,
        ) as { readonly taskId: string };
        attachPendingCommand(coordinator, localFirst.taskId, "req-approve-local-1");
        yield* coordinator.engine.tick;
        yield* coordinator.engine.respondTaskRequest({
          threadId: personal.threadId,
          taskId: localFirst.taskId,
          requestId: "req-approve-local-1",
          decision: "approve_for_task",
        });
        const localAfterApprove = yield* coordinator.engine.details(
          personal.threadId,
          localFirst.taskId,
        );
        expect(localAfterApprove.autonomy).toBe("auto");

        const localRetry = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, localDispatchInput)).message,
        ) as { readonly taskId: string };
        expect(localRetry.taskId).toBe(localFirst.taskId);

        // 2. Remote member default-autonomy routine notify -> approve_for_task escalates autonomy to "auto" ->
        //    (a) retrying with default autonomy (undefined) succeeds idempotently on BOTH coordinator outbox and member directWorkers,
        //    (b) retrying with mismatched explicit autonomy ("auto") MUST still fail on BOTH coordinator outbox and member directWorkers!
        const remoteRoutineInput = {
          action: "notify" as const,
          machineId: memberNetwork.id,
          projectId: macProj,
          workerName: "probe-b-remote",
          requestId: "req-probe-b-remote-1",
          text: "Run remote routine probe B",
          routine: true as const,
        };
        const remoteFirst = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, remoteRoutineInput)).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        attachPendingCommand(member, remoteFirst.taskId, "req-approve-remote-1");
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.respondTaskRequest({
          threadId: personal.threadId,
          taskId: remoteFirst.taskId,
          requestId: "req-approve-remote-1",
          decision: "approve_for_task",
        });
        const remoteAfterApprove = yield* coordinator.engine.details(
          personal.threadId,
          remoteFirst.taskId,
        );
        expect(remoteAfterApprove.autonomy).toBe("auto");

        // Coordinator idempotent retry with default autonomy succeeds:
        const remoteRetryDefault = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, remoteRoutineInput)).message,
        ) as { readonly taskId: string };
        expect(remoteRetryDefault.taskId).toBe(remoteFirst.taskId);

        // Coordinator retry with mismatched explicit autonomy ("auto") fails:
        const remoteMismatch = yield* coordinator.engine
          .run(personal.threadId, {
            ...remoteRoutineInput,
            autonomy: "auto",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(remoteMismatch)).toBe(true);
        expect(Result.isFailure(remoteMismatch) ? remoteMismatch.failure.message : "").toContain(
          "already in use",
        );

        // Member directDispatch peer RPC idempotent retry with default autonomy succeeds,
        // while mismatched explicit autonomy ("auto") fails!
        const peerRetryDefault = decodeJson(
          yield* member.engine.receive(
            encodeJson({
              action: "directDispatch",
              id: remoteFirst.taskId,
              workerName: "probe-b-remote",
              projectId: macProj,
              text: "Run remote routine probe B",
              routine: true,
            }),
          ),
        ) as { readonly ok: boolean; readonly id?: string };
        expect(peerRetryDefault.ok).toBe(true);
        expect(peerRetryDefault.id).toBe(remoteFirst.taskId);

        const peerMismatch = decodeJson(
          yield* member.engine.receive(
            encodeJson({
              action: "directDispatch",
              id: remoteFirst.taskId,
              workerName: "probe-b-remote",
              projectId: macProj,
              text: "Run remote routine probe B",
              routine: true,
              autonomy: "auto",
            }),
          ),
        ) as { readonly ok: boolean; readonly message?: string };
        expect(peerMismatch.ok).toBe(false);
        expect(peerMismatch.message ?? "").toContain("already been used");

        // 3. Default-autonomy notify on coordinator -> simulate legacy pre-fix persisted records lacking
        //    `requestedAutonomy` -> approve_for_task MUST freeze requestedAutonomy="approval-required"
        //    BEFORE writing autonomy="auto", so idempotent notify retry STILL succeeds!
        const localNotifyInput = {
          action: "notify" as const,
          machineId: coordinatorNetwork.id,
          requestId: "req-probe-b-notify-1",
          text: "Run default notify probe B",
        };
        const notifyFirst = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, localNotifyInput)).message,
        ) as { readonly taskId: string };
        // Strip requestedAutonomy from persisted ledger to verify freeze-on-respond for legacy records.
        const ledgerPath = NodePath.join(coordinator.secretsDir, "pavra-tasks.json");
        const rawLedger = JSON.parse(
          yield* Effect.promise(() => NodeFSP.readFile(ledgerPath, "utf8")),
        ) as {
          outbox: Array<Record<string, unknown>>;
          directWorkers: Array<Record<string, unknown>>;
        };
        for (const row of rawLedger.outbox) {
          if (row.id === notifyFirst.taskId) delete row.requestedAutonomy;
        }
        for (const row of rawLedger.directWorkers) {
          if (row.id === notifyFirst.taskId) delete row.requestedAutonomy;
        }
        yield* Effect.promise(() =>
          NodeFSP.writeFile(ledgerPath, JSON.stringify(rawLedger, null, 2)),
        );
        attachPendingCommand(coordinator, notifyFirst.taskId, "req-approve-notify-1");
        yield* coordinator.engine.tick;
        yield* coordinator.engine.respondTaskRequest({
          threadId: personal.threadId,
          taskId: notifyFirst.taskId,
          requestId: "req-approve-notify-1",
          decision: "approve_for_task",
        });
        const notifyAfterApprove = yield* coordinator.engine.details(
          personal.threadId,
          notifyFirst.taskId,
        );
        expect(notifyAfterApprove.autonomy).toBe("auto");

        const frozenLedger = JSON.parse(
          yield* Effect.promise(() => NodeFSP.readFile(ledgerPath, "utf8")),
        ) as {
          outbox: Array<Record<string, unknown>>;
          directWorkers: Array<Record<string, unknown>>;
        };
        expect(
          frozenLedger.outbox.find((row) => row.id === notifyFirst.taskId)?.requestedAutonomy,
        ).toBe("approval-required");
        expect(
          frozenLedger.directWorkers.find((row) => row.id === notifyFirst.taskId)
            ?.requestedAutonomy,
        ).toBe("approval-required");

        const notifyRetry = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, localNotifyInput)).message,
        ) as { readonly taskId: string };
        expect(notifyRetry.taskId).toBe(notifyFirst.taskId);
      }),
    ),
);

it.effect(
  "Phase 1B Main Chat hub worker control: Main Chat sends follow-ups to active side-chat workers and cancels running active/archived side-chat workers while blocking deleted chats and cross-side-chat access",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-26T00:00:00.000Z"));
        const macSecret = "a4".repeat(32);
        const sparkProj = ProjectId.make("proj-spark-p1b");
        const macProj = ProjectId.make("proj-mac-p1b");
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [sparkProj],
          coordinatorGrantsV2: true,
          members: [{ name: "Mac", secretHex: macSecret }],
        });
        const mac = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecret,
          projects: [macProj],
          coordinatorDigest: coordinatorNetwork.id,
        });
        const wsRoot = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-p1b-hub-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );

        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [
            {
              id: macProj,
              title: "Mac App",
              workspaceRoot: wsRoot,
              deletedAt: null,
              archivedAt: null,
            },
          ],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            {
              id: sparkProj,
              title: "Spark API",
              workspaceRoot: wsRoot,
              deletedAt: null,
              archivedAt: null,
            },
          ],
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        const personal = coordinator.personalBinding!;
        const sideA = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}11111111-1111-4111-8111-111111111111`,
        );
        const sideB = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}22222222-2222-4222-8222-222222222222`,
        );
        const sideArchived = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}33333333-3333-4333-8333-333333333333`,
        );
        const sideDeleted = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}44444444-4444-4444-8444-444444444444`,
        );
        coordinator.registerSideChat(
          sideA,
          ProjectId.make(`pavra-home-side-${personal.id}-11111111`),
          { title: "Side Alpha" },
        );
        coordinator.registerSideChat(
          sideB,
          ProjectId.make(`pavra-home-side-${personal.id}-22222222`),
          { title: "Side Beta" },
        );
        const archivedEntry = coordinator.registerSideChat(
          sideArchived,
          ProjectId.make(`pavra-home-side-${personal.id}-33333333`),
          { title: "Side Archived" },
        );
        const deletedEntry = coordinator.registerSideChat(
          sideDeleted,
          ProjectId.make(`pavra-home-side-${personal.id}-44444444`),
          { title: "Side Deleted" },
        );

        // Dispatch tasks from Main, Side A (local & remote), Side B (local), Side Archived (local), Side Deleted (local).
        const mainTask = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "main-worker",
            requestId: "p1b-main-1",
            text: "Main chat worker task",
          })).message,
        ) as { readonly taskId: string };
        const sideALocal = decodeJson(
          (yield* coordinator.engine.run(sideA, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "side-a-local",
            requestId: "p1b-sidea-local-1",
            text: "Side A local task",
          })).message,
        ) as { readonly taskId: string };
        const sideARemote = decodeJson(
          (yield* coordinator.engine.run(sideA, {
            action: "dispatch",
            machineId: mac.id,
            projectId: macProj,
            workerName: "side-a-remote",
            requestId: "p1b-sidea-remote-1",
            text: "Side A remote Mac task",
          })).message,
        ) as { readonly taskId: string };
        const sideBLocal = decodeJson(
          (yield* coordinator.engine.run(sideB, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "side-b-local",
            requestId: "p1b-sideb-local-1",
            text: "Side B local task",
          })).message,
        ) as { readonly taskId: string };
        const archivedTask = decodeJson(
          (yield* coordinator.engine.run(sideArchived, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "side-arch-local",
            requestId: "p1b-arch-1",
            text: "Task started before archiving",
          })).message,
        ) as { readonly taskId: string };
        const deletedTask = decodeJson(
          (yield* coordinator.engine.run(sideDeleted, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: sparkProj,
            workerName: "side-del-local",
            requestId: "p1b-del-1",
            text: "Task started before deletion",
          })).message,
        ) as { readonly taskId: string };

        yield* coordinator.engine.tick;
        yield* member.engine.tick;
        yield* coordinator.engine.tick;

        // 1. Main Chat CAN `send` follow-ups to active local & remote side-chat workers with originChat attribution + idempotency!
        const localSend = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "send",
            taskId: sideALocal.taskId,
            requestId: "main-send-local-1",
            text: "Also verify typecheck before finishing",
          })).message,
        ) as {
          readonly taskId: string;
          readonly originChatId?: string;
          readonly originChatTitle?: string;
        };
        expect(localSend.taskId).toBe(sideALocal.taskId);
        expect(localSend.originChatId).toBe(sideA);
        expect(localSend.originChatTitle).toBe("Side Alpha");

        // Idempotent retry with same requestId succeeds; conflicting text fails!
        const localSendDup = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "send",
            taskId: sideALocal.taskId,
            requestId: "main-send-local-1",
            text: "Also verify typecheck before finishing",
          })).message,
        ) as { readonly taskId: string; readonly originChatId?: string };
        expect(localSendDup.taskId).toBe(sideALocal.taskId);
        expect(localSendDup.originChatId).toBe(sideA);
        expect(
          yield* Effect.isFailure(
            coordinator.engine.run(personal.threadId, {
              action: "send",
              taskId: sideALocal.taskId,
              requestId: "main-send-local-1",
              text: "Conflicting follow-up text",
            }),
          ),
        ).toBe(true);

        const remoteSend = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "send",
            taskId: sideARemote.taskId,
            requestId: "main-send-remote-1",
            text: "Include arm64 symbols in artifact",
          })).message,
        ) as {
          readonly taskId: string;
          readonly originChatId?: string;
          readonly originChatTitle?: string;
        };
        expect(remoteSend.taskId).toBe(sideARemote.taskId);
        expect(remoteSend.originChatId).toBe(sideA);
        expect(remoteSend.originChatTitle).toBe("Side Alpha");
        // Verify originating side chat ownership (`row.assistant`) stayed Side A!
        const rawLedgerAfterSend = (yield* coordinator.readRawLedger()) as {
          readonly outbox: ReadonlyArray<{ readonly id: string; readonly assistant: ThreadId }>;
        };
        expect(rawLedgerAfterSend.outbox.find((r) => r.id === sideALocal.taskId)?.assistant).toBe(
          sideA,
        );
        expect(rawLedgerAfterSend.outbox.find((r) => r.id === sideARemote.taskId)?.assistant).toBe(
          sideA,
        );

        // 2. Archive sideArchived & delete sideDeleted:
        //    - Main Chat `send` DENIED on both archived AND deleted side chats!
        //    - Main Chat `cancel` ALLOWED on running archived side-chat worker, DENIED on deleted side-chat worker!
        archivedEntry.archived = true;
        deletedEntry.deleted = true;
        expect(
          yield* Effect.isFailure(
            coordinator.engine.run(personal.threadId, {
              action: "send",
              taskId: archivedTask.taskId,
              requestId: "main-send-arch",
              text: "Should not send to archived side chat",
            }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            coordinator.engine.run(personal.threadId, {
              action: "send",
              taskId: deletedTask.taskId,
              requestId: "main-send-del",
              text: "Should not send to deleted side chat",
            }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            coordinator.engine.run(personal.threadId, {
              action: "cancel",
              taskId: deletedTask.taskId,
            }),
          ),
        ).toBe(true);
        const cancelArchived = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "cancel",
            taskId: archivedTask.taskId,
          })).message,
        ) as {
          readonly taskId: string;
          readonly originChatId?: string;
          readonly originChatTitle?: string;
        };
        expect(cancelArchived.taskId).toBe(archivedTask.taskId);
        expect(cancelArchived.originChatId).toBe(sideArchived);
        expect(cancelArchived.originChatTitle).toBe("Side Archived");

        // 3. Main Chat CAN cancel running active local & remote side-chat workers!
        const cancelLocal = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "cancel",
            taskId: sideALocal.taskId,
          })).message,
        ) as { readonly taskId: string; readonly originChatId?: string };
        expect(cancelLocal.taskId).toBe(sideALocal.taskId);
        expect(cancelLocal.originChatId).toBe(sideA);

        const cancelRemote = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "cancel",
            taskId: sideARemote.taskId,
          })).message,
        ) as { readonly taskId: string; readonly originChatId?: string };
        expect(cancelRemote.taskId).toBe(sideARemote.taskId);
        expect(cancelRemote.originChatId).toBe(sideA);

        // 4. Strict Side Chat isolation: Side Chat A CANNOT status, send, cancel, or respondTaskRequest
        //    on Main Chat's or Side Chat B's workers!
        for (const forbiddenTaskId of [mainTask.taskId, sideBLocal.taskId]) {
          expect(
            yield* Effect.isFailure(
              coordinator.engine.run(sideA, { action: "status", taskId: forbiddenTaskId }),
            ),
          ).toBe(true);
          expect(
            yield* Effect.isFailure(
              coordinator.engine.run(sideA, {
                action: "send",
                taskId: forbiddenTaskId,
                requestId: `forbid-send-${forbiddenTaskId.slice(0, 8)}`,
                text: "Cross-chat hijack attempt",
              }),
            ),
          ).toBe(true);
          expect(
            yield* Effect.isFailure(
              coordinator.engine.run(sideA, { action: "cancel", taskId: forbiddenTaskId }),
            ),
          ).toBe(true);
          expect(
            yield* Effect.isFailure(
              coordinator.engine.respondTaskRequest({
                threadId: sideA,
                taskId: forbiddenTaskId,
                requestId: "req-cross-chat",
                decision: "approve",
              }),
            ),
          ).toBe(true);
        }
      }),
    ),
);

it.effect(
  "Phase 2A routine reportMode: notify_changes digest diff, always, failures_only, silent, side-chat-to-Main hub handoff, waiting alerts, and redaction",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const projId = ProjectId.make("proj-phase2a-rt");
        const macSecretHex = "88".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [projId],
          members: [{ name: "Mac", secretHex: macSecretHex }],
        });
        const macMember = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecretHex,
          projects: [projId],
          coordinatorDigest: sha256Hex(new TextEncoder().encode(macMember.token)),
        });
        const wsRoot = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-p2a-rt-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [
            {
              id: projId,
              title: "Ops",
              workspaceRoot: wsRoot,
              deletedAt: null,
              archivedAt: null,
            },
          ],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            {
              id: projId,
              title: "Ops",
              workspaceRoot: wsRoot,
              deletedAt: null,
              archivedAt: null,
            },
          ],
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        const personal = coordinator.personalBinding!;
        const sideChat = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
        );
        coordinator.registerSideChat(
          sideChat,
          ProjectId.make(`pavra-home-side-${personal.id}-bbbbbbbb`),
          { title: "Infra Ops" },
        );

        const dispatchAndFinish = Effect.fnUntraced(function* (input: {
          readonly threadId: ThreadId;
          readonly requestId: string;
          readonly routineId: string;
          readonly routineName: string;
          readonly reportMode: "notify_changes" | "always" | "failures_only" | "silent";
          readonly outcome: "completed" | "failed";
          readonly reply: string;
        }) {
          const created = decodeJson(
            (yield* coordinator.engine.run(input.threadId, {
              action: "notify",
              machineId: macMember.id,
              projectId: projId,
              requestId: input.requestId,
              text: input.routineName,
              routine: true,
              routineMeta: {
                routineId: input.routineId,
                routineName: input.routineName,
                reportMode: input.reportMode,
              },
            })).message,
          ) as { readonly taskId: string };
          yield* coordinator.engine.tick;
          const workerThread = ThreadId.make("pavra-worker-" + created.taskId);
          const workerKey = taskKey("direct-start", created.taskId);
          member.setRunStatus(workerThread, workerKey, input.outcome, input.reply);
          yield* member.engine.tick;
          yield* coordinator.engine.tick;
          yield* coordinator.engine.tick;
          return created.taskId;
        });

        // 1. notify_changes: first substantive completion delivers with provenance + secret redaction;
        //    second completion with identical normalized content (only timestamp changed) stays quiet;
        //    third completion with changed content delivers again!
        const rNotify = "11111111-1111-4111-8111-111111111111";
        const t1 = yield* dispatchAndFinish({
          threadId: personal.threadId,
          requestId: "p2a-nc-1",
          routineId: rNotify,
          routineName: "Disk Health Check",
          reportMode: "notify_changes",
          outcome: "completed",
          reply: "2026-12-26T08:00:00Z All disks healthy. Token sk-ant-secret12345678901234567890",
        });
        const msg1 = coordinator.sentMessages.find(
          (m) => m.messageId === MessageId.make("pavra-message-result-" + t1),
        );
        expect(msg1).toBeDefined();
        expect(msg1!.text).toContain('[Scheduled routine "Disk Health Check" (completed)]');
        expect(msg1!.text).not.toContain("sk-ant-secret12345678901234567890");

        const t2 = yield* dispatchAndFinish({
          threadId: personal.threadId,
          requestId: "p2a-nc-2",
          routineId: rNotify,
          routineName: "Disk Health Check",
          reportMode: "notify_changes",
          outcome: "completed",
          reply: "2026-12-26T09:00:00Z All disks healthy. Token sk-ant-secret12345678901234567890",
        });
        expect(
          coordinator.sentMessages.some(
            (m) => m.messageId === MessageId.make("pavra-message-result-" + t2),
          ),
        ).toBe(false);

        const t3 = yield* dispatchAndFinish({
          threadId: personal.threadId,
          requestId: "p2a-nc-3",
          routineId: rNotify,
          routineName: "Disk Health Check",
          reportMode: "notify_changes",
          outcome: "completed",
          reply: "2026-12-26T10:00:00Z Warning: /var at 92% capacity",
        });
        const msg3 = coordinator.sentMessages.find(
          (m) => m.messageId === MessageId.make("pavra-message-result-" + t3),
        );
        expect(msg3).toBeDefined();
        expect(msg3!.text).toContain("/var at 92% capacity");

        // 2. always: delivers EVERY completed run even when output is identical.
        const rAlways = "22222222-2222-4222-8222-222222222222";
        const a1 = yield* dispatchAndFinish({
          threadId: personal.threadId,
          requestId: "p2a-always-1",
          routineId: rAlways,
          routineName: "Morning Digest",
          reportMode: "always",
          outcome: "completed",
          reply: "Everything nominal",
        });
        const a2 = yield* dispatchAndFinish({
          threadId: personal.threadId,
          requestId: "p2a-always-2",
          routineId: rAlways,
          routineName: "Morning Digest",
          reportMode: "always",
          outcome: "completed",
          reply: "Everything nominal",
        });
        expect(
          coordinator.sentMessages.some(
            (m) => m.messageId === MessageId.make("pavra-message-result-" + a1),
          ),
        ).toBe(true);
        expect(
          coordinator.sentMessages.some(
            (m) => m.messageId === MessageId.make("pavra-message-result-" + a2),
          ),
        ).toBe(true);

        // 3. failures_only: stays quiet on completion, delivers on failure!
        const rFailOnly = "33333333-3333-4333-8333-333333333333";
        const f1 = yield* dispatchAndFinish({
          threadId: personal.threadId,
          requestId: "p2a-fo-ok",
          routineId: rFailOnly,
          routineName: "Backup Verify",
          reportMode: "failures_only",
          outcome: "completed",
          reply: "Backup checksum OK",
        });
        expect(
          coordinator.sentMessages.some(
            (m) => m.messageId === MessageId.make("pavra-message-result-" + f1),
          ),
        ).toBe(false);
        const f2 = yield* dispatchAndFinish({
          threadId: personal.threadId,
          requestId: "p2a-fo-err",
          routineId: rFailOnly,
          routineName: "Backup Verify",
          reportMode: "failures_only",
          outcome: "failed",
          reply: "Checksum mismatch on snapshot #42",
        });
        const msgF2 = coordinator.sentMessages.find(
          (m) => m.messageId === MessageId.make("pavra-message-result-" + f2),
        );
        expect(msgF2).toBeDefined();
        expect(msgF2!.text).toContain('[Scheduled routine "Backup Verify" (failed)]');

        // 4. silent: never notifies even on failure.
        const rSilent = "44444444-4444-4444-8444-444444444444";
        const s1 = yield* dispatchAndFinish({
          threadId: personal.threadId,
          requestId: "p2a-silent-err",
          routineId: rSilent,
          routineName: "Quiet Probe",
          reportMode: "silent",
          outcome: "failed",
          reply: "Silent failure",
        });
        expect(
          coordinator.sentMessages.some(
            (m) => m.messageId === MessageId.make("pavra-message-result-" + s1),
          ),
        ).toBe(false);

        // 5. Side-chat routine delivers to BOTH originating side chat AND Main Chat hub!
        const rSide = "55555555-5555-4555-8555-555555555555";
        const sideTask = yield* dispatchAndFinish({
          threadId: sideChat,
          requestId: "p2a-side-1",
          routineId: rSide,
          routineName: "Side Deploy Check",
          reportMode: "always",
          outcome: "completed",
          reply: "Canary deployment green",
        });
        const sideOriginMsg = coordinator.sentMessages.find(
          (m) =>
            m.threadId === sideChat &&
            m.messageId === MessageId.make("pavra-message-result-" + sideTask),
        );
        expect(sideOriginMsg).toBeDefined();
        expect(sideOriginMsg!.text).toContain(
          '[Scheduled routine "Side Deploy Check" (completed)]',
        );
        const mainHubMsg = coordinator.sentMessages.find(
          (m) =>
            m.threadId === personal.threadId &&
            m.text.includes("Side Deploy Check") &&
            m.text.includes("Infra Ops"),
        );
        expect(mainHubMsg).toBeDefined();
      }),
    ),
);

it.effect(
  "Phase 2A Probes 4 & 5: routine origin-aware Forget/redaction in waiting & hub titleOverride, fail-closed exclusions & report-mode reads, archived-chat digest deferral + unarchive retry, lastReportedTaskId retry, and P3 follow-up handoff guard",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const projId = ProjectId.make("proj-phase2a-p5");
        const macSecretHex = "99".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [projId],
          members: [{ name: "Mac", secretHex: macSecretHex }],
        });
        const macMember = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecretHex,
          projects: [projId],
          coordinatorDigest: sha256Hex(new TextEncoder().encode(macMember.token)),
        });
        const wsRoot = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-p2a-p5-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [
            { id: projId, title: "Ops", workspaceRoot: wsRoot, deletedAt: null, archivedAt: null },
          ],
        });
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            { id: projId, title: "Ops", workspaceRoot: wsRoot, deletedAt: null, archivedAt: null },
          ],
          peerSender: (_peer, body) => member.engine.receive(body),
        });
        const personal = coordinator.personalBinding!;
        const sideChat = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}cccccccc-cccc-4ccc-8ccc-cccccccccccc`,
        );
        const sideEntry = coordinator.registerSideChat(
          sideChat,
          ProjectId.make(`pavra-home-side-${personal.id}-cccccccc`),
          { title: "Secret Ops" },
        );

        // Seed side-chat-scoped Forget exclusion for "Project Phoenix".
        const coordStateDir = coordinator.serverConfig.stateDir;
        const memStore = memoryVersionStore(coordStateDir);
        yield* Effect.promise(() =>
          memStore.writeExclusions({
            version: 1,
            bindingId: personal.id,
            exclusions: [
              {
                id: "12121212-1212-4121-8121-121212121212",
                scopeKey: `thread:${sideChat}`,
                contentHash: sha256Hex(
                  new TextEncoder().encode(
                    "pavra-memory-content:" + normalizeMemoryMatchText("Project Phoenix audit"),
                  ),
                ),
                normalizedV2: true,
                createdAt: "2026-12-26T08:00:00.000Z",
              },
              {
                id: "13131313-1313-4131-8131-131313131313",
                scopeKey: `thread:${sideChat}`,
                contentHash: sha256Hex(
                  new TextEncoder().encode(
                    "pavra-memory-content:" +
                      normalizeMemoryMatchText("Project Phoenix status leaked"),
                  ),
                ),
                normalizedV2: true,
                createdAt: "2026-12-26T08:00:00.000Z",
              },
            ],
          }),
        );

        // 1. P1-4: Side-chat routine waiting alert + completion hub notice MUST apply secret
        //    redaction + origin-aware Forget exclusions to waitingMessage AND hub notice.title!
        const rForget = "66666666-6666-4666-8666-666666666666";
        const created1 = decodeJson(
          (yield* coordinator.engine.run(sideChat, {
            action: "notify",
            machineId: macMember.id,
            projectId: projId,
            requestId: "p2a-p5-forget-1",
            text: "Project Phoenix audit",
            routine: true,
            routineMeta: {
              routineId: rForget,
              routineName: "Project Phoenix audit",
              reportMode: "always",
            },
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        const workerThread1 = ThreadId.make("pavra-worker-" + created1.taskId);
        const workerKey1 = taskKey("direct-start", created1.taskId);
        // Transition to waiting with forgotten + secret result.
        const wt1 = member.threads.get(workerThread1)!;
        wt1.runs[0] = { ...wt1.runs[0]!, status: "waiting" };
        wt1.pendingRuntimeRequest = {
          id: RuntimeRequestId.make("req-p5-wait-1"),
          kind: "command",
          createdAt: DateTime.makeUnsafe("2026-12-26T08:00:00.000Z"),
          userOnly: false,
        };
        member.setRunStatus(
          workerThread1,
          workerKey1,
          "waiting",
          "Project Phoenix status leaked\nToken sk-ant-waitsecret12345678901234567890",
        );
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        const waitingMsg = coordinator.sentMessages.find(
          (m) => m.threadId === sideChat && m.text.includes("waiting for approval"),
        );
        expect(waitingMsg).toBeDefined();
        expect(waitingMsg!.text).toContain('Scheduled routine "Scheduled routine"');
        expect(waitingMsg!.text).not.toContain("Project Phoenix");
        expect(waitingMsg!.text).not.toContain("sk-ant-waitsecret12345678901234567890");

        // Now complete task1 -> completion message & Main Chat hub notice MUST NOT leak "Project Phoenix"!
        wt1.pendingRuntimeRequest = null;
        member.setRunStatus(
          workerThread1,
          workerKey1,
          "completed",
          "Project Phoenix status leaked\nHealthy summary line",
        );
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        const mainHubAfterForget = coordinator.sentMessages.filter(
          (m) => m.threadId === personal.threadId && m.text.includes(created1.taskId),
        );
        expect(mainHubAfterForget.length).toBeGreaterThanOrEqual(1);
        for (const msg of mainHubAfterForget) {
          expect(msg.text).not.toContain("Project Phoenix");
          expect(msg.text).not.toContain("sk-ant-waitsecret12345678901234567890");
        }

        // 2. P1-5: Archived originating side chat defers WITHOUT writing lastCompletedDigest or
        //    hub notices; after unarchiving, next tick delivers the changed routine report!
        const rArch = "77777777-7777-4777-8777-777777777777";
        const createdArch = decodeJson(
          (yield* coordinator.engine.run(sideChat, {
            action: "notify",
            machineId: macMember.id,
            projectId: projId,
            requestId: "p2a-p5-arch-1",
            text: "Cluster disk check",
            routine: true,
            routineMeta: {
              routineId: rArch,
              routineName: "Cluster disk check",
              reportMode: "notify_changes",
            },
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        sideEntry.archived = true;
        const workerThreadArch = ThreadId.make("pavra-worker-" + createdArch.taskId);
        member.setRunStatus(
          workerThreadArch,
          taskKey("direct-start", createdArch.taskId),
          "completed",
          "Disk changed to 88%",
        );
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        // While archived: NO side delivery, NO Main hub delivery, and NO digest written yet!
        expect(
          coordinator.sentMessages.some(
            (m) => m.messageId === MessageId.make("pavra-message-result-" + createdArch.taskId),
          ),
        ).toBe(false);
        const rmAfterArch = yield* Effect.promise(() =>
          routineReportModeStore(coordStateDir).read(personal),
        );
        expect(
          rmAfterArch.routines.find((r) => r.id === rArch)?.lastCompletedDigest,
        ).toBeUndefined();

        // Unarchive -> next tick delivers BOTH side report AND Main Chat hub briefing, and persists digest!
        sideEntry.archived = false;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.some(
            (m) =>
              m.threadId === sideChat &&
              m.messageId === MessageId.make("pavra-message-result-" + createdArch.taskId),
          ),
        ).toBe(true);
        const rmAfterUnarch = yield* Effect.promise(() =>
          routineReportModeStore(coordStateDir).read(personal),
        );
        expect(rmAfterUnarch.routines.find((r) => r.id === rArch)?.lastReportedTaskId).toBe(
          createdArch.taskId,
        );

        // 3. P1-4 Fail closed when report-mode.json OR exclusions.json is corrupt: routine
        //    delivery defers instead of leaking!
        const rCorrupt = "88888888-8888-4888-8888-888888888888";
        const createdCorrupt = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: macMember.id,
            projectId: projId,
            requestId: "p2a-p5-corrupt-1",
            text: "Fail-closed check",
            routine: true,
            routineMeta: {
              routineId: rCorrupt,
              routineName: "Fail-closed check",
              reportMode: "always",
            },
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        const rmFilePath = routinesPaths(coordStateDir, personal.id).reportModeFile;
        const savedRmRaw = yield* Effect.promise(() => NodeFSP.readFile(rmFilePath, "utf8"));
        yield* Effect.promise(() => NodeFSP.writeFile(rmFilePath, "{corrupt json"));
        member.setRunStatus(
          ThreadId.make("pavra-worker-" + createdCorrupt.taskId),
          taskKey("direct-start", createdCorrupt.taskId),
          "completed",
          "Should defer while corrupt",
        );
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.some(
            (m) => m.messageId === MessageId.make("pavra-message-result-" + createdCorrupt.taskId),
          ),
        ).toBe(false);
        // Restore report-mode.json, corrupt exclusions.json -> STILL fails closed!
        yield* Effect.promise(() => NodeFSP.writeFile(rmFilePath, savedRmRaw));
        const exclFilePath = NodePath.join(
          coordStateDir,
          "pavra",
          "memory-state",
          personal.id,
          "exclusions.json",
        );
        const savedExclRaw = yield* Effect.promise(() => NodeFSP.readFile(exclFilePath, "utf8"));
        yield* Effect.promise(() => NodeFSP.writeFile(exclFilePath, "{corrupt exclusions"));
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.some(
            (m) => m.messageId === MessageId.make("pavra-message-result-" + createdCorrupt.taskId),
          ),
        ).toBe(false);
        // Restore exclusions.json -> deferred completion now delivers cleanly!
        yield* Effect.promise(() => NodeFSP.writeFile(exclFilePath, savedExclRaw));
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.some(
            (m) => m.messageId === MessageId.make("pavra-message-result-" + createdCorrupt.taskId),
          ),
        ).toBe(true);

        // 4. P1-5: Pre-existing lastReportedTaskId === row.id while !row.returned (simulating crash
        //    after recordCompletedDigest before putOutbox returned:true) MUST STILL deliver!
        const rRetryId = "98989898-9898-4898-8898-989898989898";
        const createdRetry = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: macMember.id,
            projectId: projId,
            requestId: "p2a-p5-retry-digest-1",
            text: "Crash-safe digest retry",
            routine: true,
            routineMeta: {
              routineId: rRetryId,
              routineName: "Crash-safe digest retry",
              reportMode: "notify_changes",
            },
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        const replyText = "Changed sensor reading 77C";
        const { digest: preDigest } = normalizeRoutineReplyDigest(replyText);
        yield* Effect.promise(() =>
          routineReportModeStore(coordStateDir).recordCompletedDigest(personal, {
            threadId: personal.threadId,
            routineId: rRetryId,
            reportMode: "notify_changes",
            digest: preDigest,
            completedAt: "2026-12-26T09:00:00.000Z",
            reportedTaskId: createdRetry.taskId,
          }),
        );
        member.setRunStatus(
          ThreadId.make("pavra-worker-" + createdRetry.taskId),
          taskKey("direct-start", createdRetry.taskId),
          "completed",
          replyText,
        );
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        expect(
          coordinator.sentMessages.some(
            (m) => m.messageId === MessageId.make("pavra-message-result-" + createdRetry.taskId),
          ),
        ).toBe(true);
      }),
    ),
);

it.effect(
  "Phase 2A Round 2 P2-2 & P2-4: Forget-excluded routine workerName never appears in Main Chat hub notices (waiting, completed, and send hub recovery), and pre-tick follow-up send on local & remote always routines delivers Turn 1 report before Turn 2 runs (while silent routines settle quietly)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const projId = ProjectId.make("proj-phase2a-r2");
        const macSecretHex = "aa".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [projId],
          coordinatorGrantsV2: true,
          members: [{ name: "Mac", secretHex: macSecretHex }],
        });
        const macMember = coordinatorNetwork.members[0]!;
        const memberNetwork = buildNetwork({
          role: "member",
          name: "Mac",
          secretHex: macSecretHex,
          projects: [projId],
          coordinatorDigest: sha256Hex(new TextEncoder().encode(macMember.token)),
        });
        const wsRoot = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-p2a-r2-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const member = yield* makeHarness({
          network: memberNetwork,
          supervisorBinding: null,
          projects: [
            { id: projId, title: "Ops", workspaceRoot: wsRoot, deletedAt: null, archivedAt: null },
          ],
        });
        let failMainTell = false;
        let mainThreadId: ThreadId | null = null;
        let onPeerDirectSend:
          | ((req: { readonly id?: string; readonly text?: string }) => void)
          | null = null;
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            { id: projId, title: "Ops", workspaceRoot: wsRoot, deletedAt: null, archivedAt: null },
          ],
          onSendToThread: ({ threadId }) =>
            failMainTell && mainThreadId !== null && threadId === mainThreadId
              ? Effect.fail(
                  new OrchestrationDispatchCommandError({
                    message: "Main temporarily unavailable",
                  }),
                )
              : Effect.void,
          peerSender: (_peer, body) =>
            Effect.gen(function* () {
              const parsed = decodeJson(body) as {
                readonly action?: string;
                readonly id?: string;
                readonly text?: string;
              };
              if (parsed.action === "directSend") {
                onPeerDirectSend?.(parsed);
              }
              return yield* member.engine.receive(body);
            }),
        });
        const personal = coordinator.personalBinding!;
        mainThreadId = personal.threadId;
        const sideChat = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}dddddddd-dddd-4ddd-8ddd-dddddddddddd`,
        );
        coordinator.registerSideChat(
          sideChat,
          ProjectId.make(`pavra-home-side-${personal.id}-dddddddd`),
          { title: "Side Routine Ops" },
        );

        // Seed side-chat-scoped Forget exclusions for workerNames.
        const coordStateDir = coordinator.serverConfig.stateDir;
        const memStore = memoryVersionStore(coordStateDir);
        yield* Effect.promise(() =>
          memStore.writeExclusions({
            version: 1,
            bindingId: personal.id,
            exclusions: [
              {
                id: "14141414-1414-4141-8141-141414141414",
                scopeKey: `thread:${sideChat}`,
                contentHash: sha256Hex(
                  new TextEncoder().encode(
                    "pavra-memory-content:" + normalizeMemoryMatchText("phoenix-worker"),
                  ),
                ),
                normalizedV2: true,
                createdAt: "2026-12-26T08:00:00.000Z",
              },
              {
                id: "14141414-1414-4141-8141-141414141415",
                scopeKey: `thread:${sideChat}`,
                contentHash: sha256Hex(
                  new TextEncoder().encode(
                    "pavra-memory-content:" + normalizeMemoryMatchText("phoenix-recover-worker"),
                  ),
                ),
                normalizedV2: true,
                createdAt: "2026-12-26T08:00:00.000Z",
              },
            ],
          }),
        );

        // 1. P2-2: Side-chat routine with Forget-excluded workerName -> waiting hub notice AND
        //    completion hub notice MUST strip "phoenix-worker"!
        const rWorkerForget = "15151515-1515-4151-8151-151515151515";
        const wTask1 = decodeJson(
          (yield* coordinator.engine.run(sideChat, {
            action: "notify",
            machineId: macMember.id,
            projectId: projId,
            workerName: "phoenix-worker",
            requestId: "p2a-r2-wn-1",
            text: "Daily cluster probe",
            routine: true,
            routineMeta: {
              routineId: rWorkerForget,
              routineName: "Daily cluster probe",
              reportMode: "always",
            },
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        const wt1Id = ThreadId.make("pavra-worker-" + wTask1.taskId);
        const wt1 = member.threads.get(wt1Id)!;
        wt1.runs[0] = { ...wt1.runs[0]!, status: "waiting" };
        wt1.pendingRuntimeRequest = {
          id: RuntimeRequestId.make("req-r2-wn-wait"),
          kind: "command",
          createdAt: DateTime.makeUnsafe("2026-12-26T08:00:00.000Z"),
          userOnly: false,
        };
        member.setRunStatus(
          wt1Id,
          taskKey("direct-start", wTask1.taskId),
          "waiting",
          "Needs command approval",
        );
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        const mainWaitingHub = coordinator.sentMessages.filter(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-") &&
            m.text.includes(wTask1.taskId) &&
            m.text.includes("waiting_approval"),
        );
        expect(mainWaitingHub).toHaveLength(1);
        expect(mainWaitingHub[0]!.text).not.toContain("phoenix-worker");

        wt1.pendingRuntimeRequest = null;
        member.setRunStatus(
          wt1Id,
          taskKey("direct-start", wTask1.taskId),
          "completed",
          "Cluster healthy",
        );
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        const mainCompletedHub = coordinator.sentMessages.filter(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-") &&
            m.text.includes(wTask1.taskId) &&
            m.text.includes("Cluster healthy"),
        );
        expect(mainCompletedHub).toHaveLength(1);
        expect(mainCompletedHub[0]!.text).not.toContain("phoenix-worker");

        // 1b. P2-2: recover_and_flush_hub during `pavra_task send` MUST also strip Forget-excluded
        //     workerName when re-enqueueing a routine hub completion notice!
        const wTask2 = decodeJson(
          (yield* coordinator.engine.run(sideChat, {
            action: "notify",
            machineId: macMember.id,
            projectId: projId,
            workerName: "phoenix-recover-worker",
            requestId: "p2a-r2-wn-recover-1",
            text: "Daily recovery probe",
            routine: true,
            routineMeta: {
              routineId: rWorkerForget,
              routineName: "Daily recovery probe",
              reportMode: "always",
            },
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        failMainTell = true;
        member.setRunStatus(
          ThreadId.make("pavra-worker-" + wTask2.taskId),
          taskKey("direct-start", wTask2.taskId),
          "completed",
          "Recovery probe green",
        );
        yield* member.engine.tick;
        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;
        // Side chat received Turn 1 and outbox holds pendingHubEventKey, while Main failed!
        expect(
          coordinator.sentMessages.some(
            (m) =>
              m.threadId === sideChat &&
              m.messageId === MessageId.make("pavra-message-result-" + wTask2.taskId),
          ),
        ).toBe(true);
        expect(
          coordinator.sentMessages.some(
            (m) =>
              m.threadId === personal.threadId &&
              String(m.messageId).startsWith("pavra-message-hub-") &&
              m.text.includes(wTask2.taskId),
          ),
        ).toBe(false);
        // Simulate restored older task-hub snapshot (file exists, pending & delivered empty) so
        // `pavra_task send` takes the `recover_and_flush_hub` path!
        const hubFilePath = NodePath.join(
          coordStateDir,
          "pavra",
          "task-hub",
          `${personal.id}.json`,
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            hubFilePath,
            JSON.stringify({ version: 1, bindingId: personal.id, pending: [], delivered: [] }),
            { mode: 0o600 },
          ),
        );
        failMainTell = false;
        yield* coordinator.engine.run(sideChat, {
          action: "send",
          taskId: wTask2.taskId,
          requestId: "p2a-r2-wn-recover-2",
          text: "Follow up after hub recovery",
        });
        const mainRecoveredHub = coordinator.sentMessages.filter(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-") &&
            m.text.includes(wTask2.taskId) &&
            m.text.includes("Recovery probe green"),
        );
        expect(mainRecoveredHub).toHaveLength(1);
        expect(mainRecoveredHub[0]!.text).not.toContain("phoenix-recover-worker");

        // 2a. P2-4 (Local coordinator): reportMode="always" routine finishes Turn 1 natively
        //     BEFORE `tick`, followed immediately by `pavra_task send` -> Turn 1 report MUST be
        //     delivered to chat BEFORE Turn 2 runs!
        const rLocalAlways = "16161616-1616-4161-8161-161616161616";
        const localRoutine = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: coordinatorNetwork.id,
            projectId: projId,
            workerName: "local-rt-always",
            requestId: "p2a-r2-local-1",
            text: "Local always routine check",
            routine: true,
            routineMeta: {
              routineId: rLocalAlways,
              routineName: "Local always routine check",
              reportMode: "always",
            },
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        // Finish Turn 1 natively on coordinator WITHOUT calling tick!
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + localRoutine.taskId),
          taskKey("direct-start", localRoutine.taskId),
          "completed",
          "Local routine Turn 1 report MUST arrive first",
        );
        yield* coordinator.engine.run(personal.threadId, {
          action: "send",
          taskId: localRoutine.taskId,
          requestId: "p2a-r2-local-2",
          text: "Local routine Turn 2 follow-up",
        });
        const localTurn1Idx = coordinator.sentMessages.findIndex(
          (m) =>
            m.threadId === personal.threadId &&
            m.messageId === MessageId.make("pavra-message-result-" + localRoutine.taskId) &&
            m.text.includes('[Scheduled routine "Local always routine check" (completed)]') &&
            m.text.includes("Local routine Turn 1 report MUST arrive first"),
        );
        const localTurn2Idx = coordinator.sentMessages.findIndex((m) =>
          m.text.includes("Local routine Turn 2 follow-up"),
        );
        expect(localTurn1Idx).toBeGreaterThanOrEqual(0);
        expect(localTurn2Idx).toBeGreaterThan(localTurn1Idx);

        // 2b. P2-4 (Remote member): reportMode="always" routine finishes Turn 1 natively on Mac
        //     BEFORE `tick`, followed immediately by `pavra_task send` -> Turn 1 report MUST be
        //     delivered to chat BEFORE `directSend` launches Turn 2 on Mac!
        const rRemoteAlways = "17171717-1717-4171-8171-171717171717";
        const remoteRoutine = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: macMember.id,
            projectId: projId,
            workerName: "remote-rt-always",
            requestId: "p2a-r2-remote-1",
            text: "Remote always routine check",
            routine: true,
            routineMeta: {
              routineId: rRemoteAlways,
              routineName: "Remote always routine check",
              reportMode: "always",
            },
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        // Finish Turn 1 natively on Mac WITHOUT calling member.engine.tick or coordinator.engine.tick!
        member.setRunStatus(
          ThreadId.make("pavra-worker-" + remoteRoutine.taskId),
          taskKey("direct-start", remoteRoutine.taskId),
          "completed",
          "Remote routine Turn 1 report MUST arrive first",
        );
        let turn1DeliveredBeforeRemoteTurn2 = false;
        let sawRemoteTurn2DirectSend = false;
        onPeerDirectSend = (req) => {
          if (req.id === remoteRoutine.taskId && req.text === "Remote routine Turn 2 follow-up") {
            sawRemoteTurn2DirectSend = true;
            turn1DeliveredBeforeRemoteTurn2 = coordinator.sentMessages.some(
              (m) =>
                m.threadId === personal.threadId &&
                m.messageId === MessageId.make("pavra-message-result-" + remoteRoutine.taskId) &&
                m.text.includes('[Scheduled routine "Remote always routine check" (completed)]') &&
                m.text.includes("Remote routine Turn 1 report MUST arrive first"),
            );
          }
        };
        yield* coordinator.engine.run(personal.threadId, {
          action: "send",
          taskId: remoteRoutine.taskId,
          requestId: "p2a-r2-remote-2",
          text: "Remote routine Turn 2 follow-up",
        });
        onPeerDirectSend = null;
        expect(sawRemoteTurn2DirectSend).toBe(true);
        expect(turn1DeliveredBeforeRemoteTurn2).toBe(true);
        expect(
          member.sentMessages.some((m) => m.text.includes("Remote routine Turn 2 follow-up")),
        ).toBe(true);

        // 2c. P2-4 (Silent routine): completes Turn 1 before tick followed by `pavra_task send` ->
        //     settles Turn 1 quietly (0 chat deliveries) and still launches Turn 2 cleanly!
        const rSilentFollow = "18181818-1818-4181-8181-181818181818";
        const silentRoutine = decodeJson(
          (yield* coordinator.engine.run(personal.threadId, {
            action: "notify",
            machineId: coordinatorNetwork.id,
            projectId: projId,
            workerName: "local-rt-silent",
            requestId: "p2a-r2-silent-1",
            text: "Local silent routine check",
            routine: true,
            routineMeta: {
              routineId: rSilentFollow,
              routineName: "Local silent routine check",
              reportMode: "silent",
            },
          })).message,
        ) as { readonly taskId: string };
        yield* coordinator.engine.tick;
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + silentRoutine.taskId),
          taskKey("direct-start", silentRoutine.taskId),
          "completed",
          "Silent Turn 1 should stay quiet",
        );
        yield* coordinator.engine.run(personal.threadId, {
          action: "send",
          taskId: silentRoutine.taskId,
          requestId: "p2a-r2-silent-2",
          text: "Silent routine Turn 2 follow-up",
        });
        expect(
          coordinator.sentMessages.some(
            (m) =>
              m.threadId === personal.threadId &&
              m.messageId === MessageId.make("pavra-message-result-" + silentRoutine.taskId),
          ),
        ).toBe(false);
        expect(
          coordinator.sentMessages.some((m) => m.text.includes("Silent routine Turn 2 follow-up")),
        ).toBe(true);
      }),
    ),
);

it.effect(
  "Cross-Phase P1-2: PavraTaskEngine suppresses and prunes taskHubStore briefings matching live main or side-chat Forget exclusions (including CJK) while delivering clean side-chat briefings",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const projId = ProjectId.make("proj-coord-p12-hub");
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [projId],
          coordinatorGrantsV2: true,
        });
        const wsRoot = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-p12-hub-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [
            {
              id: projId,
              title: "CoordRepo",
              deletedAt: null,
              archivedAt: null,
              workspaceRoot: wsRoot,
            },
          ],
        });
        const personal = coordinator.personalBinding!;
        const sideExcludedMain = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
        );
        const sideExcludedSide = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
        );
        const sideClean = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}cccccccc-cccc-4ccc-8ccc-cccccccccccc`,
        );
        coordinator.registerSideChat(
          sideExcludedMain,
          ProjectId.make(`pavra-home-side-${personal.id}-aaaaaaaa`),
          { title: "BlueWhale Secret Chat" },
        );
        coordinator.registerSideChat(
          sideExcludedSide,
          ProjectId.make(`pavra-home-side-${personal.id}-bbbbbbbb`),
          { title: "Internal Ops Chat" },
        );
        coordinator.registerSideChat(
          sideClean,
          ProjectId.make(`pavra-home-side-${personal.id}-cccccccc`),
          { title: "Clean Release Chat" },
        );

        // Dispatch 3 tasks across the 3 side chats and settle all 3 while hub delivery is staged.
        const tMainExcl = decodeJson(
          (yield* coordinator.engine.run(sideExcludedMain, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: projId,
            workerName: "worker-bluewhale",
            requestId: "p12-hub-main-excl",
            text: "Audit 机密项目蓝鲸 deployment metrics",
          })).message,
        ) as { readonly taskId: string };
        const tSideExcl = decodeJson(
          (yield* coordinator.engine.run(sideExcludedSide, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: projId,
            workerName: "worker-secret-phoenix",
            requestId: "p12-hub-side-excl",
            text: "Inspect secret-phoenix-42 config",
          })).message,
        ) as { readonly taskId: string };
        const tClean = decodeJson(
          (yield* coordinator.engine.run(sideClean, {
            action: "dispatch",
            machineId: coordinatorNetwork.id,
            projectId: projId,
            workerName: "worker-clean-docs",
            requestId: "p12-hub-clean",
            text: "Check public release notes formatting",
          })).message,
        ) as { readonly taskId: string };

        yield* coordinator.engine.tick;

        // Pre-seed pending hub notices in taskHubStore for the 2 excluded tasks BEFORE recording
        // exclusions (simulating a task that completed before Forget ran) and complete all 3 workers.
        const hub = taskHubStore(coordinator.serverConfig.stateDir);
        const mainExclKey = buildHubEventKey({
          taskId: tMainExcl.taskId,
          activeRequestKey: taskKey("direct-start", tMainExcl.taskId),
          turnSeq: 0,
          event: "completed",
        });
        const sideExclKey = buildHubEventKey({
          taskId: tSideExcl.taskId,
          activeRequestKey: taskKey("direct-start", tSideExcl.taskId),
          turnSeq: 0,
          event: "completed",
        });
        yield* Effect.promise(() =>
          hub.enqueuePending(personal.id, {
            eventKey: mainExclKey,
            taskId: tMainExcl.taskId,
            originChatId: sideExcludedMain,
            originChatTitle: "BlueWhale Secret Chat",
            machineId: coordinatorNetwork.id,
            machineName: "Spark",
            workerName: "worker-bluewhale",
            title: "Audit 机密项目蓝鲸 deployment metrics",
            status: "completed",
            event: "completed",
            summary: "机密项目蓝鲸 finished audit",
            createdAt: IsoDateTime.make("2026-12-26T10:00:00.000Z"),
          }),
        );
        yield* Effect.promise(() =>
          hub.enqueuePending(personal.id, {
            eventKey: sideExclKey,
            taskId: tSideExcl.taskId,
            originChatId: sideExcludedSide,
            originChatTitle: "Internal Ops Chat",
            machineId: coordinatorNetwork.id,
            machineName: "Spark",
            workerName: "worker-secret-phoenix",
            title: "Inspect secret-phoenix-42 config",
            status: "completed",
            event: "completed",
            summary: "Checked secret-phoenix-42 settings",
            createdAt: IsoDateTime.make("2026-12-26T10:00:00.000Z"),
          }),
        );

        // Record Main Forget exclusion for CJK phrase "机密项目蓝鲸" and Side-Chat Forget exclusion
        // for "secret-phoenix-42" on sideExcludedSide.
        const memStore = memoryVersionStore(coordinator.serverConfig.stateDir);
        yield* Effect.promise(() =>
          memStore.writeExclusions({
            version: 1,
            bindingId: personal.id,
            exclusions: [
              {
                id: "19191919-1919-4191-8191-191919191919",
                scopeKey: `binding:${personal.id}`,
                contentHash: fingerprintMemoryContent("机密项目蓝鲸"),
                normalizedV2: true,
                createdAt: IsoDateTime.make("2026-12-26T10:01:00.000Z"),
              },
              {
                id: "20202020-2020-4202-8202-202020202020",
                scopeKey: `thread:${sideExcludedSide}`,
                contentHash: fingerprintMemoryContent("secret-phoenix-42"),
                normalizedV2: true,
                createdAt: IsoDateTime.make("2026-12-26T10:01:00.000Z"),
              },
            ],
          }),
        );

        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + tMainExcl.taskId),
          taskKey("direct-start", tMainExcl.taskId),
          "completed",
          "机密项目蓝鲸 finished audit",
        );
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + tSideExcl.taskId),
          taskKey("direct-start", tSideExcl.taskId),
          "completed",
          "Checked secret-phoenix-42 settings",
        );
        coordinator.setRunStatus(
          ThreadId.make("pavra-worker-" + tClean.taskId),
          taskKey("direct-start", tClean.taskId),
          "completed",
          "Release notes look clean",
        );

        yield* coordinator.engine.tick;
        yield* coordinator.engine.tick;

        const mainHubMsgs = coordinator.sentMessages.filter(
          (m) =>
            m.threadId === personal.threadId &&
            String(m.messageId).startsWith("pavra-message-hub-"),
        );
        expect(mainHubMsgs).toHaveLength(1);
        expect(mainHubMsgs[0]?.text).toContain(tClean.taskId);
        expect(mainHubMsgs[0]?.text).not.toContain("机密项目蓝鲸");
        expect(mainHubMsgs[0]?.text).not.toContain("secret-phoenix-42");

        // Both excluded pending notices MUST have been pruned cleanly from taskHubStore!
        const hubAfter = yield* Effect.promise(() => hub.read(personal.id));
        expect(hubAfter.pending.some((p) => p.taskId === tMainExcl.taskId)).toBe(false);
        expect(hubAfter.pending.some((p) => p.taskId === tSideExcl.taskId)).toBe(false);
      }),
    ),
);
