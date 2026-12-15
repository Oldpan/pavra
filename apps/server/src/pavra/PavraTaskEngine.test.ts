// oxlint-disable effecttsgo/node-builtin-import -- Verify real atomic ledger writes, inodes and v1 file compatibility on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  OrchestrationDispatchCommandError,
  OrchestratorMcpFailure,
  PAVRA_TASK_HISTORY_MAX,
  PAVRA_WORK_REPORTS_PAGE_SIZE,
  PavraTaskDetails,
  PavraTaskSummary,
  PavraWorkOverview,
  PAVRA_SIDE_CHAT_PREFIX,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type PavraTaskStatus,
  type Project,
} from "@t3tools/contracts";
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
import { ServerConfig } from "../config.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { layerEmpty as layerEmptyProviders } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraTaskEngine from "./PavraTaskEngine.ts";
import type { AgentRole, Binding } from "./assistantHome.ts";
import { parseNetwork, type PavraNetwork } from "./network.ts";
import { type Inbox, type Outbox, taskKey } from "./taskLedger.ts";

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
  );
}

interface FakeProject {
  readonly id: ProjectId;
  readonly title: string;
  deletedAt: string | null;
  archivedAt: string | null;
}

interface FakeThread {
  readonly id: ThreadId;
  projectId: ProjectId;
  title: string;
  worktreePath: string | null;
  deletedAt: DateTime.Utc | null;
  runs: OrchestrationV2Run[];
  messages: OrchestrationV2ConversationMessage[];
}

function makeFakeProject(project: FakeProject): Project {
  const now = "2026-12-13T00:00:00.000Z";
  return {
    id: project.id,
    title: project.title,
    workspaceRoot: `/tmp/${project.id}`,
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
    runtimeMode: "approval-required",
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
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: thread.deletedAt,
    createdBy: "agent",
    creationSource: "mcp",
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
  readonly projects?: readonly FakeProject[];
  readonly peerSender?: PavraTaskEngine.PavraPeerSender;
  readonly onSendToThread?: (input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly text: string;
  }) => Effect.Effect<void>;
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

  const supervisorBinding: Binding | null =
    options.supervisorBinding !== undefined
      ? options.supervisorBinding
      : options.network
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
      deletedAt: null,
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

  const assistantService = PavraAssistant.of({
    network: options.network,
    provision: Effect.void,
    features: () =>
      options.network && supervisorBinding
        ? {
            pavraMachine: {
              name: options.network.name,
              role: options.network.role,
              supervisorThreadId: supervisorBinding.threadId,
              taskProgress: true,
              ...(options.network.role === "coordinator" ? { sideChatTasks: true as const } : {}),
            },
          }
        : {},
    request: () => Effect.die("unused in PavraTaskEngine test"),
    plan: () => Effect.die("unused in PavraTaskEngine test"),
    subscribeWorkspace: () => Stream.die("unused in PavraTaskEngine test"),
    updateWorkspace: () => Effect.die("unused in PavraTaskEngine test"),
    commitPage: () => Effect.die("unused in PavraTaskEngine test"),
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
      if (!binding || (role === "personal" && options.network?.role === "member")) {
        return Effect.fail(
          new OrchestrationDispatchCommandError({
            message: "This machine has no active binding for that role.",
          }),
        );
      }
      return Effect.succeed(binding);
    },
    resolvePersonalConversation: (threadId: ThreadId) => {
      if (!personalBinding || options.network?.role === "member") {
        return Effect.fail(
          new OrchestrationDispatchCommandError({
            message: "This machine has no active personal binding.",
          }),
        );
      }
      if (threadId === personalBinding.threadId) {
        return Effect.succeed({
          binding: personalBinding,
          projectId: personalBinding.projectId,
          archived: personalArchived,
        });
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
        return Effect.fail(
          new OrchestrationDispatchCommandError({
            message: "Unknown or unavailable personal conversation.",
          }),
        );
      }
      return Effect.succeed({
        binding: personalBinding,
        projectId: side.projectId,
        archived: side.archived,
      });
    },
  });

  const projectService: Pick<ProjectService["Service"], "getById"> = {
    getById: (projectId: ProjectId) =>
      Effect.sync(() => {
        const project = projectMap.get(projectId);
        return project && project.deletedAt === null
          ? Option.some(makeFakeProject(project))
          : Option.none<Project>();
      }),
  };

  const threadService = {
    hasReceipt: (commandId: CommandId) => Effect.sync(() => receipts.has(commandId)),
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
      Effect.sync(() => {
        const thread = threadMap.get(threadId);
        return {
          runs: thread?.runs ?? [],
          messages: thread?.messages ?? [],
        };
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
          const index = thread.runs.indexOf(run);
          thread.runs[index] = { ...run, status: "cancelled" };
        }
        return { type: "interrupt_requested" as const };
      }),
  } as unknown as ThreadManagementService["Service"];

  const launchService = {
    launch: (input: {
      readonly commandId: CommandId;
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly title: string;
      readonly initialMessage?: { readonly messageId: MessageId; readonly text: string };
    }) =>
      Effect.sync(() => {
        receipts.add(input.commandId);
        const thread = ensureThread(input.threadId, input.projectId, input.title);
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

  const layer = Layer.mergeAll(
    Layer.succeed(ServerConfig, serverConfig),
    ServerSettingsService.layerTest(),
    Layer.succeed(PavraAssistant, assistantService),
    Layer.succeed(ProjectService, projectService as ProjectService["Service"]),
    Layer.succeed(ThreadManagementService, threadService),
    Layer.succeed(ThreadLaunchService, launchService),
    layerEmptyProviders,
    Layer.succeed(PavraTaskEngine.PavraPeerSender, (peer, body) => peerSender(peer, body)),
  );

  const engine = yield* PavraTaskEngine.make.pipe(Effect.provide(layer));

  return {
    engine,
    get personalBinding() {
      return personalBinding;
    },
    set personalBinding(next: Binding | null) {
      personalBinding = next;
      if (next) ensureThread(next.threadId, next.projectId, "Personal assistant");
    },
    set personalArchived(next: boolean) {
      personalArchived = next;
    },
    registerSideChat(id: ThreadId, projectId: ProjectId, opts?: { readonly archived?: boolean }) {
      const entry = { projectId, archived: opts?.archived ?? false, deleted: false };
      sideChats.set(id, entry);
      ensureThread(id, projectId, "Side chat");
      return entry;
    },
    sideChats,
    sentMessages,
    supervisorBinding,
    projects: projectMap,
    ensureThread,
    setPeerSender(next: PavraTaskEngine.PavraPeerSender) {
      peerSender = next;
    },
    writeRawLedger: (data: unknown) =>
      Effect.promise(() => NodeFSP.writeFile(ledgerPath, JSON.stringify(data), { mode: 0o600 })),
    readRawLedger: () =>
      Effect.promise(async () => decodeJson(await NodeFSP.readFile(ledgerPath, "utf8"))),
    recreateEngine: () => PavraTaskEngine.make.pipe(Effect.provide(layer)),
    ledgerInode: () => Effect.promise(async () => (await NodeFSP.stat(ledgerPath)).ino),
    setRunStatus(
      threadId: ThreadId,
      messageKey: string,
      status: OrchestrationV2Run["status"],
      replyText?: string,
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
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: now,
          updatedAt: now,
        });
      }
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
      const network = buildNetwork({
        role: "coordinator",
        name: "Spark",
        projects: [projectId],
        members: [{ name: "Mac", secretHex: "33".repeat(32) }],
      });
      const mac = network.members[0]!;
      const customSupervisorBinding: Binding = {
        version: 1,
        launched: true,
        id: "22222222-2222-4222-8222-222222222222",
        projectId: ProjectId.make("pavra-home-supervisor"),
        // Intentionally omit the pavra-supervisor- prefix to verify binding, not prefix, decides access.
        threadId: ThreadId.make("bound-supervisor-without-prefix"),
      };
      const harness = yield* makeHarness({
        network,
        supervisorBinding: customSupervisorBinding,
        projects: [{ id: projectId, title: "Alpha", deletedAt: null, archivedAt: null }],
      });
      const personal = harness.personalBinding!;
      const supervisor = harness.supervisorBinding!;
      const oldPersonal = ThreadId.make("pavra-assistant-legacy");
      const oldSupervisor = ThreadId.make("pavra-supervisor-legacy");
      const localTaskId = taskKey(network.id, personal.id, "local-1");
      const remoteTaskId = taskKey(network.id, personal.id, "remote-1");
      const unlinkedMachineId = taskKey("removed-member");
      const unlinkedTaskId = taskKey(network.id, personal.id, "unlinked-1");
      const legacyOutboxId = taskKey(network.id, "old-id", "legacy-out");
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
      const initialInbox: Inbox[] = [
        {
          id: legacyInboxId,
          text: "Old supervisor conversation task",
          status: "working",
          supervisor: oldSupervisor,
          notified: true,
          workers: [],
        },
      ];
      yield* harness.writeRawLedger({
        version: 1,
        machineId: network.id,
        inbox: initialInbox,
        outbox: initialOutbox,
      });

      // Spoofed prefixes, ordinary threads, and old conversation IDs are rejected.
      for (const unauthorized of [
        ThreadId.make("ordinary-thread"),
        ThreadId.make("pavra-assistant-impostor"),
        ThreadId.make("pavra-supervisor-impostor"),
        oldPersonal,
        oldSupervisor,
      ]) {
        const sub = yield* harness.engine
          .subscribe(unauthorized)
          .pipe(Stream.runHead, Effect.result);
        expect(Result.isFailure(sub)).toBe(true);
        if (Result.isFailure(sub)) expect(sub.failure.code).toBe("capability_denied");

        const detail = yield* harness.engine.details(unauthorized, localTaskId).pipe(Effect.result);
        expect(Result.isFailure(detail)).toBe(true);
        if (Result.isFailure(detail)) expect(detail.failure.code).toBe("capability_denied");
      }

      // Create one local task (on Spark) and one remote task (on Mac), then deliver local task & assign a worker.
      yield* harness.engine.run(personal.threadId, {
        action: "notify",
        machineId: network.id,
        requestId: "local-1",
        text: "Audit local repo\nInclude details",
      });
      yield* harness.engine.run(personal.threadId, {
        action: "notify",
        machineId: mac.id,
        requestId: "remote-1",
        text: "Build Mac release",
      });
      harness.setPeerSender((_peer, body) =>
        Effect.sync(() => {
          const parsed = decodeJson(body) as { readonly id: string };
          return encodeJson({ id: parsed.id, status: "received" });
        }),
      );
      yield* harness.engine.tick;
      yield* harness.engine.tick;
      yield* harness.engine.run(supervisor.threadId, {
        action: "assign",
        taskId: localTaskId,
        requestId: "w1",
        projectId,
        text: "Run unit checks",
      });

      const personalSnap = yield* harness.engine
        .subscribe(personal.threadId)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      expect(personalSnap.map((item) => [item.id, item.machineName])).toEqual([
        [remoteTaskId, "Mac"],
        [localTaskId, "Spark"],
        [unlinkedTaskId, null],
      ]);
      expect(personalSnap.find((item) => item.id === unlinkedTaskId)?.reportPreview).toBe(
        "Done before unlink",
      );
      expect(personalSnap.some((item) => item.id === legacyOutboxId)).toBe(false);
      expect(personalSnap.some((item) => item.id === legacyInboxId)).toBe(false);

      const supervisorSnap = yield* harness.engine
        .subscribe(supervisor.threadId)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      expect(supervisorSnap).toHaveLength(1);
      expect(supervisorSnap[0]!.id).toBe(localTaskId);
      expect(supervisorSnap[0]!.machineId).toBe(network.id);
      expect(supervisorSnap[0]!.machineName).toBe("Spark");
      expect(supervisorSnap[0]!.unreachable).toBe(false);
      expect(supervisorSnap[0]?.reportPreview).toBeUndefined();

      // Personal details never expose local worker links even when the target is this coordinator.
      const personalDetails = decodeDetails(
        yield* harness.engine.details(personal.threadId, localTaskId),
      );
      expect(personalDetails).toEqual({
        id: localTaskId,
        machineName: "Spark",
        status: "received",
        updatedAt: "1970-01-01T00:00:00.000Z",
        history: [
          { status: "pending", at: "1970-01-01T00:00:00.000Z" },
          { status: "received", at: "1970-01-01T00:00:00.000Z" },
        ],
        text: "Audit local repo\nInclude details",
        result: null,
        workers: [],
      });
      const unlinkedDetails = decodeDetails(
        yield* harness.engine.details(personal.threadId, unlinkedTaskId),
      );
      expect(unlinkedDetails).toEqual({
        id: unlinkedTaskId,
        machineName: null,
        status: "completed",
        updatedAt: null,
        text: "Check removed machine",
        result: "Done before unlink",
        workers: [],
      });
      expect("history" in unlinkedDetails).toBe(false);
      // Supervisor details expose started authorized local worker links.
      const supervisorDetails = decodeDetails(
        yield* harness.engine.details(supervisor.threadId, localTaskId),
      );
      expect(supervisorDetails.machineName).toBe("Spark");
      expect(supervisorDetails.status).toBe("working");
      expect(supervisorDetails.history).toEqual([
        { status: "received", at: "1970-01-01T00:00:00.000Z" },
        { status: "working", at: "1970-01-01T00:00:00.000Z" },
      ]);
      expect(supervisorDetails.text).toBe("Audit local repo\nInclude details");
      expect(supervisorDetails.workers).toHaveLength(1);
      expect(supervisorDetails.workers[0]!.threadId).toBe(
        ThreadId.make("pavra-worker-" + taskKey(localTaskId, "w1")),
      );

      // Cross-role and legacy task detail lookups fail.
      expect(
        yield* Effect.isFailure(harness.engine.details(supervisor.threadId, remoteTaskId)),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(harness.engine.details(personal.threadId, legacyOutboxId)),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(harness.engine.details(supervisor.threadId, legacyInboxId)),
      ).toBe(true);

      // Member host rejects personal threads even with pavra-assistant- prefix.
      const memberNet = buildNetwork({
        role: "member",
        name: "Mac",
        secretHex: "33".repeat(32),
        coordinatorDigest: "44".repeat(32),
      });
      const memberHarness = yield* makeHarness({
        network: memberNet,
        personalBinding: personal,
      });
      const memberPersonalSub = yield* memberHarness.engine
        .subscribe(personal.threadId)
        .pipe(Stream.runHead, Effect.result);
      expect(Result.isFailure(memberPersonalSub)).toBe(true);
      if (Result.isFailure(memberPersonalSub)) {
        expect(memberPersonalSub.failure.code).toBe("capability_denied");
      }
      const memberSupervisorSub = yield* memberHarness.engine
        .subscribe(memberHarness.supervisorBinding!.threadId)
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
        role: "coordinator",
        name: "Spark",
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
  "prevents multi-worker status oscillation and handles non-approval supervisor waiting cleanly",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const projectId = ProjectId.make("proj-multi");
        const network = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [projectId],
        });
        const harness = yield* makeHarness({
          network,
          projects: [{ id: projectId, title: "Multi", deletedAt: null, archivedAt: null }],
        });
        const personal = harness.personalBinding!;
        const supervisor = harness.supervisorBinding!;
        const supSub = yield* startSubscriber(harness.engine, supervisor.threadId);
        expect(supSub.initial).toEqual([]);

        yield* harness.engine.run(personal.threadId, {
          action: "notify",
          machineId: network.id,
          requestId: "multi-1",
          text: "Coordinate two workers",
        });
        const taskId = taskKey(network.id, personal.id, "multi-1");
        yield* harness.engine.tick;
        const receivedSnap = yield* supSub.take;
        expect(receivedSnap[0]!.status).toBe("received");

        // Notify supervisor (notified=true, same status) -> no duplicate snapshot.
        yield* harness.engine.tick;
        expect(yield* supSub.pending).toBe(0);

        yield* harness.engine.run(supervisor.threadId, {
          action: "assign",
          taskId,
          requestId: "w1",
          projectId,
          text: "Worker 1",
        });
        const w1Req = taskKey(taskId, "w1");
        const w1Thread = ThreadId.make("pavra-worker-" + w1Req);
        const workingSnap = yield* supSub.take;
        expect(workingSnap[0]!.status).toBe("working");

        yield* harness.engine.run(supervisor.threadId, {
          action: "assign",
          taskId,
          requestId: "w2",
          projectId,
          text: "Worker 2",
        });
        const w2Req = taskKey(taskId, "w2");
        const w2Thread = ThreadId.make("pavra-worker-" + w2Req);
        // Assigning w2 while status is still working keeps updatedAt moving once on the same tick only if timestamp changed.
        if ((yield* supSub.pending) > 0) yield* supSub.take;

        // Put w1 into waiting while w2 stays running -> must settle to waiting once without oscillating.
        harness.setRunStatus(w1Thread, w1Req, "waiting");
        harness.setRunStatus(w2Thread, w2Req, "running");
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        const waitingSnap = yield* supSub.take;
        expect(waitingSnap[0]!.status).toBe("waiting");
        const stableInode = yield* harness.ledgerInode();

        // Repeated ticks must not oscillate waiting <-> working or rewrite disk.
        for (let i = 0; i < 3; i += 1) {
          yield* TestClock.adjust(Duration.seconds(4));
          yield* harness.engine.tick;
        }
        expect(yield* harness.ledgerInode()).toBe(stableInode);
        expect(yield* supSub.pending).toBe(0);

        // Assigning a third worker while w1 is still waiting keeps status at waiting (no flicker).
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.run(supervisor.threadId, {
          action: "assign",
          taskId,
          requestId: "w3",
          projectId,
          text: "Worker 3",
        });
        const w3Req = taskKey(taskId, "w3");
        const w3Thread = ThreadId.make("pavra-worker-" + w3Req);
        const afterAssignWhileWaiting = yield* supSub.take;
        expect(afterAssignWhileWaiting[0]!.status).toBe("waiting");
        const afterW3Inode = yield* harness.ledgerInode();
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        expect(yield* harness.ledgerInode()).toBe(afterW3Inode);
        expect(yield* supSub.pending).toBe(0);

        // When w1 resumes running, status transitions cleanly back to working.
        harness.setRunStatus(w1Thread, w1Req, "running");
        harness.setRunStatus(w3Thread, w3Req, "completed", "Worker 3 done");
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        harness.setRunStatus(supervisor.threadId, "worker-result-" + w3Req, "completed");
        const resumedSnap = yield* supSub.take;
        expect(resumedSnap[0]!.status).toBe("working");

        // Out-of-order return: w2 finishes first and its supervisor run completes; w1 finishes second and its supervisor run is still running.
        harness.setRunStatus(w2Thread, w2Req, "completed", "Worker 2 done");
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        harness.setRunStatus(supervisor.threadId, "worker-result-" + w2Req, "completed");

        harness.setRunStatus(w1Thread, w1Req, "completed", "Worker 1 done");
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        // Supervisor run for w1's return is still running -> task must stay working, not flip prematurely to waiting.
        expect(yield* supSub.pending).toBe(0);

        // Once w1's supervisor turn completes without calling report (e.g. awaiting user follow-up, not approval), status becomes waiting.
        harness.setRunStatus(supervisor.threadId, "worker-result-" + w1Req, "completed");
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        const followUpWaiting = yield* supSub.take;
        expect(followUpWaiting[0]!.status).toBe("waiting");
        const waitingInode = yield* harness.ledgerInode();

        // Next idle tick does not rewrite disk or emit duplicates.
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        expect(yield* harness.ledgerInode()).toBe(waitingInode);
        expect(yield* supSub.pending).toBe(0);

        // If the supervisor run resumes active work, task recovers from waiting -> working.
        harness.setRunStatus(supervisor.threadId, "worker-result-" + w1Req, "running");
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.tick;
        const backToWorking = yield* supSub.take;
        expect(backToWorking[0]!.status).toBe("working");

        // Reporting completes the task.
        yield* TestClock.adjust(Duration.seconds(4));
        yield* harness.engine.run(supervisor.threadId, {
          action: "report",
          taskId,
          text: "Combined summary",
        });
        const doneSnap = yield* supSub.take;
        expect(doneSnap[0]!.status).toBe("completed");
        expect(doneSnap[0]!.history?.map((entry) => entry.status)).toEqual([
          "received",
          "working",
          "waiting",
          "working",
          "waiting",
          "working",
          "completed",
        ]);
        const supDetails = yield* harness.engine.details(supervisor.threadId, taskId);
        expect(supDetails.result).toBe("Combined summary");
        expect(supDetails.history).toEqual(doneSnap[0]!.history);
        yield* supSub.stop;
      }),
    ),
);

it.effect(
  "delivers real-time updates without dropping events in the snapshot-subscribe window and closes revoked streams",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const network = buildNetwork({
          role: "coordinator",
          name: "Spark",
          members: [{ name: "Mac", secretHex: "33".repeat(32) }],
        });
        const mac = network.members[0]!;
        const enterTell = yield* Deferred.make<void>();
        const releaseTell = yield* Deferred.make<void>();
        let gateNextTell = false;

        const harness = yield* makeHarness({
          network,
          onSendToThread: () =>
            gateNextTell
              ? Deferred.succeed(enterTell, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseTell)),
                )
              : Effect.void,
        });
        const personal = harness.personalBinding!;
        const supervisor = harness.supervisorBinding!;

        // Hold the engine lock inside advance (during native.tell) while subscribe registers its PubSub subscription and waits on the lock.
        yield* harness.engine.run(personal.threadId, {
          action: "notify",
          machineId: network.id,
          requestId: "window-1",
          text: "Window race test",
        });
        const windowTaskId = taskKey(network.id, personal.id, "window-1");
        yield* harness.engine.tick;

        gateNextTell = true;
        const blockedTick = yield* Effect.forkChild(harness.engine.tick);
        yield* Deferred.await(enterTell);

        // Start subscribing while the lock is held; queue a real change immediately after releasing the lock.
        const supSubFiber = yield* Effect.forkChild(
          startSubscriber(harness.engine, supervisor.threadId),
        );
        yield* Deferred.succeed(releaseTell, undefined);
        yield* Fiber.join(blockedTick);
        const supSub = yield* Fiber.join(supSubFiber);
        expect(supSub.initial.map((item) => [item.id, item.status])).toEqual([
          [windowTaskId, "received"],
        ]);
        expect(yield* supSub.pending).toBe(0);

        // Back-to-back mutations on the personal stream arrive in exact order without waiting for tick.
        const personalSub = yield* startSubscriber(harness.engine, personal.threadId);
        expect(personalSub.initial.map((item) => item.id)).toEqual([windowTaskId]);
        yield* TestClock.adjust(Duration.seconds(1));
        yield* harness.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "burst-1",
          text: "Burst task",
        });
        const burstId = taskKey(network.id, personal.id, "burst-1");
        yield* TestClock.adjust(Duration.seconds(1));
        yield* harness.engine.run(personal.threadId, { action: "cancel", taskId: burstId });
        const afterNotify = yield* personalSub.take;
        const afterCancel = yield* personalSub.take;
        expect(afterNotify.find((item) => item.id === burstId)?.status).toBe("pending");
        expect(afterCancel.find((item) => item.id === burstId)?.status).toBe("cancelled");

        // Rotating the personal binding terminates the old subscriber with a typed error on the next change.
        const rotatedBinding: Binding = {
          ...personal,
          threadId: ThreadId.make("pavra-assistant-rotated"),
        };
        harness.personalBinding = rotatedBinding;
        yield* harness.engine.run(rotatedBinding.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "burst-1",
          text: "New conversation task",
        });
        // Old personal subscriber does not see new conversation's task (summaries unchanged for old threadId).
        expect(yield* personalSub.pending).toBe(0);
        // Trigger a change on the old conversation's task (windowTaskId) -> old stream fails with capability_denied.
        yield* harness.engine.run(supervisor.threadId, {
          action: "report",
          taskId: windowTaskId,
          text: "Completed after rotation",
        });
        yield* harness.engine.tick;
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
        const projectId = ProjectId.make("proj-local-auth");
        const network = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [projectId],
          members: [{ name: "Mac", secretHex: "33".repeat(32) }],
        });
        const mac = network.members[0]!;
        const harness = yield* makeHarness({
          network,
          projects: [{ id: projectId, title: "Local Auth", deletedAt: null, archivedAt: null }],
        });
        const personal = harness.personalBinding!;
        const supervisor = harness.supervisorBinding!;
        const sideA = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
        );
        const sideB = ThreadId.make(
          `${PAVRA_SIDE_CHAT_PREFIX}bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
        );
        const sideAProject = ProjectId.make(`pavra-home-side-${personal.id}-aaaaaaaa`);
        const sideBProject = ProjectId.make(`pavra-home-side-${personal.id}-bbbbbbbb`);
        harness.registerSideChat(sideA, sideAProject);
        harness.registerSideChat(sideB, sideBProject);

        const mainSub = yield* startSubscriber(harness.engine, personal.threadId);
        const sideASub = yield* startSubscriber(harness.engine, sideA);
        const sideBSub = yield* startSubscriber(harness.engine, sideB);

        // Main chat and two side chats all use the same requestId without collision or existence leak.
        yield* harness.engine.run(personal.threadId, {
          action: "notify",
          machineId: mac.id,
          requestId: "shared-req",
          text: "Main chat work",
        });
        yield* harness.engine.run(sideA, {
          action: "notify",
          machineId: network.id,
          requestId: "shared-req",
          text: "Side A local work",
        });
        yield* harness.engine.run(sideB, {
          action: "notify",
          machineId: mac.id,
          requestId: "shared-req",
          text: "Side B remote work",
        });

        const mainTaskId = taskKey(network.id, personal.id, "shared-req");
        const sideATaskId = taskKey(network.id, personal.id, sideA, "shared-req");
        const sideBTaskId = taskKey(network.id, personal.id, sideB, "shared-req");
        expect(new Set([mainTaskId, sideATaskId, sideBTaskId]).size).toBe(3);

        // Duplicate retry with same requestId/machine/text on sideA deduplicates; conflicting body fails.
        const retryRes = yield* harness.engine.run(sideA, {
          action: "notify",
          machineId: network.id,
          requestId: "shared-req",
          text: "Side A local work",
        });
        expect(decodeJson(retryRes.message)).toMatchObject({ taskId: sideATaskId });
        expect(
          yield* Effect.isFailure(
            harness.engine.run(sideA, {
              action: "notify",
              machineId: network.id,
              requestId: "shared-req",
              text: "Different side A work",
            }),
          ),
        ).toBe(true);

        // Side chats can dispatch remote tasks too; verify peer payload contains only id, action and text.
        yield* harness.engine.run(sideA, {
          action: "notify",
          machineId: mac.id,
          requestId: "side-a-remote",
          text: "Build Mac artifact",
        });
        const sideARemoteId = taskKey(network.id, personal.id, sideA, "side-a-remote");

        // Each subscriber sees strictly its own tasks.
        expect((yield* mainSub.take).map((item) => item.id)).toEqual([mainTaskId]);
        expect((yield* sideASub.take).map((item) => item.id)).toEqual([sideATaskId]);
        expect((yield* sideASub.take).map((item) => item.id)).toEqual([sideARemoteId, sideATaskId]);
        expect((yield* sideBSub.take).map((item) => item.id)).toEqual([sideBTaskId]);
        expect(yield* mainSub.pending).toBe(0);
        expect(yield* sideBSub.pending).toBe(0);

        // Main chat and sideB cannot view status, details, or cancel sideA's tasks; sideA cannot access theirs or use supervisor actions.
        for (const [caller, foreignTask] of [
          [personal.threadId, sideATaskId],
          [personal.threadId, sideARemoteId],
          [sideB, sideATaskId],
          [sideB, mainTaskId],
          [sideA, mainTaskId],
          [sideA, sideBTaskId],
        ] as const) {
          expect(
            yield* Effect.isFailure(
              harness.engine.run(caller, { action: "status", taskId: foreignTask }),
            ),
          ).toBe(true);
          expect(
            yield* Effect.isFailure(
              harness.engine.run(caller, { action: "cancel", taskId: foreignTask }),
            ),
          ).toBe(true);
          expect(yield* Effect.isFailure(harness.engine.details(caller, foreignTask))).toBe(true);
        }
        expect(yield* Effect.isFailure(harness.engine.run(sideA, { action: "projects" }))).toBe(
          true,
        );
        expect(
          yield* Effect.isFailure(
            harness.engine.run(sideA, {
              action: "assign",
              taskId: sideATaskId,
              projectId,
              requestId: "w1",
              text: "Unauthorized assign",
            }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            harness.engine.run(sideA, {
              action: "report",
              taskId: sideATaskId,
              text: "Unauthorized report",
            }),
          ),
        ).toBe(true);

        // Pre-attempt cancel from sideB stops immediately without affecting sideA or main.
        yield* harness.engine.run(sideB, { action: "cancel", taskId: sideBTaskId });
        expect((yield* sideBSub.take).find((item) => item.id === sideBTaskId)?.status).toBe(
          "cancelled",
        );

        const peerBodies: Array<Record<string, unknown>> = [];
        let remoteDone = false;
        harness.setPeerSender((_peer, body) =>
          Effect.sync(() => {
            const parsed = decodeJson(body) as Record<string, unknown>;
            peerBodies.push(parsed);
            if (parsed.id === sideARemoteId && remoteDone) {
              return encodeJson({ id: parsed.id, status: "completed", result: "Mac build ready" });
            }
            return encodeJson({ id: parsed.id, status: "working" });
          }),
        );

        // Tick delivers sideA local task to supervisor and sends sideA remote task to Mac.
        yield* harness.engine.tick;
        yield* harness.engine.tick;
        const sideAPeerNotify = peerBodies.find(
          (body) => body.id === sideARemoteId && body.action === "notify",
        );
        expect(sideAPeerNotify).toEqual({
          id: sideARemoteId,
          action: "notify",
          text: "Build Mac artifact",
        });

        // Local supervisor assigns work in its authorized project, and sideA details never expose local worker links.
        yield* harness.engine.run(supervisor.threadId, {
          action: "assign",
          taskId: sideATaskId,
          projectId,
          requestId: "w-local",
          text: "Check local tests",
        });
        expect(decodeDetails(yield* harness.engine.details(sideA, sideATaskId)).workers).toEqual(
          [],
        );
        const workerReq = taskKey(sideATaskId, "w-local");
        const workerThread = ThreadId.make("pavra-worker-" + workerReq);
        harness.setRunStatus(workerThread, workerReq, "completed", "Tests green");
        yield* harness.engine.tick;
        yield* harness.engine.run(supervisor.threadId, {
          action: "report",
          taskId: sideATaskId,
          text: "Local checks succeeded",
        });
        remoteDone = true;
        yield* harness.engine.tick;
        yield* harness.engine.tick;

        // Reports for sideA's tasks go ONLY to sideA with sideA's projectId; main chat receives neither.
        const sideAReports = harness.sentMessages.filter(
          (msg) =>
            msg.messageId === MessageId.make("pavra-message-result-" + sideATaskId) ||
            msg.messageId === MessageId.make("pavra-message-result-" + sideARemoteId),
        );
        expect(sideAReports).toHaveLength(2);
        expect(sideAReports.every((msg) => msg.threadId === sideA)).toBe(true);
        expect(sideAReports.every((msg) => msg.projectId === sideAProject)).toBe(true);
        expect(harness.sentMessages.some((msg) => msg.threadId === personal.threadId)).toBe(false);
        expect(
          harness.sentMessages.some(
            (msg) =>
              msg.threadId === sideB &&
              msg.messageId !== MessageId.make("pavra-message-result-" + sideBTaskId),
          ),
        ).toBe(false);

        expect((yield* harness.engine.details(sideA, sideATaskId)).result).toBe(
          "Local checks succeeded",
        );
        expect((yield* harness.engine.details(sideA, sideARemoteId)).result).toBe(
          "Mac build ready",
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

        // Restoring archivedSide recovers pending report delivery to archivedSide (with its projectId) and re-enables notify.
        archivedEntry.archived = false;
        yield* harness.engine.tick;
        const delivered = harness.sentMessages.filter(
          (msg) => msg.messageId === MessageId.make("pavra-message-result-" + archivedReportId),
        );
        expect(delivered).toHaveLength(1);
        expect(delivered[0]?.threadId).toBe(archivedSide);
        expect(delivered[0]?.projectId).toBe(archivedSideProject);
        // Main chat and deletedSide still received zero deliveries.
        expect(harness.sentMessages.some((msg) => msg.threadId === personal.threadId)).toBe(false);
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
          projects: [{ id: projectId, title: "Mac App", deletedAt: null, archivedAt: null }],
        });
        const personal = coordinator.personalBinding!;
        const localSupervisor = coordinator.supervisorBinding!;
        const memberSupervisor = member.supervisorBinding!;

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

        // Retry succeeds at T=5s -> member preserves original T=2s received entry, coordinator records received at T=5s.
        transportMode = "live";
        yield* TestClock.adjust(Duration.seconds(3));
        yield* coordinator.engine.tick;
        const receivedSnap = yield* sub.take;
        expect(receivedSnap[0]!.status).toBe("received");
        expect(receivedSnap[0]!.unreachable).toBe(false);
        expect(receivedSnap[0]!.history).toEqual([
          { status: "pending", at: t0 },
          { status: "received", at: "1970-01-01T00:00:05.000Z" },
        ]);

        // Notify supervisor and assign the same worker twice (retry) -> single working entry on member.
        yield* member.engine.tick;
        yield* TestClock.adjust(Duration.seconds(5));
        yield* member.engine.run(memberSupervisor.threadId, {
          action: "assign",
          taskId: retryTaskId,
          projectId,
          requestId: "w-retry",
          text: "Inspect logs",
        });
        yield* TestClock.adjust(Duration.seconds(2));
        yield* member.engine.run(memberSupervisor.threadId, {
          action: "assign",
          taskId: retryTaskId,
          projectId,
          requestId: "w-retry",
          text: "Inspect logs",
        });
        const memberDetails = decodeDetails(
          yield* member.engine.details(memberSupervisor.threadId, retryTaskId),
        );
        expect(memberDetails.history).toEqual([
          { status: "received", at: "1970-01-01T00:00:02.000Z" },
          { status: "working", at: "1970-01-01T00:00:10.000Z" },
        ]);

        // Coordinator syncs working at T=12s, then disconnects and cancels while offline.
        yield* coordinator.engine.tick;
        const workingSnap = yield* sub.take;
        expect(workingSnap[0]!.status).toBe("working");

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

        // Reconnect: member enters cancelling on first cancel request (no duplicate on coordinator), then confirms cancelled.
        transportMode = "live";
        yield* TestClock.adjust(Duration.seconds(4));
        yield* coordinator.engine.tick;
        const reconnectedCancelling = yield* sub.take;
        expect(reconnectedCancelling[0]!.status).toBe("cancelling");
        expect(reconnectedCancelling[0]!.unreachable).toBe(false);

        // First member tick interrupts active runs while staying cancelling; second tick settles to cancelled.
        yield* TestClock.adjust(Duration.seconds(4));
        yield* member.engine.tick;
        yield* member.engine.tick;
        const memberCancelledDetails = decodeDetails(
          yield* member.engine.details(memberSupervisor.threadId, retryTaskId),
        );
        expect(memberCancelledDetails.history).toEqual([
          { status: "received", at: "1970-01-01T00:00:02.000Z" },
          { status: "working", at: "1970-01-01T00:00:10.000Z" },
          { status: "cancelling", at: "1970-01-01T00:00:28.000Z" },
          { status: "cancelled", at: "1970-01-01T00:00:32.000Z" },
        ]);
        yield* coordinator.engine.tick;
        const cancelledSnap = yield* sub.take;
        expect(cancelledSnap[0]!.history).toEqual([
          { status: "pending", at: t0 },
          { status: "received", at: "1970-01-01T00:00:05.000Z" },
          { status: "working", at: "1970-01-01T00:00:12.000Z" },
          { status: "cancelling", at: "1970-01-01T00:00:20.000Z" },
          { status: "cancelled", at: "1970-01-01T00:00:32.000Z" },
        ]);

        // Cancel arriving at member before delivery records one cancelled entry; duplicate cancel and late notify leave it unchanged.
        const unknownTaskId = taskKey("cancel-before-delivery");
        yield* TestClock.adjust(Duration.seconds(3));
        yield* member.engine.receive(encodeJson({ id: unknownTaskId, action: "cancel" }));
        yield* TestClock.adjust(Duration.seconds(3));
        yield* member.engine.receive(encodeJson({ id: unknownTaskId, action: "cancel" }));
        yield* member.engine.receive(
          encodeJson({ id: unknownTaskId, action: "notify", text: "Late notify" }),
        );
        const preCancelledMember = decodeDetails(
          yield* member.engine.details(memberSupervisor.threadId, unknownTaskId),
        );
        expect(preCancelledMember.history).toEqual([
          { status: "cancelled", at: "1970-01-01T00:00:35.000Z" },
        ]);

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

        yield* TestClock.adjust(Duration.seconds(5));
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
        expect(evictedDetails.machineName).toBe("Mac");
        expect(evictedDetails.status).toBe("completed");
        expect(evictedDetails.updatedAt).toBe(evictedDetails.history?.at(-1)?.at);
        expect(evictedDetails.history?.map((entry) => entry.status)).toEqual([
          "pending",
          "completed",
        ]);
        expect(evictedDetails.result).toBe("Report 0");
        expect(evictedDetails.workers).toEqual([]);

        // Unauthorized callers (main chat, other side chat, supervisor, impostor) cannot read evicted task details.
        for (const unauthorized of [
          personal.threadId,
          sideB,
          localSupervisor.threadId,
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
        const localProject = ProjectId.make("proj-local-secret");
        const macSecret = "44".repeat(32);
        const miniSecret = "55".repeat(32);
        const coordinatorNetwork = buildNetwork({
          role: "coordinator",
          name: "Spark",
          projects: [localProject],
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
          coordinatorDigest: coordinatorNetwork.id,
        });

        const coordinator = yield* makeHarness({
          network: coordinatorNetwork,
          projects: [{ id: localProject, title: "Secret Repo", deletedAt: null, archivedAt: null }],
        });
        const member = yield* makeHarness({ network: memberNetwork });
        const personal = coordinator.personalBinding!;
        const supervisor = coordinator.supervisorBinding!;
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
          member.engine.overview({ threadId: member.supervisorBinding!.threadId }),
          member.engine.overview({ threadId: personal.threadId }),
          coordinator.engine.overview({ threadId: supervisor.threadId }),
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
        let macMode: "working" | "offline" | "completed" = "working";
        coordinator.setPeerSender((peer, body) =>
          Effect.gen(function* () {
            peerCalls += 1;
            const req = decodeJson(body) as { readonly id: string };
            if (peer.id === mini.id || macMode === "offline") {
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Supervisor offline.",
              });
            }
            return encodeJson({
              id: req.id,
              status: macMode,
              ...(macMode === "completed"
                ? { result: "Mac build ready\nDetailed private log output" }
                : {}),
            });
          }),
        );

        // Fresh coordinator: overview triggers zero network calls and reports local + unknown members with zero secrets.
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
          localProject,
        ]) {
          expect(initialJson).not.toContain(secret);
        }

        // Queue tasks to local Spark, Mac, and Mini: before tick, no remote machine has been contacted yet.
        yield* coordinator.engine.run(personal.threadId, {
          action: "notify",
          machineId: coordinatorNetwork.id,
          requestId: "local-work",
          text: "Audit local repo\nPrivate local details",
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
        const localTaskId = taskKey(coordinatorNetwork.id, personal.id, "local-work");
        const macTaskId = taskKey(coordinatorNetwork.id, personal.id, "mac-work");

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

        // T1: Mac succeeds (working), Mini fails before any success, local Spark accepts locally.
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

        // Complete local Spark task via local supervisor with a worker thread so we can verify worker redaction.
        yield* coordinator.engine.tick;
        yield* coordinator.engine.run(supervisor.threadId, {
          action: "assign",
          taskId: localTaskId,
          projectId: localProject,
          requestId: "w-local",
          text: "Inspect local workspace",
        });
        const localWorkerId = ThreadId.make("pavra-worker-" + taskKey(localTaskId, "w-local"));
        coordinator.setRunStatus(
          localWorkerId,
          taskKey(localTaskId, "w-local"),
          "completed",
          "Worker raw log",
        );
        yield* coordinator.engine.tick;
        yield* coordinator.engine.run(supervisor.threadId, {
          action: "report",
          taskId: localTaskId,
          text: "Local audit clean\nFull private supervisor report",
        });
        yield* TestClock.adjust(Duration.seconds(5));
        yield* coordinator.engine.tick;
        const tLocalSync = "1970-01-01T00:00:15.000Z";
        // Drain pending subscription batches before steady-state poll check.
        while ((yield* mainSub.pending) > 0) {
          yield* mainSub.take;
        }
        // Also deliver the local terminal report so only Mac (working) and Mini (offline) remain active.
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
        expect(afterT2.reports[0]!.id).toBe(localTaskId);
        expect(afterT2.reports[0]!.reportPreview).toBe("Local audit clean");
        expect(afterT2.reports[0]!.updatedAt).toBe(tLocalSync);
        expect("text" in afterT2.reports[0]!).toBe(false);
        expect("result" in afterT2.reports[0]!).toBe(false);
        expect("workers" in afterT2.reports[0]!).toBe(false);
        expect(JSON.stringify(afterT2)).not.toContain(localWorkerId);
        expect(JSON.stringify(afterT2)).not.toContain("Full private supervisor report");

        // T3: Mac disconnects -> state becomes unreachable while preserving T2 as lastContactAt.
        macMode = "offline";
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

        // T4: Mac recovers and completes -> state returns to contacted at T4 and report appears newest first.
        macMode = "completed";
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
        expect(afterRecover.reports.map((item) => item.id)).toEqual([macTaskId, localTaskId]);
        expect(afterRecover.reports[0]!.reportPreview).toBe("Mac build ready");
        expect(JSON.stringify(afterRecover)).not.toContain("Detailed private log output");

        // T5: local delivery tick for completed Mac task does not contact Mac or advance Mac's lastContactAt.
        const peerCallsBeforeDelivery = peerCalls;
        yield* TestClock.adjust(Duration.seconds(5));
        yield* coordinator.engine.tick;
        // Only Mini's still-pending task calls peerSender (1 call); Mac is already terminal and delivered locally.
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

        // Details remains the on-demand path for full request/report and never exposes local workers to personal chats.
        const localDetails = decodeDetails(
          yield* coordinator.engine.details(personal.threadId, localTaskId),
        );
        expect(localDetails.result).toBe("Local audit clean\nFull private supervisor report");
        expect(localDetails.workers).toEqual([]);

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
        expect(archivedMain.reports.map((item) => item.id)).toEqual([macTaskId, localTaskId]);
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
        expect(afterRestart.reports.map((item) => item.id)).toEqual([macTaskId, localTaskId]);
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
        const supervisor = harness.supervisorBinding!;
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

        // Owner can still fetch full details of an evicted page-3 v1 report on demand; others cannot.
        const oldestDetails = decodeDetails(yield* harness.engine.details(sideA, oldest.id));
        expect(oldestDetails.result).toBe("Legacy summary 0\nFull private output 0");
        expect(oldestDetails.workers).toEqual([]);
        for (const foreignCaller of [personal.threadId, sideB, supervisor.threadId]) {
          expect(yield* Effect.isFailure(harness.engine.details(foreignCaller, oldest.id))).toBe(
            true,
          );
        }

        // Cross-chat, legacy-chat, non-report, unknown, and empty cursors are all rejected with invalid_request.
        for (const badQuery of [
          { threadId: personal.threadId, beforeTaskId: page1.nextBeforeTaskId! },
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
        expect(newMainOverview.reports).toEqual([]);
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
