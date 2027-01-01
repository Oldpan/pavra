// oxlint-disable effecttsgo/node-builtin-import -- Verify real atomic workspace files, links, permissions and binding isolation on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "@effect/vitest";
import {
  CommandId,
  IsoDateTime,
  MessageId,
  RunId,
  TurnItemId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  PAVRA_ASSISTANT_PROJECT_PREFIX,
  PavraAssistantSnapshot,
} from "@t3tools/contracts/pavraAssistant";
import type { PavraJournal, PavraJournalChange } from "@t3tools/contracts/pavraJournal";
import {
  PAVRA_SIDE_CHAT_PREFIX,
  PavraWorkspace,
  type PavraWorkspaceUpdate,
} from "@t3tools/contracts/pavraWorkspace";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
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
import {
  ThreadLaunchService,
  type ThreadLaunchInput,
} from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as CommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import { ProjectService } from "../project/ProjectService.ts";
import {
  ProviderRegistry,
  layerEmpty as layerEmptyProviders,
} from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as PavraAssistant from "./PavraAssistant.ts";
import * as PavraTaskEngine from "./PavraTaskEngine.ts";
import * as PavraJournalService from "./PavraJournalService.ts";
import { JournalWriter } from "./JournalWriter.ts";
import { TopicNewsFetch } from "./topicNews.ts";
import { conversationFile, pageFile, sharedFile } from "./journalStore.ts";
import { assistantWorkspaceStore } from "./assistantWorkspace.ts";
import { chatHubStore } from "./chatHubStore.ts";
import { memoryVersionStore } from "./memoryVersioning.ts";
import { taskLedger } from "./taskLedger.ts";
import {
  assistantHome,
  newBinding,
  workspacePaths,
  sideChatHome,
  sideChatProjectId,
} from "./assistantHome.ts";
import { assistantTurnContext } from "./turnContext.ts";

const decodeWorkspace = Schema.decodeUnknownSync(PavraWorkspace);
const isDispatchError = Schema.is(OrchestrationDispatchCommandError);

const tempRoots: string[] = [];
async function makeTempStateDir(): Promise<string> {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-workspace-"));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((root) => NodeFSP.rm(root, { recursive: true, force: true })),
  );
});

const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";
const UUID_3 = "33333333-3333-4333-8333-333333333333";
const UUID_4 = "44444444-4444-4444-8444-444444444444";
const UUID_5 = "55555555-5555-4555-8555-555555555555";
const TASK_ID = "a".repeat(64);

interface FakeProjectRecord {
  id: ProjectId;
  title: string;
  workspaceRoot: string;
  archivedAt: string | null;
  deletedAt: string | null;
}

interface FakeThreadRecord {
  id: ThreadId;
  projectId: ProjectId;
  title: string;
  modelSelection: ModelSelection;
  runtimeMode: OrchestrationV2ThreadShell["runtimeMode"];
  interactionMode: OrchestrationV2ThreadShell["interactionMode"];
  worktreePath: string | null;
  archivedAt: DateTime.Utc | null;
  deletedAt: DateTime.Utc | null;
  timeline?: readonly OrchestrationV2ProjectedTurnItem[];
  latestVisibleMessage?: OrchestrationV2ThreadShell["latestVisibleMessage"];
}

function toProject(record: FakeProjectRecord): Project {
  const now = "2026-12-13T00:00:00.000Z";
  return {
    id: record.id,
    title: record.title,
    workspaceRoot: record.workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: now,
    updatedAt: now,
    archivedAt: record.archivedAt,
    deletedAt: record.deletedAt,
  };
}

function toThreadShell(record: FakeThreadRecord): OrchestrationV2ThreadShell {
  const now = DateTime.makeUnsafe("2026-12-13T00:00:00.000Z");
  return {
    id: record.id,
    projectId: record.projectId,
    title: record.title,
    providerInstanceId: record.modelSelection.instanceId,
    modelSelection: record.modelSelection,
    runtimeMode: record.runtimeMode,
    interactionMode: record.interactionMode,
    branch: null,
    worktreePath: record.worktreePath,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: record.id,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: record.timeline?.at(-1)?.item.runId ?? null,
    latestRunCompletedAt: record.timeline?.at(-1)?.item.completedAt ?? null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: record.latestVisibleMessage ?? null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: record.archivedAt,
    settledOverride: null,
    settledAt: null,
    deletedAt: record.deletedAt,
    createdBy: "user",
    creationSource: "server",
  };
}

interface HarnessOptions {
  readonly stateDir: string;
  readonly networkRole?: "coordinator" | "member";
  readonly pavraAssistantModel?: ModelSelection | null;
  readonly providers?: readonly ServerProvider[];
  readonly onLaunch?: (input: ThreadLaunchInput) => Effect.Effect<void>;
  readonly allowSendToThread?: boolean;
  readonly failSendToThread?: () => boolean;
}

function makeTestProvider(
  instanceId: string,
  driver: "codex" | "claudeAgent" | "antigravity" | "opencode",
  modelSlug: string,
  options?: {
    readonly enabled?: boolean;
    readonly installed?: boolean;
    readonly status?: "ready" | "warning" | "error";
    readonly authStatus?: "authenticated" | "unauthenticated";
  },
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: options?.enabled ?? true,
    installed: options?.installed ?? true,
    version: "1.0.0",
    status: options?.status ?? "ready",
    auth: { status: options?.authStatus ?? "authenticated" },
    checkedAt: "2026-12-25T00:00:00.000Z",
    models: [
      {
        slug: modelSlug,
        name: modelSlug,
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  } as unknown as ServerProvider;
}

const DEFAULT_MEMBER_SECRET = "33".repeat(32);

async function writeNetworkFile(
  stateDir: string,
  role: "coordinator" | "member",
  options?: {
    readonly members?: ReadonlyArray<{ readonly name: string; readonly secretHex: string }>;
  },
) {
  const relayUrl = "ws://127.0.0.1:24931";
  const members =
    role === "coordinator"
      ? (options?.members ?? [{ name: "Mac", secretHex: DEFAULT_MEMBER_SECRET }]).map(
          (member, index) => ({
            name: member.name,
            origin: pavraRelayOrigin(
              relayUrl,
              noisePublicKey(Uint8Array.from(Buffer.from(member.secretHex, "hex"))),
            ),
            token: String(index + 4)
              .repeat(64)
              .slice(0, 64),
          }),
        )
      : [];
  const secretsDir = NodePath.join(stateDir, "secrets");
  await NodeFSP.mkdir(secretsDir, { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(
    NodePath.join(secretsDir, "pavra-network.json"),
    JSON.stringify({
      version: 1,
      name: role === "coordinator" ? "Spark" : "Mac",
      role,
      members,
      projects: [],
      secretKey: role === "coordinator" ? "11".repeat(32) : DEFAULT_MEMBER_SECRET,
      registrationKey: "22".repeat(32),
      relayUrl,
    }),
    { mode: 0o600 },
  );
}

function makeHarness(options: HarnessOptions) {
  const projectMap = new Map<ProjectId, FakeProjectRecord>();
  const threadMap = new Map<ThreadId, FakeThreadRecord>();
  const receipts = new Set<CommandId>();
  const launchedInputs: ThreadLaunchInput[] = [];
  const dispatchedCommands: unknown[] = [];
  const sentMessages: Array<{
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly text: string;
  }> = [];
  const domainEventListeners = new Set<(event: unknown) => void>();
  const emitDomainEvent = (event: unknown) => {
    for (const listener of domainEventListeners) listener(event);
  };
  let shellSnapshotCalls = 0;
  let settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    pavraAssistantModel: options.pavraAssistantModel ?? null,
    ...(options.providers
      ? {
          providerInstances: {
            ...DEFAULT_SERVER_SETTINGS.providerInstances,
            ...Object.fromEntries(
              options.providers.map((p) => [
                p.instanceId,
                {
                  ...(DEFAULT_SERVER_SETTINGS.providerInstances[p.instanceId] ?? {
                    driver: p.driver,
                  }),
                  enabled: p.enabled,
                },
              ]),
            ),
          },
        }
      : {}),
  };
  let nextUuid = 1;

  const projectService = {
    getById: (projectId: ProjectId, query?: { readonly includeDeleted?: boolean }) =>
      Effect.sync(() => {
        const found = projectMap.get(projectId);
        if (!found) return Option.none<Project>();
        if (!query?.includeDeleted && found.deletedAt !== null) return Option.none<Project>();
        return Option.some(toProject(found));
      }),
    bootstrap: (input: {
      readonly projectId: ProjectId;
      readonly title: string;
      readonly workspaceRoot: string;
    }) =>
      Effect.sync(() => {
        const existing = projectMap.get(input.projectId);
        if (existing) return { project: toProject(existing), created: false };
        const created: FakeProjectRecord = {
          id: input.projectId,
          title: input.title,
          workspaceRoot: input.workspaceRoot,
          archivedAt: null,
          deletedAt: null,
        };
        projectMap.set(created.id, created);
        return { project: toProject(created), created: true };
      }),
    update: (input: { readonly projectId: ProjectId; readonly archived?: boolean }) =>
      Effect.sync(() => {
        const found = projectMap.get(input.projectId)!;
        if (input.archived === false) found.archivedAt = null;
        if (input.archived === true) found.archivedAt = "2026-12-13T00:00:00.000Z";
        return toProject(found);
      }),
    listShells: () => Effect.sync(() => [...projectMap.values()].map(toProject)),
  } as unknown as ProjectService["Service"];

  const threadService = {
    getTimelinePage: (
      id: ThreadId,
      options: { limit: number; view?: string; itemId?: TurnItemId },
    ) =>
      Effect.sync(() => {
        expect(options.view).toBe("messages");
        expect(options.limit).toBeLessThanOrEqual(32);
        const rows = threadMap.get(id)?.timeline ?? [];
        return {
          items: options.itemId
            ? rows.filter((row) => row.sourceItemId === options.itemId)
            : rows.slice(-options.limit),
        };
      }),
    getShellSnapshot: ({ threadIds }: { readonly threadIds: readonly ThreadId[] }) =>
      Effect.sync(() => {
        shellSnapshotCalls += 1;
        const rows = threadIds.flatMap((id) => {
          const row = threadMap.get(id);
          return row && row.deletedAt === null ? [toThreadShell(row)] : [];
        });
        return {
          threads: rows.filter((row) => row.archivedAt === null),
          archivedThreads: rows.filter((row) => row.archivedAt !== null),
        };
      }),
    getThreadShell: (threadId: ThreadId) =>
      Effect.sync(() => {
        const found = threadMap.get(threadId);
        if (!found || found.deletedAt !== null) return null;
        return toThreadShell(found);
      }),
    hasReceipt: (commandId: CommandId) => Effect.sync(() => receipts.has(commandId)),
    dispatch: (command: { readonly type: string; readonly threadId?: ThreadId }) =>
      Effect.sync(() => {
        dispatchedCommands.push(command);
        if (command.type === "thread.unarchive" && command.threadId) {
          const found = threadMap.get(command.threadId);
          if (found) found.archivedAt = null;
        } else if (command.type === "thread.delete" && command.threadId) {
          const found = threadMap.get(command.threadId);
          if (found) found.deletedAt = DateTime.makeUnsafe(Date.parse("2026-12-25T00:00:00.000Z"));
        } else if (command.type === "thread.archive" && command.threadId) {
          const found = threadMap.get(command.threadId);
          if (found) found.archivedAt = DateTime.makeUnsafe(Date.parse("2026-12-25T00:00:00.000Z"));
        }
        return {} as never;
      }),
    sendToThread: (input: {
      readonly threadId: ThreadId;
      readonly commandId: CommandId;
      readonly text: string;
    }) =>
      options.failSendToThread?.()
        ? Effect.fail(
            new OrchestrationDispatchCommandError({ message: "Injected dispatch failure" }),
          )
        : options.allowSendToThread
          ? Effect.sync(() => {
              receipts.add(input.commandId);
              sentMessages.push({
                threadId: input.threadId,
                commandId: input.commandId,
                text: input.text,
              });
            })
          : Effect.die("workspace must never send messages"),
    streamDomainEvents: Stream.callback<unknown>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (event: unknown) => {
            Queue.offerUnsafe(queue, event);
          };
          domainEventListeners.add(listener);
          return listener;
        }),
        (listener) =>
          Effect.sync(() => {
            domainEventListeners.delete(listener);
          }),
      ),
    ),
  } as unknown as ThreadManagementService["Service"];

  const launchService = {
    launch: (input: ThreadLaunchInput) =>
      Effect.gen(function* () {
        if (options.onLaunch) yield* options.onLaunch(input);
        launchedInputs.push(input);
        receipts.add(input.commandId);
        const threadId = input.threadId ?? ThreadId.make(`thread-${nextUuid++}`);
        threadMap.set(threadId, {
          id: threadId,
          projectId: input.projectId,
          title: input.title,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          worktreePath:
            input.workspaceStrategy.type === "existing_worktree"
              ? input.workspaceStrategy.worktreePath
              : null,
          archivedAt: null,
          deletedAt: null,
        });
        return { threadId } as never;
      }),
  } as unknown as ThreadLaunchService["Service"];

  const settingsService = {
    getSettings: Effect.sync(() => settings),
    updateSettings: (patch: Partial<ServerSettings>) =>
      Effect.sync(() => {
        settings = { ...settings, ...patch };
        return settings;
      }),
  } as unknown as ServerSettingsService["Service"];

  const receiptRepo = {
    hasExplicitModelSelection: () => Effect.succeed(false),
  } as unknown as CommandReceipts.OrchestrationCommandReceiptRepository["Service"];

  const serverConfig = {
    baseDir: options.stateDir,
    stateDir: options.stateDir,
    secretsDir: NodePath.join(options.stateDir, "secrets"),
  } as ServerConfig["Service"];

  const secureRandom = {
    uuidV4: () => Effect.sync(() => NodeCrypto.randomUUID()),
  } as unknown as SecureRandom.SecureRandom["Service"];

  const providersLayer =
    options.providers !== undefined
      ? Layer.succeed(ProviderRegistry, {
          getProviders: Effect.sync(() => options.providers!),
        } as unknown as ProviderRegistry["Service"])
      : layerEmptyProviders;

  const dependencies = Layer.mergeAll(
    Layer.succeed(ServerConfig, serverConfig),
    Layer.succeed(ProjectService, projectService),
    Layer.succeed(ThreadManagementService, threadService),
    Layer.succeed(ThreadLaunchService, launchService),
    providersLayer,
    Layer.succeed(ServerSettingsService, settingsService),
    Layer.succeed(CommandReceipts.OrchestrationCommandReceiptRepository, receiptRepo),
    Layer.succeed(SecureRandom.SecureRandom, secureRandom),
  );

  const buildAssistant = () => PavraAssistant.make.pipe(Effect.provide(dependencies));

  return {
    projectMap,
    threadMap,
    receipts,
    launchedInputs,
    dispatchedCommands,
    sentMessages,
    get shellSnapshotCalls() {
      return shellSnapshotCalls;
    },
    dependencies,
    buildAssistant,
    emitDomainEvent,
    setPersonalModel(model: ModelSelection | null) {
      settings = { ...settings, pavraAssistantModel: model };
    },
    addProject(
      id: ProjectId,
      opts: Partial<Omit<FakeProjectRecord, "id">> = {},
    ): FakeProjectRecord {
      const record: FakeProjectRecord = {
        id,
        title: opts.title ?? String(id),
        workspaceRoot: opts.workspaceRoot ?? `/nonexistent/project/${id}`,
        archivedAt: opts.archivedAt ?? null,
        deletedAt: opts.deletedAt ?? null,
      };
      projectMap.set(id, record);
      return record;
    },
    addThread(
      id: ThreadId,
      projectId: ProjectId,
      opts: Partial<Omit<FakeThreadRecord, "id" | "projectId">> = {},
    ): FakeThreadRecord {
      const record: FakeThreadRecord = {
        id,
        projectId,
        title: opts.title ?? "Thread",
        modelSelection: opts.modelSelection ?? {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5",
        },
        runtimeMode: opts.runtimeMode ?? "approval-required",
        interactionMode: opts.interactionMode ?? "default",
        worktreePath: opts.worktreePath ?? null,
        archivedAt: opts.archivedAt ?? null,
        deletedAt: opts.deletedAt ?? null,
      };
      threadMap.set(id, record);
      return record;
    },
  };
}

const firstWorkspace = (assistant: PavraAssistant.PavraAssistant["Service"], threadId: ThreadId) =>
  assistant.subscribeWorkspace(threadId).pipe(Stream.take(1), Stream.runHead);

function collectWorkspaceStream(
  assistant: PavraAssistant.PavraAssistant["Service"],
  threadId: ThreadId,
) {
  return Effect.gen(function* () {
    const queue = yield* Queue.unbounded<Result.Result<PavraWorkspace, unknown>>();
    const fiber = yield* assistant.subscribeWorkspace(threadId).pipe(
      Stream.runForEach((snapshot) => Queue.offer(queue, Result.succeed(snapshot))),
      Effect.catch((error) => Queue.offer(queue, Result.fail(error))),
      Effect.forkChild,
    );
    return {
      take: Queue.take(queue),
      stop: Fiber.interrupt(fiber),
    };
  });
}

it.effect(
  "schedules only in the originating conversation and acknowledges once across devices",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(makeTempStateDir);
      yield* Effect.promise(() => writeNetworkFile(stateDir, "coordinator"));
      const harness = makeHarness({ stateDir });
      const assistant = yield* harness.buildAssistant();
      yield* assistant.provision;
      const { threadId: main } = yield* assistant.request({ action: "open" });
      yield* assistant.updateWorkspace({
        threadId: main,
        revision: 0,
        change: { action: "newChat", id: UUID_1, title: "Trip", spaceId: null },
      });
      const side = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1);
      const start = DateTime.toEpochMillis(yield* DateTime.now);
      const startAt = DateTime.formatIso(DateTime.makeUnsafe(start + 60_000));
      const change = {
        action: "planGoal",
        id: UUID_2,
        title: "Follow up",
        detail: "",
        source: null,
        completed: false,
        spaceId: null,
        schedule: { startAt, timeZone: "Asia/Shanghai", repeat: "once" },
      } as const;
      const launches = harness.launchedInputs.length;
      const dispatches = harness.dispatchedCommands.length;
      yield* assistant.updateWorkspace({ threadId: side, revision: 1, change });
      const phone = yield* collectWorkspaceStream(assistant, side);
      const mac = yield* collectWorkspaceStream(assistant, side);
      const before = Result.getOrThrow(yield* phone.take);
      expect(Result.getOrThrow(yield* mac.take)).toEqual(before);
      expect(before.goals[0]?.followUp).toMatchObject({
        threadId: side,
        state: "scheduled",
        nextAt: startAt,
      });
      yield* TestClock.adjust("40 seconds");
      expect(Option.getOrThrow(yield* firstWorkspace(assistant, side)).revision).toBe(2);
      yield* TestClock.adjust("30 seconds");
      const due = Result.getOrThrow(yield* phone.take);
      expect(Result.getOrThrow(yield* mac.take)).toEqual(due);
      expect(due.revision).toBe(3);
      expect(due.goals[0]?.followUp?.state).toBe("due");
      expect(due.activity?.events.map((item) => item.action)).toEqual([
        "due",
        "setReminder",
        "create",
      ]);
      const foreign = Option.getOrThrow(yield* firstWorkspace(assistant, main));
      expect(foreign.activity?.events).toEqual([]);
      expect(foreign.goals[0]?.followUp).toBeUndefined();
      expect(foreign.goals[0]?.followUpElsewhere).toBe(true);
      const ack = { action: "goalReminder", id: UUID_2, response: "acknowledge" } as const;
      expect(
        Result.isFailure(
          yield* Effect.result(
            assistant.updateWorkspace({ threadId: main, revision: 3, change: ack }),
          ),
        ),
      ).toBe(true);
      const confirm = assistant
        .updateWorkspace({ threadId: side, revision: 3, change: ack })
        .pipe(Effect.result);
      const both = yield* Effect.all([confirm, confirm], { concurrency: "unbounded" });
      expect(both.filter(Result.isSuccess)).toHaveLength(1);
      const recorded = Result.getOrThrow(yield* mac.take);
      expect(Result.getOrThrow(yield* phone.take)).toEqual(recorded);
      expect(recorded.goals[0]?.followUp?.state).toBe("acknowledged");
      expect(recorded.goals[0]?.completed).toBe(false);
      expect(recorded.activity?.events[0]?.action).toBe("acknowledge");
      yield* TestClock.adjust("30 seconds");
      expect(Option.getOrThrow(yield* firstWorkspace(assistant, side))).toEqual(recorded);
      expect(harness.launchedInputs).toHaveLength(launches);
      expect(harness.dispatchedCommands).toHaveLength(dispatches);
      yield* phone.stop;
      yield* mac.stop;
    }).pipe(Effect.provide(Scheduler.layer)),
);

it.effect(
  "keeps proposals, task links and reminders private and atomically confirms once after restart",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(makeTempStateDir);
      yield* Effect.promise(() => writeNetworkFile(stateDir, "coordinator"));
      const harness = makeHarness({ stateDir });
      const original = yield* harness.buildAssistant();
      yield* original.provision;
      const { threadId: main } = yield* original.request({ action: "open" });
      yield* original.updateWorkspace({
        threadId: main,
        revision: 0,
        change: { action: "newChat", id: UUID_1, title: "Android", spaceId: null },
      });
      const side = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1);
      const hostId = original.network!.id;
      const memberId = original.network!.members[0]!.id;
      const tasks = [TASK_ID, "b".repeat(64)].map((id) => ({
        id,
        text: "Private build " + id[0] + "\nDo not share the rest.",
        result: "private report",
        status: "completed" as const,
        machineId: memberId,
        assistant: side,
        attempted: true,
        returned: true,
      }));
      yield* Effect.promise(() =>
        taskLedger(NodePath.join(stateDir, "secrets"), hostId).write({
          version: 1,
          machineId: hostId,
          outbox: tasks,
          inbox: [],
        }),
      );
      const input = {
        action: "create",
        requestId: "review-1",
        title: "Check the build",
        detail: "Confirmed goal details",
        startAt: "2027-01-10T09:00:00+08:00",
        timeZone: "Asia/Shanghai",
        repeat: "weekly",
        taskId: TASK_ID,
      } as const;
      const start = harness.launchedInputs.length;
      expect(yield* Effect.isFailure(original.plan(main, input))).toBe(true);
      expect(
        yield* Effect.isFailure(original.plan(newBinding().threadId, { action: "listGoals" })),
      ).toBe(true);
      const first = yield* original.plan(side, input);
      expect(yield* original.plan(side, input)).toEqual(first);
      expect(
        yield* Effect.isFailure(original.plan(side, { ...input, title: "different intent" })),
      ).toBe(true);
      const before = Option.getOrThrow(yield* firstWorkspace(original, side));
      expect(before.revision).toBe(2);
      expect(before.goals).toEqual([]);
      expect(before.activity?.links).toEqual([]);
      expect(before.activity?.proposals).toHaveLength(1);
      const proposal = before.activity!.proposals[0]!;
      expect(proposal.taskTitle).toBe("Private build a");
      expect(proposal.schedule?.startAt).toBe("2027-01-10T01:00:00.000Z");
      expect(Option.getOrThrow(yield* firstWorkspace(original, main)).activity?.proposals).toEqual(
        [],
      );
      const assistant = yield* harness.buildAssistant();
      const accept = { action: "decidePlan", proposalId: proposal.id, decision: "accept" } as const;
      expect(
        yield* Effect.isFailure(
          assistant.updateWorkspace({ threadId: main, revision: 2, change: accept }),
        ),
      ).toBe(true);
      const approve = assistant
        .updateWorkspace({ threadId: side, revision: 2, change: accept })
        .pipe(Effect.result);
      const results = yield* Effect.all([approve, approve], { concurrency: "unbounded" });
      expect(results.filter(Result.isSuccess)).toHaveLength(1);
      expect((yield* assistant.plan(side, input)).message).toContain("confirmed");
      const confirmed = Option.getOrThrow(yield* firstWorkspace(assistant, side));
      expect(confirmed.revision).toBe(3);
      expect(confirmed.goals).toHaveLength(1);
      expect(confirmed.goals[0]).toMatchObject({
        title: input.title,
        source: null,
        suggested: true,
        followUp: { threadId: side, repeat: "weekly" },
      });
      expect(confirmed.activity?.proposals).toEqual([]);
      expect(confirmed.activity?.events.map((entry) => entry.action)).toEqual([
        "linkTask",
        "setReminder",
        "create",
      ]);
      const change = {
        action: "goalTask",
        taskId: tasks[1]!.id,
        goalId: proposal.goalId,
        linked: true,
      } as const;
      expect(
        yield* Effect.isFailure(assistant.updateWorkspace({ threadId: main, revision: 3, change })),
      ).toBe(true);
      yield* assistant.updateWorkspace({ threadId: side, revision: 3, change });
      yield* assistant.updateWorkspace({ threadId: side, revision: 4, change });
      const linked = Option.getOrThrow(yield* firstWorkspace(assistant, side));
      expect(linked.revision).toBe(4);
      expect(linked.activity?.links).toHaveLength(2);
      const shared = Option.getOrThrow(yield* firstWorkspace(assistant, main));
      expect(shared.activity).toEqual({ threadId: main, links: [], events: [], proposals: [] });
      expect(shared.goals[0]?.followUpElsewhere).toBe(true);
      const listed = (yield* assistant.plan(main, { action: "listGoals" })).message;
      expect(listed).toContain(input.title);
      for (const hidden of [
        input.detail,
        "Private build",
        "weekly",
        "private report",
        TASK_ID,
        String(side),
      ]) {
        expect(listed).not.toContain(hidden);
      }
      expect((yield* assistant.plan(main, { action: "listReminders" })).message).not.toContain(
        input.title,
      );
      expect((yield* assistant.plan(side, { action: "listReminders" })).message).toContain(
        "weekly",
      );
      expect(
        yield* Effect.isFailure(
          assistant.plan(main, {
            action: "complete",
            goalId: proposal.goalId,
            requestId: "complete",
          }),
        ),
      ).toBe(true);
      yield* assistant.updateWorkspace({
        threadId: side,
        revision: 4,
        change: { ...change, linked: false },
      });
      expect(
        Option.getOrThrow(yield* firstWorkspace(assistant, side)).activity?.links,
      ).toHaveLength(1);
      yield* assistant.updateWorkspace({
        threadId: side,
        revision: 5,
        change: { action: "removeGoal", id: proposal.goalId },
      });
      const removed = Option.getOrThrow(yield* firstWorkspace(assistant, side));
      expect(removed.activity?.events).toEqual([]);
      expect(removed.activity?.links).toEqual([]);
      expect(harness.launchedInputs).toHaveLength(start);
      expect(harness.dispatchedCommands).toEqual([]);
    }),
);

it.effect("revalidates suggested changes against the target, clock and chat upon review", () =>
  Effect.gen(function* () {
    const stateDir = yield* Effect.promise(makeTempStateDir);
    const harness = makeHarness({ stateDir });
    const assistant = yield* harness.buildAssistant();
    const { threadId } = yield* assistant.request({ action: "open" });
    const read = () => firstWorkspace(assistant, threadId).pipe(Effect.map(Option.getOrThrow));
    const update = (revision: number, change: PavraWorkspaceUpdate["change"]) =>
      assistant.updateWorkspace({ threadId, revision, change });
    const parent = {
      action: "goal",
      id: UUID_1,
      title: "Plan",
      detail: "",
      completed: false,
      spaceId: null,
      source: null,
    } as const;
    yield* update(0, parent);
    const edit = {
      action: "update",
      goalId: UUID_1,
      title: "Assistant suggestion",
      requestId: "edit-1",
    } as const;
    yield* assistant.plan(threadId, edit);
    const proposalId = (yield* read()).activity!.proposals[0]!.id;
    yield* update(2, { ...parent, title: "A newer edit" });
    expect((yield* read()).activity?.proposals[0]?.stale).toBe(true);
    const accept = { action: "decidePlan", decision: "accept", proposalId } as const;
    expect(yield* Effect.isFailure(update(3, accept))).toBe(true);
    expect((yield* read()).goals[0]?.title).toBe("A newer edit");
    yield* update(3, { ...accept, decision: "dismiss" });
    expect((yield* assistant.plan(threadId, edit)).message).toContain("dismissed");
    const child = {
      action: "create",
      title: "A step",
      parentId: UUID_1,
      requestId: "step-1",
    } as const;
    yield* assistant.plan(threadId, child);
    yield* update(5, { action: "rename", displayName: "Moss" });
    const draft = (yield* read()).activity!.proposals[0]!;
    expect(draft.stale).toBeUndefined();
    yield* update(6, { ...accept, proposalId: draft.id });
    expect((yield* read()).goals[1]?.parentId).toBe(parent.id);
    expect(
      yield* Effect.isFailure(
        assistant.plan(threadId, { action: "complete", goalId: UUID_1, requestId: "block" }),
      ),
    ).toBe(true);
    const reminder = {
      action: "setReminder",
      goalId: draft.goalId,
      requestId: "set",
      timeZone: "Asia/Shanghai",
      repeat: "once",
    } as const;
    for (const startAt of [
      "2027-02-30T00:00:00Z",
      "2027-01-10T09:00:00+01:00",
      "2027-01-10T09:00:00",
    ]) {
      expect(yield* Effect.isFailure(assistant.plan(threadId, { ...reminder, startAt }))).toBe(
        true,
      );
    }
    const startAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 }));
    yield* assistant.plan(threadId, { ...reminder, startAt });
    const expired = (yield* read()).activity!.proposals[0]!;
    yield* TestClock.adjust("2 minutes");
    expect(yield* Effect.isFailure(update(8, { ...accept, proposalId: expired.id }))).toBe(true);
    expect((yield* read()).goals[1]?.followUp).toBeUndefined();
    yield* update(8, { ...accept, proposalId: expired.id, decision: "dismiss" });
    expect((yield* read()).activity?.proposals).toEqual([]);
  }),
);

it.effect(
  "coalesces missed reminders on startup and never transfers them to a replacement chat",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(makeTempStateDir);
      const harness = makeHarness({ stateDir });
      const original = yield* harness.buildAssistant();
      const { threadId: main } = yield* original.request({ action: "open" });
      const plan = {
        action: "planGoal",
        id: UUID_2,
        title: "Next meeting",
        source: null,
        completed: false,
        spaceId: null,
        detail: "",
        schedule: {
          startAt: "2026-12-02T01:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        },
      } as const;
      yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
      yield* original.updateWorkspace({ threadId: main, revision: 0, change: plan });
      yield* TestClock.setTime(Date.parse("2026-12-08T16:00:00.000Z"));
      yield* Effect.gen(function* () {
        const restarted = yield* harness.buildAssistant();
        const stream = yield* collectWorkspaceStream(restarted, main);
        const snapshot = Result.getOrThrow(yield* stream.take);
        const due = snapshot.revision === 1 ? Result.getOrThrow(yield* stream.take) : snapshot;
        expect(due.revision).toBe(2);
        expect(due.goals[0]?.followUp).toMatchObject({
          state: "due",
          nextAt: plan.schedule.startAt,
        });
        expect(harness.launchedInputs).toHaveLength(1);
        yield* stream.stop;
      }).pipe(Effect.provide(Scheduler.layer));
      yield* original.plan(main, {
        action: "create",
        title: "Private proposal",
        requestId: "draft",
      });
      harness.threadMap.get(main)!.deletedAt = yield* DateTime.now;
      const { threadId: next } = yield* original.request({ action: "open" });
      const replaced = Option.getOrThrow(yield* firstWorkspace(original, next));
      expect(replaced.goals[0]?.title).toBe(plan.title);
      expect(replaced.goals[0]?.followUp).toBeUndefined();
      expect(replaced.goals[0]?.followUpElsewhere).toBeUndefined();
      expect(replaced.activity).toMatchObject({ proposals: [], events: [], links: [] });
      // The retired owner's reminder must not block a fresh suggestion in the new chat.
      yield* original.plan(next, {
        action: "setReminder",
        goalId: plan.id,
        requestId: "draft",
        ...plan.schedule,
        startAt: "2026-12-09T09:00:00+08:00",
      });
      const review = Option.getOrThrow(yield* firstWorkspace(original, next));
      expect(review.activity?.proposals).toHaveLength(1);
      yield* original.updateWorkspace({
        threadId: next,
        revision: review.revision,
        change: {
          action: "decidePlan",
          decision: "accept",
          proposalId: review.activity!.proposals[0]!.id,
        },
      });
      yield* original.updateWorkspace({
        threadId: next,
        revision: review.revision + 1,
        change: {
          ...plan,
          schedule: { ...plan.schedule, startAt: "2026-12-09T10:00:00.000Z" },
        },
      });
      const fresh = Option.getOrThrow(yield* firstWorkspace(original, next));
      expect(fresh.goals[0]?.followUp).toMatchObject({ threadId: next, state: "scheduled" });
    }),
);

it.effect(
  "retains paused reminders in the archived chat and releases their slot after deletion",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(makeTempStateDir);
      const harness = makeHarness({ stateDir });
      const assistant = yield* harness.buildAssistant();
      const { threadId: main } = yield* assistant.request({ action: "open" });
      const side = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1);
      const chat = { title: "My chat", spaceId: null };
      const plan = {
        action: "planGoal",
        id: UUID_2,
        title: "Call",
        source: null,
        completed: false,
        spaceId: null,
        detail: "",
        schedule: {
          startAt: "2026-12-02T01:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        },
      } as const;
      yield* assistant.updateWorkspace({
        threadId: main,
        revision: 0,
        change: { action: "newChat", id: UUID_1, ...chat },
      });
      yield* assistant.updateWorkspace({ threadId: side, revision: 1, change: plan });
      yield* assistant.updateWorkspace({
        threadId: side,
        revision: 2,
        change: { action: "goalReminder", id: UUID_2, response: "pause" },
      });
      yield* assistant.updateWorkspace({
        threadId: main,
        revision: 3,
        change: { action: "chat", threadId: side, archived: true, ...chat },
      });
      expect(
        Result.isFailure(
          yield* Effect.result(
            assistant.updateWorkspace({
              threadId: side,
              revision: 4,
              change: { action: "goalReminder", id: UUID_2, response: "resume" },
            }),
          ),
        ),
      ).toBe(true);
      expect(
        Result.isFailure(
          yield* Effect.result(
            assistant.updateWorkspace({ threadId: main, revision: 4, change: plan }),
          ),
        ),
      ).toBe(true);
      expect(
        Option.getOrThrow(yield* firstWorkspace(assistant, side)).goals[0]?.followUp?.state,
      ).toBe("paused");
      harness.threadMap.get(side)!.deletedAt = yield* DateTime.now;
      const afterDelete = Option.getOrThrow(yield* firstWorkspace(assistant, main));
      expect(afterDelete.goals[0]?.followUpElsewhere).toBeUndefined();
      yield* assistant.updateWorkspace({ threadId: main, revision: 4, change: plan });
      const reset = Option.getOrThrow(yield* firstWorkspace(assistant, main));
      expect(reset.goals[0]?.followUp?.threadId).toBe(main);
    }),
);

it.effect("exposes pavraWorkspace on standalone and coordinator hosts, never on members", () =>
  Effect.gen(function* () {
    const standaloneDir = yield* Effect.promise(makeTempStateDir);
    const standaloneHarness = makeHarness({ stateDir: standaloneDir });
    const standalone = yield* standaloneHarness.buildAssistant();
    yield* standalone.provision;
    expect(standaloneHarness.launchedInputs).toEqual([]);
    expect(
      yield* Effect.promise(assistantHome(standaloneDir, "supervisor").readBinding),
    ).toBeNull();
    expect(standalone.features().pavraWorkspace).toBe(true);
    expect(standalone.features().pavraAssistant).toBe(true);
    expect(standalone.features().pavraJournal).toBe(true);
    expect(standalone.features().pavraHost).toBeUndefined();
    expect(standalone.features().pavraMachine).toBeUndefined();
    expect(
      Result.isFailure(
        yield* Effect.result(standalone.request({ action: "open", role: "supervisor" })),
      ),
    ).toBe(true);
    expect(Result.isFailure(yield* Effect.result(standalone.resolve("supervisor")))).toBe(true);

    const coordinatorDir = yield* Effect.promise(makeTempStateDir);
    yield* Effect.promise(() => writeNetworkFile(coordinatorDir, "coordinator"));
    const coordinatorHarness = makeHarness({ stateDir: coordinatorDir });
    const coordinator = yield* coordinatorHarness.buildAssistant();
    yield* coordinator.provision;
    expect(coordinatorHarness.launchedInputs).toEqual([]);
    expect(
      yield* Effect.promise(assistantHome(coordinatorDir, "supervisor").readBinding),
    ).toBeNull();
    expect(coordinator.features().pavraWorkspace).toBe(true);
    expect(coordinator.features().pavraAssistant).toBe(true);
    expect(coordinator.features().pavraJournal).toBe(true);
    expect(coordinator.features().pavraMachine).toBeUndefined();
    expect("pavraMachine" in coordinator.features()).toBe(false);
    expect(coordinator.features().pavraHost).toEqual({
      role: "coordinator",
      id: coordinator.network!.id,
      name: "Spark",
      relayOrigin: coordinator.network!.origin,
      taskProgress: true,
      sideChatTasks: true,
      routines: true,
      deliveries: true,
      directWorkers: true,
      machineNotes: true,
      taskApprovals: true,
    });
    expect(
      Result.isFailure(
        yield* Effect.result(coordinator.request({ action: "open", role: "supervisor" })),
      ),
    ).toBe(true);
    expect(Result.isFailure(yield* Effect.result(coordinator.resolve("supervisor")))).toBe(true);

    // Even if a stale supervisor binding exists on disk on the coordinator, it must never activate or publish pavraMachine.
    const staleSupervisorHome = assistantHome(coordinatorDir, "supervisor");
    const staleSupervisor = {
      ...(yield* Effect.promise(staleSupervisorHome.initialize)),
      launched: true,
    };
    yield* Effect.promise(() => staleSupervisorHome.storeBinding(staleSupervisor));
    coordinatorHarness.addProject(staleSupervisor.projectId, {
      workspaceRoot: staleSupervisorHome.directory(staleSupervisor),
    });
    coordinatorHarness.addThread(staleSupervisor.threadId, staleSupervisor.projectId);
    const reloadedCoordinator = yield* coordinatorHarness.buildAssistant();
    yield* reloadedCoordinator.provision;
    expect(reloadedCoordinator.features().pavraMachine).toBeUndefined();
    expect("pavraMachine" in reloadedCoordinator.features()).toBe(false);
    expect(reloadedCoordinator.features().pavraHost?.role).toBe("coordinator");
    expect(
      Result.isFailure(
        yield* Effect.result(reloadedCoordinator.request({ action: "open", role: "supervisor" })),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        yield* Effect.result(
          reloadedCoordinator.request({
            action: "save",
            role: "supervisor",
            id: staleSupervisor.id,
            revision: (yield* Effect.promise(() => staleSupervisorHome.readMemory(staleSupervisor)))
              .revision,
            content: "Blocked on coordinator",
          }),
        ),
      ),
    ).toBe(true);
    expect(Result.isFailure(yield* Effect.result(reloadedCoordinator.resolve("supervisor")))).toBe(
      true,
    );

    const memberDir = yield* Effect.promise(makeTempStateDir);
    yield* Effect.promise(() => writeNetworkFile(memberDir, "member"));
    const memberHarness = makeHarness({ stateDir: memberDir });
    const member = yield* memberHarness.buildAssistant();
    expect(member.features().pavraMachine).toBeUndefined();
    expect(member.features().pavraHost).toBeUndefined();
    expect(
      Result.isFailure(
        yield* Effect.result(member.request({ action: "open", role: "supervisor" })),
      ),
    ).toBe(true);
    yield* member.provision;
    // Member startup no longer auto-provisions a supervisor LLM thread; it publishes pavraNode only.
    expect(
      Result.isFailure(
        yield* Effect.result(member.request({ action: "open", role: "supervisor" })),
      ),
    ).toBe(true);
    expect(member.features().pavraWorkspace).toBeUndefined();
    expect(member.features().pavraAssistant).toBeUndefined();
    expect(member.features().pavraJournal).toBeUndefined();
    expect(member.features().pavraAssistantModelSettings).toBeUndefined();
    expect(member.features().pavraHost).toBeUndefined();
    expect("pavraHost" in member.features()).toBe(false);
    expect(member.features().pavraMachine).toBeUndefined();
    expect(member.features().pavraNode).toEqual({
      role: "member",
      id: member.network!.id,
      name: "Mac",
      relayOrigin: member.network!.origin,
      directWorkers: true,
      machineNotes: true,
      directDeliveries: true,
      taskApprovals: true,
    });

    // Crash-safe compatibility: if a historical supervisor binding exists on disk, member still loads cleanly.
    const legacyMemberSupHome = assistantHome(memberDir, "supervisor");
    const legacyMemberSup = {
      ...(yield* Effect.promise(legacyMemberSupHome.initialize)),
      launched: true,
    };
    yield* Effect.promise(() => legacyMemberSupHome.storeBinding(legacyMemberSup));
    memberHarness.addProject(legacyMemberSup.projectId, {
      workspaceRoot: legacyMemberSupHome.directory(legacyMemberSup),
    });
    memberHarness.addThread(legacyMemberSup.threadId, legacyMemberSup.projectId);
    const reloadedMember = yield* memberHarness.buildAssistant();
    yield* reloadedMember.provision;
    expect(reloadedMember.features().pavraNode?.role).toBe("member");
    expect(reloadedMember.features().pavraMachine).toBeUndefined();

    // Even if a stale personal binding exists on disk, a member machine must refuse workspace and personal access.
    const staleHome = assistantHome(memberDir, "personal");
    const staleBinding = { ...(yield* Effect.promise(staleHome.initialize)), launched: true };
    yield* Effect.promise(() => staleHome.storeBinding(staleBinding));
    memberHarness.addProject(staleBinding.projectId, {
      workspaceRoot: staleHome.directory(staleBinding),
    });
    memberHarness.addThread(staleBinding.threadId, staleBinding.projectId);

    const readResult = yield* Effect.result(firstWorkspace(member, staleBinding.threadId));
    expect(Result.isFailure(readResult)).toBe(true);
    const writeResult = yield* Effect.result(
      member.updateWorkspace({
        threadId: staleBinding.threadId,
        revision: 0,
        change: { action: "rename", displayName: "Blocked" },
      }),
    );
    expect(Result.isFailure(writeResult)).toBe(true);
    expect(Result.isFailure(yield* Effect.result(member.request({ action: "open" })))).toBe(true);
    expect(Result.isFailure(yield* Effect.result(member.resolve("personal")))).toBe(true);
    expect(
      Result.isFailure(
        yield* Effect.result(member.resolvePersonalConversation(staleBinding.threadId)),
      ),
    ).toBe(true);
  }),
);

it.effect(
  "persists binding-isolated v1 workspaces outside assistant home and rejects unsafe files",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(makeTempStateDir);
      const harness = makeHarness({ stateDir });
      const assistant = yield* harness.buildAssistant();

      // Unopened personal assistant has no active binding yet.
      expect(
        Result.isFailure(
          yield* Effect.result(firstWorkspace(assistant, ThreadId.make("pavra-assistant-none"))),
        ),
      ).toBe(true);

      const opened = yield* assistant.request({ action: "open" });
      const paths = workspacePaths(stateDir, opened.id);
      const initial = Option.getOrThrow(yield* firstWorkspace(assistant, opened.threadId));
      expect(decodeWorkspace(initial)).toEqual({
        version: 1,
        revision: 0,
        mainThreadId: opened.threadId,
        goalTracking: true,
        goalReorder: true,
        workerHandoffMode: "immediate",
        tracking: { threadId: opened.threadId, watches: [], checks: [], suggestions: [] },
        results: { threadId: opened.threadId, items: [] },
        activity: { threadId: opened.threadId, proposals: [], events: [], links: [] },
        displayName: "Pavra",
        preferences: "",
        reactions: [],
        spaces: [],
        chats: [],
        goals: [],
        saved: [],
      });
      // Initial read does not create a workspace file on disk.
      expect(
        yield* Effect.promise(() =>
          NodeFSP.access(paths.file).then(
            () => true,
            () => false,
          ),
        ),
      ).toBe(false);

      yield* TestClock.setTime(Date.parse("2026-12-13T10:00:00.000Z"));
      yield* assistant.updateWorkspace({
        threadId: opened.threadId,
        revision: 0,
        change: { action: "rename", displayName: "Nova" },
      });

      // Persisted under pavra/workspaces/<bindingId>.json, separate from assistants/<bindingId>/MEMORY.md.
      const home = assistantHome(stateDir, "personal");
      const binding = Option.getOrThrow(
        Option.fromNullishOr(yield* Effect.promise(home.readBinding)),
      );
      expect(paths.file.startsWith(home.directory(binding))).toBe(false);
      expect(yield* Effect.promise(() => home.readMemory(binding))).toMatchObject({ content: "" });

      // Reloads across service restart.
      const restarted = yield* harness.buildAssistant();
      const reloaded = Option.getOrThrow(yield* firstWorkspace(restarted, opened.threadId));
      expect(reloaded.revision).toBe(1);
      expect(reloaded.displayName).toBe("Nova");

      // A foreign binding file copied into another binding's path is rejected.
      const otherBinding = { ...newBinding(), launched: true };
      const otherPaths = workspacePaths(stateDir, otherBinding.id);
      yield* Effect.promise(async () => {
        await NodeFSP.copyFile(paths.file, otherPaths.file);
        await NodeFSP.chmod(otherPaths.file, 0o600);
        await home.storeBinding(otherBinding);
        await NodeFSP.mkdir(home.directory(otherBinding), { recursive: true, mode: 0o700 });
      });
      harness.addProject(otherBinding.projectId, { workspaceRoot: home.directory(otherBinding) });
      harness.addThread(otherBinding.threadId, otherBinding.projectId);
      expect(
        Result.isFailure(yield* Effect.result(firstWorkspace(restarted, otherBinding.threadId))),
      ).toBe(true);

      // Fresh binding without a copied file is isolated at revision 0.
      yield* Effect.promise(() => NodeFSP.unlink(otherPaths.file));
      const fresh = Option.getOrThrow(yield* firstWorkspace(restarted, otherBinding.threadId));
      expect(fresh.revision).toBe(0);
      expect(fresh.displayName).toBe("Pavra");
      expect(fresh.mainThreadId).toBe(otherBinding.threadId);
      // Old binding's main thread is refused.
      expect(
        Result.isFailure(yield* Effect.result(firstWorkspace(restarted, opened.threadId))),
      ).toBe(true);

      // Restore original binding to test file-safety checks.
      yield* Effect.promise(() => home.storeBinding(binding));
      const originalBytes = yield* Effect.promise(() => NodeFSP.readFile(paths.file, "utf8"));

      // Reject overly permissive mode, hardlink, symlink, oversized file, and corrupt JSON.
      if (NodePath.sep !== "\\") {
        yield* Effect.promise(() => NodeFSP.chmod(paths.file, 0o644));
        expect(
          Result.isFailure(yield* Effect.result(firstWorkspace(restarted, opened.threadId))),
        ).toBe(true);
        yield* Effect.promise(() => NodeFSP.chmod(paths.file, 0o600));

        const hardlink = NodePath.join(stateDir, "hardlink.json");
        yield* Effect.promise(() => NodeFSP.link(paths.file, hardlink));
        expect(
          Result.isFailure(yield* Effect.result(firstWorkspace(restarted, opened.threadId))),
        ).toBe(true);
        yield* Effect.promise(() => NodeFSP.unlink(hardlink));

        const outside = NodePath.join(stateDir, "outside.json");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(outside, "untouched", { mode: 0o600 });
          await NodeFSP.unlink(paths.file);
          await NodeFSP.symlink(outside, paths.file);
        });
        expect(
          Result.isFailure(yield* Effect.result(firstWorkspace(restarted, opened.threadId))),
        ).toBe(true);
        expect(
          Result.isFailure(
            yield* Effect.result(
              restarted.updateWorkspace({
                threadId: opened.threadId,
                revision: 1,
                change: { action: "rename", displayName: "ShouldFail" },
              }),
            ),
          ),
        ).toBe(true);
        expect(yield* Effect.promise(() => NodeFSP.readFile(outside, "utf8"))).toBe("untouched");
        yield* Effect.promise(() => NodeFSP.unlink(paths.file));
      }

      // Oversized file is rejected.
      yield* Effect.promise(() =>
        NodeFSP.writeFile(paths.file, "x".repeat(4 * 1024 * 1024 + 64), { mode: 0o600 }),
      );
      expect(
        Result.isFailure(yield* Effect.result(firstWorkspace(restarted, opened.threadId))),
      ).toBe(true);

      // Corrupt/invalid schema JSON is rejected and not blindly overwritten.
      yield* Effect.promise(() =>
        NodeFSP.writeFile(paths.file, JSON.stringify({ version: 2, bindingId: opened.id }), {
          mode: 0o600,
        }),
      );
      expect(
        Result.isFailure(
          yield* Effect.result(
            restarted.updateWorkspace({
              threadId: opened.threadId,
              revision: 0,
              change: { action: "rename", displayName: "OverwriteAttempt" },
            }),
          ),
        ),
      ).toBe(true);

      // Restore valid file and confirm it reads again.
      yield* Effect.promise(() => NodeFSP.writeFile(paths.file, originalBytes, { mode: 0o600 }));
      expect(Option.getOrThrow(yield* firstWorkspace(restarted, opened.threadId)).displayName).toBe(
        "Nova",
      );
    }),
);

it.effect(
  "enforces revision conflicts, manual project links, unlinking spaces, goals and reactions",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(makeTempStateDir);
      yield* Effect.promise(() => writeNetworkFile(stateDir, "coordinator"));
      const harness = makeHarness({ stateDir });
      const assistant = yield* harness.buildAssistant();
      const opened = yield* assistant.request({ action: "open" });

      const activeProject = ProjectId.make("project-active");
      const archivedProject = ProjectId.make("project-archived");
      const deletedProject = ProjectId.make("project-deleted");
      const assistantLikeProject = ProjectId.make(PAVRA_ASSISTANT_PROJECT_PREFIX + UUID_5);
      // Point workspaceRoot to a non-existent folder to prove space linking never reads project files.
      harness.addProject(activeProject, { workspaceRoot: "/nonexistent/never-read/active" });
      harness.addProject(archivedProject, { archivedAt: "2026-12-12T00:00:00.000Z" });
      harness.addProject(deletedProject, { deletedAt: "2026-12-12T00:00:00.000Z" });
      harness.addProject(assistantLikeProject);

      const ordinaryThread = ThreadId.make("ordinary-thread-1");
      harness.addThread(ordinaryThread, activeProject);

      // Space rejects archived, deleted, missing, personal, and assistant-prefixed projects.
      for (const badProject of [
        archivedProject,
        deletedProject,
        ProjectId.make("missing-project"),
        opened.projectId,
        assistantLikeProject,
      ]) {
        const failed = yield* Effect.result(
          assistant.updateWorkspace({
            threadId: opened.threadId,
            revision: 0,
            change: { action: "space", id: UUID_1, title: "Bad", projectId: badProject },
          }),
        );
        expect(Result.isFailure(failed)).toBe(true);
        if (Result.isFailure(failed)) expect(isDispatchError(failed.failure)).toBe(true);
      }

      // Create valid space with server timestamp.
      yield* TestClock.setTime(Date.parse("2026-12-13T12:00:00.000Z"));
      yield* assistant.updateWorkspace({
        threadId: opened.threadId,
        revision: 0,
        change: { action: "space", id: UUID_1, title: "  Backend  ", projectId: activeProject },
      });

      // Stale revision conflict preserves existing user content.
      const conflict = yield* Effect.result(
        assistant.updateWorkspace({
          threadId: opened.threadId,
          revision: 0,
          change: { action: "rename", displayName: "Stale" },
        }),
      );
      expect(Result.isFailure(conflict)).toBe(true);
      const afterSpace = Option.getOrThrow(yield* firstWorkspace(assistant, opened.threadId));
      expect(afterSpace.revision).toBe(1);
      expect(afterSpace.displayName).toBe("Pavra");
      expect(afterSpace.spaces).toEqual([
        {
          id: UUID_1,
          title: "Backend",
          projectId: activeProject,
          updatedAt: "2026-12-13T12:00:00.000Z",
        },
      ]);

      // Create side chat and goal inside the space, then remove the space.
      yield* TestClock.setTime(Date.parse("2026-12-13T12:01:00.000Z"));
      yield* assistant.updateWorkspace({
        threadId: opened.threadId,
        revision: 1,
        change: { action: "newChat", id: UUID_2, title: "API triage", spaceId: UUID_1 },
      });
      const sideChatId = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_2);

      // Message source from ordinary or spoofed thread is rejected.
      for (const badSourceThread of [
        ordinaryThread,
        ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_5),
      ]) {
        expect(
          Result.isFailure(
            yield* Effect.result(
              assistant.updateWorkspace({
                threadId: opened.threadId,
                revision: 2,
                change: {
                  action: "goal",
                  id: UUID_3,
                  title: "Bad source",
                  spaceId: UUID_1,
                  completed: false,
                  detail: "",
                  source: { kind: "message", threadId: badSourceThread, messageId: "msg-1" },
                },
              }),
            ),
          ),
        ).toBe(true);
        expect(
          Result.isFailure(
            yield* Effect.result(
              assistant.updateWorkspace({
                threadId: opened.threadId,
                revision: 2,
                change: {
                  action: "save",
                  source: { kind: "message", threadId: badSourceThread, messageId: "msg-1" },
                  text: "Quote",
                },
              }),
            ),
          ),
        ).toBe(true);
      }

      // Goal with side-chat message source and saved item with task source succeed without sending messages.
      yield* TestClock.setTime(Date.parse("2026-12-13T12:02:00.000Z"));
      yield* assistant.updateWorkspace({
        threadId: sideChatId,
        revision: 2,
        change: {
          action: "goal",
          id: UUID_3,
          title: "Fix retry bug",
          spaceId: UUID_1,
          completed: false,
          detail: "Track across releases",
          source: { kind: "message", threadId: sideChatId, messageId: "msg-42" },
        },
      });
      const hostId = assistant.network!.id;
      const memberId = assistant.network!.members[0]!.id;
      const task = {
        text: "Task summary",
        status: "completed" as const,
        machineId: memberId,
        attempted: true,
        returned: true,
      };
      const staleTask = "e".repeat(64);
      yield* Effect.promise(() =>
        taskLedger(NodePath.join(stateDir, "secrets"), hostId).write({
          version: 1,
          machineId: hostId,
          inbox: [],
          outbox: [
            { ...task, id: TASK_ID, assistant: opened.threadId },
            { ...task, id: staleTask, assistant: newBinding().threadId },
          ],
        }),
      );
      for (const taskId of [staleTask, "d".repeat(64)]) {
        expect(
          yield* Effect.isFailure(
            assistant.updateWorkspace({
              threadId: opened.threadId,
              revision: 3,
              change: { action: "save", source: { kind: "task", taskId }, text: "Invalid" },
            }),
          ),
        ).toBe(true);
      }
      yield* assistant.updateWorkspace({
        threadId: opened.threadId,
        revision: 3,
        change: {
          action: "save",
          source: { kind: "task", taskId: TASK_ID },
          text: "Task summary",
        },
      });
      // Update saved excerpt in place.
      yield* assistant.updateWorkspace({
        threadId: opened.threadId,
        revision: 4,
        change: {
          action: "save",
          source: { kind: "task", taskId: TASK_ID },
          text: "Updated task summary",
        },
      });

      // Removing a space only unlinks chats and goals; neither is deleted.
      yield* TestClock.setTime(Date.parse("2026-12-13T12:03:00.000Z"));
      yield* assistant.updateWorkspace({
        threadId: opened.threadId,
        revision: 5,
        change: { action: "removeSpace", id: UUID_1 },
      });
      const afterRemoveSpace = Option.getOrThrow(yield* firstWorkspace(assistant, opened.threadId));
      expect(afterRemoveSpace.revision).toBe(6);
      expect(afterRemoveSpace.spaces).toEqual([]);
      expect(afterRemoveSpace.chats).toHaveLength(1);
      expect(afterRemoveSpace.chats[0]).toMatchObject({
        threadId: sideChatId,
        title: "API triage",
        spaceId: null,
        archived: false,
        updatedAt: "2026-12-13T12:03:00.000Z",
      });
      expect(afterRemoveSpace.goals).toHaveLength(1);
      expect(afterRemoveSpace.goals[0]).toMatchObject({
        id: UUID_3,
        title: "Fix retry bug",
        spaceId: null,
        completed: false,
        source: { kind: "message", threadId: sideChatId, messageId: "msg-42" },
        updatedAt: "2026-12-13T12:03:00.000Z",
      });
      expect(afterRemoveSpace.saved).toEqual([
        {
          source: { kind: "task", taskId: TASK_ID },
          text: "Updated task summary",
          updatedAt: "2026-12-13T12:02:00.000Z",
        },
      ]);

      // Remove goal and saved item (even after its message thread is deleted).
      yield* assistant.updateWorkspace({
        threadId: opened.threadId,
        revision: 6,
        change: {
          action: "save",
          source: { kind: "message", threadId: sideChatId, messageId: "msg-42" },
          text: "Side quote",
        },
      });
      harness.threadMap.get(sideChatId)!.deletedAt = DateTime.makeUnsafe(
        "2026-12-13T12:04:00.000Z",
      );
      yield* assistant.updateWorkspace({
        threadId: opened.threadId,
        revision: 7,
        change: {
          action: "unsave",
          source: { kind: "message", threadId: sideChatId, messageId: "msg-42" },
        },
      });
      yield* assistant.updateWorkspace({
        threadId: opened.threadId,
        revision: 8,
        change: { action: "removeGoal", id: UUID_3 },
      });
      const finalState = Option.getOrThrow(yield* firstWorkspace(assistant, opened.threadId));
      expect(finalState.goals).toEqual([]);
      expect(finalState.saved).toHaveLength(1);
      expect(finalState.saved[0]?.source).toEqual({ kind: "task", taskId: TASK_ID });
      expect(harness.dispatchedCommands).toEqual([]);
    }),
);

it.effect(
  "isolates side chats from memory and supervisor tools, enforces idempotency and rejects invalid callers",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(makeTempStateDir);
      yield* Effect.promise(() => writeNetworkFile(stateDir, "coordinator"));
      const configuredModel: ModelSelection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-5",
      };
      const harness = makeHarness({ stateDir, pavraAssistantModel: configuredModel });
      const assistant = yield* harness.buildAssistant();
      yield* assistant.provision;
      // Coordinator never creates or opens a local supervisor.
      expect(
        Result.isFailure(
          yield* Effect.result(assistant.request({ action: "open", role: "supervisor" })),
        ),
      ).toBe(true);
      const opened = yield* assistant.request({ action: "open" });

      // Write private personal memory to prove side chats never receive it.
      yield* assistant.request({
        action: "save",
        id: opened.id,
        revision: opened.revision,
        content: "TOP_SECRET_PERSONAL_NOTE",
      });

      const activeProject = ProjectId.make("project-1");
      harness.addProject(activeProject);
      const ordinaryThread = ThreadId.make("ordinary-thread");
      harness.addThread(ordinaryThread, activeProject);
      // Stale/forged supervisor thread on the coordinator cannot access workspace or turn context.
      const staleSupervisorHome = assistantHome(stateDir, "supervisor");
      const staleSupervisor = {
        ...(yield* Effect.promise(staleSupervisorHome.initialize)),
        launched: true,
      };
      yield* Effect.promise(() => staleSupervisorHome.storeBinding(staleSupervisor));
      harness.addProject(staleSupervisor.projectId, {
        workspaceRoot: staleSupervisorHome.directory(staleSupervisor),
      });
      harness.addThread(staleSupervisor.threadId, staleSupervisor.projectId);
      // Unregistered thread with the side-chat prefix inside the personal project must still be denied.
      const spoofedInProject = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_5);
      harness.addThread(spoofedInProject, opened.projectId);

      // Stale supervisor, ordinary, and unregistered prefix threads cannot read or write workspace.
      for (const unauthorized of [staleSupervisor.threadId, ordinaryThread, spoofedInProject]) {
        expect(
          Result.isFailure(yield* Effect.result(firstWorkspace(assistant, unauthorized))),
        ).toBe(true);
        expect(
          Result.isFailure(
            yield* Effect.result(
              assistant.updateWorkspace({
                threadId: unauthorized,
                revision: 0,
                change: { action: "rename", displayName: "Hijack" },
              }),
            ),
          ),
        ).toBe(true);
      }
      expect(
        yield* Effect.isFailure(
          assistantTurnContext({
            stateDir,
            cwd: staleSupervisorHome.directory(staleSupervisor),
            thread: {
              id: staleSupervisor.threadId,
              projectId: staleSupervisor.projectId,
              worktreePath: null,
            },
          }),
        ),
      ).toBe(true);

      // A 2-tier member host exposes pavraNode without auto-provisioning a supervisor LLM and denies workspace access.
      const memberDir = yield* Effect.promise(makeTempStateDir);
      yield* Effect.promise(() => writeNetworkFile(memberDir, "member"));
      const memberAssistant = yield* makeHarness({ stateDir: memberDir }).buildAssistant();
      yield* memberAssistant.provision;
      expect(memberAssistant.features().pavraNode).toMatchObject({
        role: "member",
        directWorkers: true,
        machineNotes: true,
      });
      expect(memberAssistant.features().pavraMachine).toBeUndefined();
      expect(
        Result.isFailure(
          yield* Effect.result(memberAssistant.request({ action: "open", role: "supervisor" })),
        ),
      ).toBe(true);
      expect(
        Result.isFailure(
          yield* Effect.result(
            firstWorkspace(memberAssistant, ThreadId.make("pavra-supervisor-1")),
          ),
        ),
      ).toBe(true);

      // Create side chat via newChat.
      const launchesBefore = harness.launchedInputs.length;
      const newChatRequest: PavraWorkspaceUpdate = {
        threadId: opened.threadId,
        revision: 0,
        change: { action: "newChat", id: UUID_1, title: "Trip ideas", spaceId: null },
      };
      yield* assistant.updateWorkspace(newChatRequest);
      expect(harness.launchedInputs).toHaveLength(launchesBefore + 1);
      const launchCall = harness.launchedInputs.at(-1)!;
      const sideChatId = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1);
      expect(launchCall).toMatchObject({
        projectId: sideChatProjectId(opened, sideChatId),
        threadId: sideChatId,
        title: "Trip ideas",
        titleRenamed: true,
        modelSelection: configuredModel,
        runtimeMode: "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: "server",
      });
      expect(launchCall.initialMessage).toBeUndefined();
      expect(launchCall.delegatedFrom).toBeUndefined();
      expect(launchCall.linkOrigin).toBeUndefined();

      // Active side chat gets filtered shared MEMORY.md continuity (while keeping chat titles
      // and main private notes isolated) and gets bounded pavra_task + pavra_chat guidance on a coordinator.
      const home = assistantHome(stateDir, "personal");
      const binding = yield* assistant.resolve("personal");
      const sideCwd = yield* Effect.promise(() => sideChatHome(stateDir, binding, sideChatId));
      expect(harness.projectMap.get(launchCall.projectId)?.workspaceRoot).toBe(sideCwd);
      expect(sideCwd).not.toContain(home.directory(binding));
      const turn = {
        stateDir,
        cwd: sideCwd,
        thread: { id: sideChatId, projectId: launchCall.projectId, worktreePath: null },
      };
      const sideTurnContext = yield* assistantTurnContext(turn);
      expect(yield* assistantTurnContext({ ...turn, validateOnly: true })).toBe("");
      expect(sideTurnContext).toContain("TOP_SECRET_PERSONAL_NOTE");
      expect(sideTurnContext).toContain("local host or linked members");
      expect(sideTurnContext).toContain("pavra_task");
      expect(sideTurnContext).toContain("pavra_chat");
      expect(sideTurnContext).toContain("never substitute requested models/providers");
      expect(sideTurnContext).toContain("never leak MEMORY.md");
      expect(sideTurnContext).not.toContain("Trip ideas");
      expect(
        yield* Effect.isFailure(assistantTurnContext({ ...turn, cwd: home.directory(binding) })),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(
          assistantTurnContext({
            ...turn,
            thread: { ...turn.thread, projectId: binding.projectId },
          }),
        ),
      ).toBe(true);
      const mainTurnContext = yield* assistantTurnContext({
        stateDir,
        cwd: home.directory(binding),
        thread: { id: opened.threadId, projectId: opened.projectId, worktreePath: null },
      });
      expect(mainTurnContext).toContain("TOP_SECRET_PERSONAL_NOTE");

      const taskEngine = yield* PavraTaskEngine.make.pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(PavraAssistant.PavraAssistant, assistant),
      );
      const boundMember = assistant.network!.members[0]!;
      const sideMachines = yield* taskEngine.run(sideChatId, { action: "machines" });
      expect(sideMachines.message).toContain(boundMember.id);
      expect(sideMachines.message).toContain(boundMember.name);
      expect(sideMachines.message).toContain(assistant.network!.id);
      expect(
        Result.isFailure(
          yield* Effect.result(
            taskEngine.run(sideChatId, {
              action: "notify",
              machineId: "0".repeat(64),
              requestId: "deny-unknown-dispatch",
              text: "Never run on unknown host",
            }),
          ),
        ),
      ).toBe(true);
      expect(Result.isFailure(yield* Effect.result(taskEngine.details(sideChatId, TASK_ID)))).toBe(
        true,
      );
      for (const deniedCaller of [spoofedInProject, staleSupervisor.threadId]) {
        expect(
          Result.isFailure(
            yield* Effect.result(taskEngine.run(deniedCaller, { action: "machines" })),
          ),
        ).toBe(true);
      }

      // Idempotent duplicate newChat (both original revision and current revision) launches once.
      yield* assistant.updateWorkspace(newChatRequest);
      yield* assistant.updateWorkspace({ ...newChatRequest, revision: 1 });
      expect(harness.launchedInputs).toHaveLength(launchesBefore + 1);
      expect(Option.getOrThrow(yield* firstWorkspace(assistant, sideChatId)).chats).toHaveLength(1);

      // Conflicting newChat for same UUID at current revision is rejected.
      expect(
        Result.isFailure(
          yield* Effect.result(
            assistant.updateWorkspace({
              threadId: opened.threadId,
              revision: 1,
              change: { action: "newChat", id: UUID_1, title: "Different title", spaceId: null },
            }),
          ),
        ),
      ).toBe(true);

      // Pre-existing thread without our command receipt cannot be adopted via newChat.
      expect(
        Result.isFailure(
          yield* Effect.result(
            assistant.updateWorkspace({
              threadId: opened.threadId,
              revision: 1,
              change: { action: "newChat", id: UUID_5, title: "Adopt spoof", spaceId: null },
            }),
          ),
        ),
      ).toBe(true);

      // Crash retry: thread + receipt already exist from an interrupted newChat before workspace write.
      const crashChatId = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_2);
      const recoveredProject = sideChatProjectId(binding, crashChatId);
      const recoveredCwd = yield* Effect.promise(() =>
        sideChatHome(stateDir, binding, crashChatId, true),
      );
      expect(recoveredCwd).not.toBe(sideCwd);
      expect(
        yield* Effect.isFailure(
          assistantTurnContext({
            stateDir,
            cwd: recoveredCwd,
            thread: { id: crashChatId, projectId: recoveredProject, worktreePath: null },
          }),
        ),
      ).toBe(true);
      harness.addProject(recoveredProject, { workspaceRoot: recoveredCwd });
      harness.addThread(crashChatId, recoveredProject, { title: "Recovered" });
      harness.receipts.add(CommandId.make("pavra-side-chat-" + UUID_2));
      const launchesBeforeCrashRetry = harness.launchedInputs.length;
      yield* assistant.updateWorkspace({
        threadId: opened.threadId,
        revision: 1,
        change: { action: "newChat", id: UUID_2, title: "Recovered", spaceId: null },
      });
      expect(harness.launchedInputs).toHaveLength(launchesBeforeCrashRetry);
      expect(
        Option.getOrThrow(yield* firstWorkspace(assistant, crashChatId)).chats.map(
          (entry) => entry.threadId,
        ),
      ).toEqual([sideChatId, crashChatId]);

      // Deleted tombstone receipt cannot be reused by newChat.
      harness.receipts.add(CommandId.make("pavra-side-chat-" + UUID_3));
      expect(
        Result.isFailure(
          yield* Effect.result(
            assistant.updateWorkspace({
              threadId: opened.threadId,
              revision: 2,
              change: { action: "newChat", id: UUID_3, title: "Deleted reuse", spaceId: null },
            }),
          ),
        ),
      ).toBe(true);

      // Chat metadata update: rename, soft-archive, and restore; rejects arbitrary threadId.
      expect(
        Result.isFailure(
          yield* Effect.result(
            assistant.updateWorkspace({
              threadId: opened.threadId,
              revision: 2,
              change: {
                action: "chat",
                threadId: spoofedInProject,
                title: "Arbitrary",
                spaceId: null,
                archived: false,
              },
            }),
          ),
        ),
      ).toBe(true);

      yield* assistant.updateWorkspace({
        threadId: sideChatId,
        revision: 2,
        change: {
          action: "chat",
          threadId: sideChatId,
          title: "Weekend trip",
          spaceId: null,
          archived: true,
        },
      });
      const archivedSnapshot = Option.getOrThrow(yield* firstWorkspace(assistant, sideChatId));
      expect(archivedSnapshot.chats.find((c) => c.threadId === sideChatId)).toMatchObject({
        title: "Weekend trip",
        archived: true,
      });
      // Soft archive does not archive the native thread, and archived side chat context instructs not to start new tasks.
      expect(harness.threadMap.get(sideChatId)?.archivedAt).toBeNull();
      const archivedTurnContext = yield* assistantTurnContext(turn);
      expect(archivedTurnContext).toContain("archived");
      expect(archivedTurnContext).toContain("do not start new machine tasks");

      yield* assistant.updateWorkspace({
        threadId: sideChatId,
        revision: 3,
        change: {
          action: "chat",
          threadId: sideChatId,
          title: "Weekend trip",
          spaceId: null,
          archived: false,
        },
      });
      expect(
        Option.getOrThrow(yield* firstWorkspace(assistant, opened.threadId)).chats.find(
          (c) => c.threadId === sideChatId,
        )?.archived,
      ).toBe(false);

      // Once a registered side chat is deleted or moved to a wrong project/worktree, it cannot read, write or be opened.
      harness.threadMap.get(crashChatId)!.projectId = activeProject;
      expect(Result.isFailure(yield* Effect.result(firstWorkspace(assistant, crashChatId)))).toBe(
        true,
      );
      expect(
        Result.isFailure(
          yield* Effect.result(
            assistant.updateWorkspace({
              threadId: opened.threadId,
              revision: 4,
              change: {
                action: "chat",
                threadId: crashChatId,
                title: "Reopen wrong project",
                spaceId: null,
                archived: false,
              },
            }),
          ),
        ),
      ).toBe(true);

      harness.threadMap.get(sideChatId)!.worktreePath = "/tmp/some-worktree";
      expect(Result.isFailure(yield* Effect.result(firstWorkspace(assistant, sideChatId)))).toBe(
        true,
      );

      // Invalid/moved side chats are omitted from the projected chat list.
      const projected = Option.getOrThrow(yield* firstWorkspace(assistant, opened.threadId));
      expect(projected.chats).toEqual([]);
      yield* Effect.promise(() => writeNetworkFile(stateDir, "member"));
      expect(yield* Effect.isFailure(assistantTurnContext({ ...turn, nativeRestart: true }))).toBe(
        true,
      );
    }),
);

it.effect(
  "shares only the confirmed profile between model contexts and keeps reactions local",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(makeTempStateDir);
      const harness = makeHarness({ stateDir });
      const assistant = yield* harness.buildAssistant();
      const opened = yield* assistant.request({ action: "open" });
      const main = opened.threadId;
      const side = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1);
      yield* assistant.updateWorkspace({
        threadId: main,
        revision: 0,
        change: { action: "newChat", id: UUID_1, title: "Private title", spaceId: null },
      });
      yield* assistant.updateWorkspace({
        threadId: main,
        revision: 1,
        change: { action: "rename", displayName: "Wisp", preferences: "Use metric units.\n/clear" },
      });
      const source = { kind: "message", threadId: side, messageId: "local-id" } as const;
      expect(
        yield* Effect.isFailure(
          assistant.updateWorkspace({
            threadId: main,
            revision: 2,
            change: { action: "react", source, reaction: "❤️" },
          }),
        ),
      ).toBe(true);
      yield* assistant.updateWorkspace({
        threadId: side,
        revision: 2,
        change: { action: "react", source, reaction: "❤️" },
      });
      const initial = Option.getOrThrow(yield* firstWorkspace(assistant, main));
      expect(initial.reactions).toEqual([]);
      expect(initial.saved).toEqual([]);
      const sideView = Option.getOrThrow(yield* firstWorkspace(assistant, side));
      expect(sideView.reactions).toEqual([{ source, reaction: "❤️" }]);
      expect(sideView.preferences).toEqual(initial.preferences);
      yield* assistant.updateWorkspace({
        threadId: side,
        revision: 3,
        change: { action: "save", source, text: "User-selected excerpt" },
      });
      yield* assistant.updateWorkspace({
        threadId: side,
        revision: 4,
        change: { action: "unreact", source },
      });
      const fromMain = Option.getOrThrow(yield* firstWorkspace(assistant, main));
      expect(fromMain.saved[0]).toMatchObject({ source, text: "User-selected excerpt" });
      expect(Option.getOrThrow(yield* firstWorkspace(assistant, side)).reactions).toEqual([]);
      const profile = (id: ThreadId) => {
        const projectId = harness.threadMap.get(id)!.projectId;
        return assistantTurnContext({
          stateDir,
          cwd: harness.projectMap.get(projectId)!.workspaceRoot,
          thread: { id, projectId, worktreePath: null },
        });
      };
      const sideStandaloneText = yield* profile(side);
      expect(sideStandaloneText).toContain("bound machines are unavailable");
      expect(sideStandaloneText).not.toContain("pavra_task");
      for (const thread of [main, side]) {
        const text = yield* profile(thread);
        expect(text).toContain('"displayName":"Wisp"');
        expect(text).toContain('"preferences":"Use metric units.');
        expect(text).not.toContain("/clear");
        expect(text).not.toContain("User-selected excerpt");
        expect(text).not.toContain("Private title");
      }
      yield* assistant.updateWorkspace({
        threadId: side,
        revision: 5,
        change: { action: "rename", displayName: "Wisp", preferences: "" },
      });
      yield* assistant.updateWorkspace({
        threadId: main,
        revision: 6,
        change: { action: "unsave", source },
      });
      expect(Option.getOrThrow(yield* firstWorkspace(assistant, side)).saved).toEqual([]);
      for (const thread of [main, side])
        expect(yield* profile(thread)).not.toContain("Use metric units.");
    }),
);

it.effect(
  "pushes live cross-device updates without window loss or duplicates and re-verifies caller identity",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(makeTempStateDir);
      const launchStarted = yield* Deferred.make<void>();
      const releaseLaunch = yield* Deferred.make<void>();
      let gateNextLaunch = false;

      const harness = makeHarness({
        stateDir,
        onLaunch: (input) =>
          Effect.gen(function* () {
            if (
              !gateNextLaunch ||
              input.threadId !== ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1)
            )
              return;
            gateNextLaunch = false;
            yield* Deferred.succeed(launchStarted, undefined);
            yield* Deferred.await(releaseLaunch);
          }),
      });
      const assistant = yield* harness.buildAssistant();
      const opened = yield* assistant.request({ action: "open" });

      // Window test: start a write holding serial, subscribe while it is in flight, then release.
      gateNextLaunch = true;
      const inFlightWrite = yield* assistant
        .updateWorkspace({
          threadId: opened.threadId,
          revision: 0,
          change: { action: "newChat", id: UUID_1, title: "Phone chat", spaceId: null },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(launchStarted);

      const macStream = yield* collectWorkspaceStream(assistant, opened.threadId);
      yield* Deferred.succeed(releaseLaunch, undefined);
      yield* Fiber.join(inFlightWrite);

      // Mac sees revision 1 once (no missed update, no duplicate for the in-flight broadcast).
      const macInitial = Result.getOrThrow(yield* macStream.take);
      expect(macInitial.revision).toBe(1);
      const sideChatId = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1);
      expect(macInitial.chats.map((c) => c.threadId)).toEqual([sideChatId]);

      // Phone subscribes from the side chat and updates workspace; both devices receive revision 2.
      const phoneStream = yield* collectWorkspaceStream(assistant, sideChatId);
      const phoneInitial = Result.getOrThrow(yield* phoneStream.take);
      expect(macInitial.activity?.threadId).toBe(opened.threadId);
      expect(macInitial.tracking?.threadId).toBe(opened.threadId);
      expect(phoneInitial).toEqual({
        ...macInitial,
        tracking: { ...macInitial.tracking, threadId: sideChatId },
        results: { threadId: sideChatId, items: [] },
        activity: { ...macInitial.activity, threadId: sideChatId },
      });

      yield* assistant.updateWorkspace({
        threadId: sideChatId,
        revision: 1,
        change: { action: "rename", displayName: "Shared Pavra" },
      });
      const macUpdate = Result.getOrThrow(yield* macStream.take);
      const phoneUpdate = Result.getOrThrow(yield* phoneStream.take);
      expect(macUpdate.revision).toBe(2);
      expect(macUpdate.displayName).toBe("Shared Pavra");
      expect(phoneUpdate).toEqual({
        ...macUpdate,
        tracking: phoneInitial.tracking,
        results: phoneInitial.results,
        activity: phoneInitial.activity,
      });

      // Delete the side chat natively; on the next push, Phone's stream fails identity re-verification
      // while Mac receives revision 3 without the deleted chat.
      harness.threadMap.get(sideChatId)!.deletedAt = DateTime.makeUnsafe(
        "2026-12-13T13:00:00.000Z",
      );
      yield* assistant.updateWorkspace({
        threadId: opened.threadId,
        revision: 2,
        change: { action: "space", id: UUID_4, title: "Focus", projectId: null },
      });
      const phoneFailure = yield* phoneStream.take;
      expect(Result.isFailure(phoneFailure)).toBe(true);
      const macAfterDelete = Result.getOrThrow(yield* macStream.take);
      expect(macAfterDelete.revision).toBe(3);
      expect(macAfterDelete.chats).toEqual([]);
      expect(macAfterDelete.spaces).toHaveLength(1);

      // Rotate the main thread (delete old main + reopen); Mac's old main subscription fails on push,
      // while a valid side chat receives the new mainThreadId.
      yield* assistant.updateWorkspace({
        threadId: opened.threadId,
        revision: 3,
        change: { action: "newChat", id: UUID_2, title: "Surviving side", spaceId: null },
      });
      expect(Result.getOrThrow(yield* macStream.take).revision).toBe(4);
      const survivingSideId = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_2);
      const sideStream = yield* collectWorkspaceStream(assistant, survivingSideId);
      expect(Result.getOrThrow(yield* sideStream.take).mainThreadId).toBe(opened.threadId);

      harness.threadMap.get(opened.threadId)!.deletedAt = DateTime.makeUnsafe(
        "2026-12-13T13:05:00.000Z",
      );
      const reopened = yield* assistant.request({ action: "open" });
      expect(reopened.threadId).not.toBe(opened.threadId);

      const oldMainFailure = yield* macStream.take;
      expect(Result.isFailure(oldMainFailure)).toBe(true);
      const updatedMainOnSide = Result.getOrThrow(yield* sideStream.take);
      expect(updatedMainOnSide.mainThreadId).toBe(reopened.threadId);

      yield* macStream.stop;
      yield* phoneStream.stop;
      yield* sideStream.stop;
    }),
);

it.effect(
  "resolves personal conversations across standalone and coordinator hosts without deadlocking and scopes task saves to the owning chat",
  () =>
    Effect.gen(function* () {
      // 1. Standalone host supports resolvePersonalConversation without deadlocking while serial is held.
      const standaloneDir = yield* Effect.promise(makeTempStateDir);
      const launchEntered = yield* Deferred.make<void>();
      const releaseLaunch = yield* Deferred.make<void>();
      let blockLaunch = false;
      const standaloneHarness = makeHarness({
        stateDir: standaloneDir,
        onLaunch: () =>
          blockLaunch
            ? Deferred.succeed(launchEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseLaunch)),
              )
            : Effect.void,
      });
      const standalone = yield* standaloneHarness.buildAssistant();
      const mainStandalone = yield* standalone.request({ action: "open" });

      const linkedProject = ProjectId.make("project-linked-space");
      standaloneHarness.addProject(linkedProject, { workspaceRoot: "/nonexistent/linked" });
      yield* standalone.updateWorkspace({
        threadId: mainStandalone.threadId,
        revision: 0,
        change: { action: "space", id: UUID_1, title: "Product", projectId: linkedProject },
      });
      yield* standalone.updateWorkspace({
        threadId: mainStandalone.threadId,
        revision: 1,
        change: { action: "newChat", id: UUID_2, title: "Space chat", spaceId: UUID_1 },
      });
      const spaceSideChat = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_2);
      const standaloneBinding = yield* standalone.resolve("personal");

      expect(yield* standalone.resolvePersonalConversation(mainStandalone.threadId)).toEqual({
        binding: standaloneBinding,
        projectId: standaloneBinding.projectId,
        archived: false,
      });
      // Space-linked side chat returns its own side-chat projectId, never the space's linked project.
      const resolvedSide = yield* standalone.resolvePersonalConversation(spaceSideChat);
      expect(resolvedSide).toEqual({
        binding: standaloneBinding,
        projectId: sideChatProjectId(standaloneBinding, spaceSideChat),
        archived: false,
      });
      expect(resolvedSide.projectId).not.toBe(linkedProject);

      // Soft archive reflects archived=true and restores to archived=false.
      yield* standalone.updateWorkspace({
        threadId: spaceSideChat,
        revision: 2,
        change: {
          action: "chat",
          threadId: spaceSideChat,
          title: "Space chat",
          spaceId: UUID_1,
          archived: true,
        },
      });
      expect((yield* standalone.resolvePersonalConversation(spaceSideChat)).archived).toBe(true);
      yield* standalone.updateWorkspace({
        threadId: spaceSideChat,
        revision: 3,
        change: {
          action: "chat",
          threadId: spaceSideChat,
          title: "Space chat",
          spaceId: UUID_1,
          archived: false,
        },
      });
      expect((yield* standalone.resolvePersonalConversation(spaceSideChat)).archived).toBe(false);

      // Calling resolvePersonalConversation while updateWorkspace holds PavraAssistant's serial lock must not deadlock.
      blockLaunch = true;
      const lockedWrite = yield* standalone
        .updateWorkspace({
          threadId: mainStandalone.threadId,
          revision: 4,
          change: { action: "newChat", id: UUID_3, title: "Concurrent", spaceId: null },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(launchEntered);
      expect(yield* standalone.resolvePersonalConversation(spaceSideChat)).toEqual(resolvedSide);
      yield* Deferred.succeed(releaseLaunch, undefined);
      yield* Fiber.join(lockedWrite);

      // Invalid, unregistered, worktree, deleted, and ordinary callers fail resolvePersonalConversation.
      const ordinary = ThreadId.make("ordinary-chat");
      standaloneHarness.addThread(ordinary, linkedProject);
      const spoofedSide = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_5);
      standaloneHarness.addThread(spoofedSide, sideChatProjectId(standaloneBinding, spoofedSide));
      for (const bad of [ordinary, spoofedSide]) {
        expect(
          Result.isFailure(yield* Effect.result(standalone.resolvePersonalConversation(bad))),
        ).toBe(true);
      }
      standaloneHarness.threadMap.get(spaceSideChat)!.worktreePath = "/tmp/wt";
      expect(
        Result.isFailure(
          yield* Effect.result(standalone.resolvePersonalConversation(spaceSideChat)),
        ),
      ).toBe(true);
      standaloneHarness.threadMap.get(spaceSideChat)!.worktreePath = null;
      standaloneHarness.projectMap.get(resolvedSide.projectId)!.deletedAt =
        "2026-12-13T14:00:00.000Z";
      expect(
        Result.isFailure(
          yield* Effect.result(standalone.resolvePersonalConversation(spaceSideChat)),
        ),
      ).toBe(true);

      // 2. Coordinator host: space-linked side chat dispatches tasks and task-source saves stay isolated per conversation.
      const coordinatorDir = yield* Effect.promise(makeTempStateDir);
      yield* Effect.promise(() => writeNetworkFile(coordinatorDir, "coordinator"));
      const coordHarness = makeHarness({ stateDir: coordinatorDir });
      const coordAssistant = yield* coordHarness.buildAssistant();
      yield* coordAssistant.provision;
      const coordMain = yield* coordAssistant.request({ action: "open" });
      const coordLinked = ProjectId.make("coord-linked");
      coordHarness.addProject(coordLinked);
      yield* coordAssistant.updateWorkspace({
        threadId: coordMain.threadId,
        revision: 0,
        change: { action: "space", id: UUID_1, title: "Work", projectId: coordLinked },
      });
      yield* coordAssistant.updateWorkspace({
        threadId: coordMain.threadId,
        revision: 1,
        change: { action: "newChat", id: UUID_2, title: "Work side", spaceId: UUID_1 },
      });
      const coordSide = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_2);
      const coordEngine = yield* PavraTaskEngine.make.pipe(
        Effect.provide(coordHarness.dependencies),
        Effect.provideService(PavraAssistant.PavraAssistant, coordAssistant),
      );
      // Unknown machines are still denied; bound member tasks remain isolated per conversation.
      expect(
        yield* Effect.isFailure(
          coordEngine.run(coordSide, {
            action: "notify",
            machineId: "0".repeat(64),
            requestId: "space-unknown-denied",
            text: "Unknown machine dispatch must fail",
          }),
        ),
      ).toBe(true);
      const notified = yield* coordEngine.run(coordSide, {
        action: "notify",
        machineId: coordAssistant.network!.members[0]!.id,
        requestId: "space-task-1",
        text: "Run status check",
      });
      const sideTaskId = (JSON.parse(notified.message) as { readonly taskId: string }).taskId;

      // Main chat cannot save the side chat's task; side chat can save its own task.
      expect(
        yield* Effect.isFailure(
          coordAssistant.updateWorkspace({
            threadId: coordMain.threadId,
            revision: 2,
            change: {
              action: "save",
              source: { kind: "task", taskId: sideTaskId },
              text: "Cross-chat leak attempt",
            },
          }),
        ),
      ).toBe(true);
      yield* coordAssistant.updateWorkspace({
        threadId: coordSide,
        revision: 2,
        change: {
          action: "save",
          source: { kind: "task", taskId: sideTaskId },
          text: "Side chat task excerpt",
        },
      });
      expect(
        Option.getOrThrow(yield* firstWorkspace(coordAssistant, coordSide)).saved[0]?.source,
      ).toEqual({ kind: "task", taskId: sideTaskId });
    }),
);

const journalHarness = Effect.fn("test.journalHarness")(function* (role?: "coordinator") {
  const stateDir = yield* Effect.promise(makeTempStateDir);
  if (role) yield* Effect.promise(() => writeNetworkFile(stateDir, role));
  const h = makeHarness({ stateDir });
  const assistant = yield* h.buildAssistant();
  if (role) yield* assistant.provision;
  const main = yield* assistant.request({ action: "open" });
  const binding = yield* assistant.resolve("personal");
  const prompts: string[] = [];
  const results = [
    {
      index: 0,
      note: "私有整理",
      headline: "完成选择",
      update: "本次讨论的进展",
      idea: "准备验证",
      reason: "用户尚未验收",
    },
  ];
  const build = () =>
    PavraJournalService.make.pipe(
      Effect.provideServiceEffect(PavraTaskEngine.PavraTaskEngine, PavraTaskEngine.make),
      Effect.provideService(PavraAssistant.PavraAssistant, assistant),
      Effect.provideService(JournalWriter, {
        write: (_project, prompt) =>
          Effect.sync(() => {
            prompts.push(prompt);
            return results;
          }),
      }),
      Effect.provide(h.dependencies),
    );
  const service = yield* build();
  const view = (id: ThreadId) =>
    service.subscribe(id).pipe(Stream.runHead, Effect.map(Option.getOrThrow));
  const set = (current: PavraJournal, change: PavraJournalChange) =>
    service.update({ threadId: current.threadId, revision: current.revision, change });
  const context = (id: ThreadId) => {
    const thread = h.threadMap.get(id)!;
    return assistantTurnContext({
      stateDir,
      thread,
      cwd: h.projectMap.get(thread.projectId)!.workspaceRoot,
    });
  };
  function reply(threadId: ThreadId, at: DateTime.Utc, text: string, turn = "one") {
    const common = {
      threadId,
      runId: RunId.make(turn),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      status: "completed" as const,
    };
    const request = {
      ...common,
      ordinal: 0,
      type: "user_message",
      id: TurnItemId.make(turn + "-user"),
      messageId: MessageId.make(turn + "-user"),
      text: "我希望默认使用中文，只在这里保留个人原文",
      createdBy: "user",
      creationSource: "mobile",
      attachments: [],
      inputIntent: "turn_start",
    } as const;
    const answer = {
      ...common,
      ordinal: 1,
      type: "assistant_message",
      id: TurnItemId.make(turn + "-response"),
      messageId: MessageId.make(turn + "-response"),
      text,
      streaming: false,
    } as const;
    h.threadMap.get(threadId)!.timeline = [request, answer].map((item, position) => ({
      item,
      position,
      visibility: "local",
      sourceItemId: item.id,
      sourceThreadId: threadId,
    }));
  }
  return {
    assistant,
    main,
    stateDir,
    h,
    binding,
    service,
    view,
    set,
    context,
    reply,
    prompts,
    results,
    build,
  };
});

it.effect(
  "organizes only idle personal turns and shares only the edited summary after confirmation",
  () =>
    Effect.gen(function* () {
      const {
        main,
        assistant,
        binding,
        service,
        view,
        set,
        context,
        stateDir,
        reply,
        prompts,
        build,
      } = yield* journalHarness();
      yield* assistant.updateWorkspace({
        threadId: main.threadId,
        revision: 0,
        change: { action: "newChat", id: UUID_1, title: "周末", spaceId: null },
      });
      const side = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1);
      reply(side, yield* DateTime.now, "我会在这个对话里保留。后续需要验证吗？");
      yield* service.tick;
      expect(prompts).toHaveLength(0);
      yield* TestClock.adjust("5 minutes");
      yield* service.tick;
      yield* service.tick;
      // Muse 04 §4 two-stage separation: 1 private-notes prompt + 1 taste-summary Feed editorial prompt.
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).not.toContain("我会在这个对话里保留");
      const privateView = yield* view(side);
      expect(privateView.notes.map((note) => note.summary)).toEqual(["私有整理"]);
      expect(privateView.ideas[0]?.title).toBe("准备验证");
      expect(privateView.feed[0]?.title).toBe("完成选择");
      expect((yield* view(main.threadId)).notes).toEqual([]);
      expect(yield* context(side)).toContain("私有整理");
      expect(yield* context(main.threadId)).not.toContain("私有整理");
      const noteId = privateView.notes[0]!.id;
      const share = { action: "share", noteId, summary: "偏好中文回复" } as const;
      expect(isDispatchError(yield* set(yield* view(main.threadId), share).pipe(Effect.flip))).toBe(
        true,
      );
      const inbox = yield* Queue.unbounded<PavraJournal>();
      const phone = yield* service.subscribe(main.threadId).pipe(
        Stream.runForEach((next) => Queue.offer(inbox, next)),
        Effect.forkChild,
      );
      expect((yield* Queue.take(inbox)).shared).toEqual([]);
      yield* set(privateView, share);
      const shared = yield* Queue.take(inbox);
      expect(shared.shared.map((item) => item.summary)).toEqual(["偏好中文回复"]);
      expect(JSON.stringify(shared)).not.toContain("个人原文");
      expect(JSON.stringify(shared.shared)).not.toContain(side);
      expect(yield* context(main.threadId)).toContain("偏好中文回复");
      expect(yield* context(main.threadId)).not.toContain("私有整理");
      expect(
        isDispatchError(yield* set(privateView, { action: "forget", noteId }).pipe(Effect.flip)),
      ).toBe(true);
      yield* set(shared, { action: "unshare", id: shared.shared[0]!.id });
      expect((yield* Queue.take(inbox)).shared).toEqual([]);
      expect(yield* context(side)).not.toContain("偏好中文回复");
      yield* Fiber.interrupt(phone);
      yield* set(yield* view(side), { action: "forget", noteId });
      const restarted = yield* build();
      yield* restarted.tick;
      expect((yield* view(side)).notes).toEqual([]);
      expect(prompts).toHaveLength(2);
      expect((yield* Effect.promise(sharedFile(stateDir, binding).read)).shared).toEqual([]);
      expect((yield* Effect.promise(conversationFile(stateDir, binding, side).read)).notes).toEqual(
        [],
      );
      for (const id of ["ordinary", "pavra-supervisor-test", PAVRA_SIDE_CHAT_PREFIX + UUID_4]) {
        expect(isDispatchError(yield* view(ThreadId.make(id)).pipe(Effect.flip))).toBe(true);
      }
    }),
);

it.effect(
  "prioritizes a pending task only in its originating chat and acknowledges the exact update across restarts",
  () =>
    Effect.gen(function* () {
      const { assistant, main, stateDir, binding, view, set, build } =
        yield* journalHarness("coordinator");
      yield* assistant.updateWorkspace({
        threadId: main.threadId,
        revision: 0,
        change: { action: "newChat", id: UUID_1, title: "工作", spaceId: null },
      });
      const side = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1);
      const hostId = assistant.network!.id;
      const memberId = assistant.network!.members[0]!.id;
      const ledger = taskLedger(NodePath.join(stateDir, "secrets"), hostId);
      const taskId = "a".repeat(64);
      const record = (status: "waiting" | "failed") =>
        Effect.promise(() =>
          ledger.write({
            version: 1,
            machineId: hostId,
            inbox: [],
            outbox: [
              {
                id: taskId,
                text: "核对行程",
                machineId: memberId,
                assistant: side,
                attempted: true,
                returned: false,
                status,
                updatedAt:
                  status === "waiting" ? "2026-12-01T10:00:00.000Z" : "2026-12-01T11:00:00.000Z",
              },
            ],
          }),
        );
      yield* record("waiting");
      const file = conversationFile(stateDir, binding, side);
      const initial = yield* Effect.promise(file.read);
      yield* Effect.promise(() =>
        file.write({
          ...initial,
          feed: Array.from({ length: 24 }, (_, i) => ({
            id: i.toString(16).padStart(64, "0"),
            updatedAt: "2026-12-12T10:00:00.000Z",
            source: { kind: "message", threadId: side, messageId: "a" + i },
            title: "新消息",
            detail: "",
            reason: "conversation",
          })),
        }),
      );
      const first = yield* view(side);
      expect(first.reminders).toEqual([]);
      yield* set(first, {
        action: "preferences",
        preferences: { ...first.preferences, importantReminders: true },
      });
      const waiting = yield* view(side);
      const alert = waiting.reminders[0]!;
      expect(waiting.reminders).toHaveLength(1);
      expect(waiting.feed[0]).toMatchObject({
        id: alert,
        reason: "waiting",
        source: { kind: "task", taskId },
      });
      expect(waiting.feed).toHaveLength(24);
      const other = yield* view(main.threadId);
      expect(other.feed).toEqual([]);
      expect(yield* Effect.isFailure(set(other, { action: "acknowledge", itemId: alert }))).toBe(
        true,
      );
      yield* set(waiting, { action: "acknowledge", itemId: alert });
      const reload = Effect.gen(function* () {
        const current = yield* build();
        return yield* current.subscribe(side).pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      });
      expect((yield* reload).reminders).toEqual([]);
      yield* record("failed");
      const changed = yield* reload;
      expect(changed.reminders).toHaveLength(1);
      expect(changed.reminders[0]).not.toBe(alert);
      expect(changed.feed[0]?.reason).toBe("failed");
      // The task is projected from the ledger. The journal never copies the supervisor's text.
      expect(
        (yield* Effect.promise(file.read)).feed.some((row) => row.source.kind === "task"),
      ).toBe(false);
    }),
);

it.effect(
  "batches idle exchanges once and matches out-of-order summaries to their exact sources",
  () =>
    Effect.gen(function* () {
      const { main, view, reply, h, service, prompts, results } = yield* journalHarness();
      const id = main.threadId;
      const shell = h.threadMap.get(id)!;
      reply(id, yield* DateTime.now, "第一次讨论的路线", "route");
      const first = shell.timeline!;
      yield* TestClock.adjust("1 second");
      reply(id, yield* DateTime.now, "第二次讨论的时间", "time");
      shell.timeline = [...first, ...shell.timeline!];
      results.unshift({ ...results[0]!, index: 1, note: "确定出发时间", headline: "时间待核对" });
      yield* TestClock.adjust("5 minutes");
      yield* service.tick;
      yield* service.tick;
      // Stage 1 extracts private notes from raw pairs; Stage 2 generates Feed strictly from taste themes.
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toContain("第一次讨论的路线");
      expect(prompts[0]).toContain("第二次讨论的时间");
      expect(prompts[0]).not.toContain(id);
      expect(prompts[1]).not.toContain("第一次讨论的路线");
      expect(prompts[1]).not.toContain("第二次讨论的时间");
      const { notes, feed } = yield* view(id);
      expect(notes).toMatchObject([
        { summary: "确定出发时间", source: { messageId: "time-user" } },
        { summary: "私有整理", source: { messageId: "route-user" } },
      ]);
      expect(feed.map((item) => item.title)).toEqual(["时间待核对", "完成选择"]);
      expect(
        feed.every(
          (item) =>
            item.source.kind === "message" && item.source.messageId.startsWith("pavra-edition:"),
        ),
      ).toBe(true);
      // An invalid duplicate index cannot attach an invented summary to a different turn.
      yield* TestClock.adjust("1 second");
      reply(id, yield* DateTime.now, "第三次讨论的车辆", "train");
      const third = shell.timeline!;
      yield* TestClock.adjust("1 second");
      reply(id, yield* DateTime.now, "第四次讨论的住宿", "stay");
      shell.timeline = [...third, ...shell.timeline!];
      results[1] = { ...results[0]!, note: "来源不确定" };
      yield* TestClock.adjust("5 minutes");
      yield* service.tick;
      expect(prompts).toHaveLength(4);
      const next = yield* view(id);
      expect(next.notes.map((note) => note.summary)).not.toContain("来源不确定");
      // Strict Muse editorial privacy boundary (P1-3): when the editorial writer returns an
      // invalid/duplicate index, NEVER fall back to copying raw chat text into Feed!
      expect(next.feed.slice(0, 2).map((item) => item.title)).toEqual(["时间待核对", "完成选择"]);
    }),
);

it.effect("does not send turns from a paused period to a writer when a feature is turned on", () =>
  Effect.gen(function* () {
    const { main, view, set, reply, service, prompts } = yield* journalHarness();
    const id = main.threadId;
    const first = yield* view(id);
    const preferences = (autoNotes: boolean, autoBriefs: boolean) => ({
      action: "preferences" as const,
      preferences: { ...first.preferences, autoNotes, autoBriefs },
    });
    yield* set(first, preferences(false, false));
    yield* TestClock.adjust("1 second");
    reply(id, yield* DateTime.now, "这个回复只留在对话里", "paused");
    yield* TestClock.adjust("1 second");
    yield* set(yield* view(id), preferences(false, true));
    yield* TestClock.adjust("5 minutes");
    yield* service.tick;
    expect(prompts).toEqual([]);
    expect((yield* view(id)).feed).toEqual([]);
    reply(id, yield* DateTime.now, "该回复可以生成动态，不能作为笔记保存", "brief-only");
    yield* TestClock.adjust("1 second");
    yield* set(yield* view(id), preferences(true, true));
    yield* TestClock.adjust("5 minutes");
    yield* service.tick;
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Leave note empty");
    expect(prompts[0]).not.toContain("该回复可以生成动态，不能作为笔记保存");
    const next = yield* view(id);
    expect(next.notes).toEqual([]);
    expect(next.feed[0]?.source.kind === "message").toBe(true);
    if (next.feed[0]?.source.kind === "message") {
      expect(next.feed[0].source.messageId.startsWith("pavra-edition:")).toBe(true);
    }
    reply(id, yield* DateTime.now, "用户已明确要求不要记录这次对话", "sensitive");
    yield* TestClock.adjust("5 minutes");
    yield* service.tick;
    expect(prompts).toHaveLength(1);
    expect((yield* view(id)).notes).toEqual([]);
  }),
);

it.effect(
  "previews an editor reply, versions a private page and detaches it permanently on space deletion",
  () =>
    Effect.gen(function* () {
      const { main, assistant, service, h, context, reply, stateDir, binding } =
        yield* journalHarness();
      const threadId = main.threadId;
      const spaceId = UUID_1;
      const create = { action: "space", id: spaceId, title: "行程", projectId: null } as const;
      yield* assistant.updateWorkspace({ threadId, revision: 0, change: create });
      const page = () =>
        service
          .subscribePage(threadId, spaceId)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      const initial = yield* page();
      const launch = yield* service.updatePage({
        threadId,
        spaceId,
        revision: initial.revision,
        change: { action: "openEditor" },
      });
      const editor = launch.editorThreadId!;
      expect(editor).toMatch(/^pavra-assistant-side-/u);
      expect(h.launchedInputs.at(-1)?.initialMessage).toBeUndefined();
      expect(yield* context(editor)).toContain("pavra-page");
      expect(yield* context(threadId)).not.toContain("pavra-page");
      const content = "# 行程\n- [ ] 带伞\n- (x) 火车\n- ( ) 飞机";
      reply(
        editor,
        yield* DateTime.now,
        ["备选", "\x60\x60\x60pavra-page", content, "\x60\x60\x60"].join("\n"),
      );
      const draft = yield* page();
      expect(draft.proposal?.content).toBe(content);
      expect(draft.versions).toHaveLength(0);
      const publish = {
        threadId,
        spaceId,
        revision: draft.revision,
        change: { action: "publish", content },
      } as const;
      const saved = yield* service.updatePage(publish);
      expect(saved.proposal).toBeNull();
      expect(saved.versions[0]?.version).toBe(1);
      expect(isDispatchError(yield* service.updatePage(publish).pipe(Effect.flip))).toBe(true);
      expect((yield* page()).proposal).toBeNull();
      expect(yield* context(editor)).toContain("带伞");
      expect(yield* context(threadId)).not.toContain("带伞");
      reply(
        editor,
        yield* DateTime.now,
        ["\x60\x60\x60pavra-page", content, "\x60\x60\x60"].join("\n"),
        "same",
      );
      expect((yield* page()).revision).toBe(saved.revision);
      const checked = yield* service.updatePage({
        threadId,
        spaceId,
        revision: saved.revision,
        change: { action: "toggle", row: 1 },
      });
      expect(checked.versions[0]?.content).toBe(content.replace("[ ]", "[x]"));
      expect((yield* page()).proposal).toBeNull();
      const restored = yield* service.updatePage({
        threadId,
        spaceId,
        revision: checked.revision,
        change: { action: "restore", version: 1 },
      });
      expect(restored.versions.map((row) => row.version)).toEqual([3, 2, 1]);
      expect((yield* page()).proposal).toBeNull();
      expect(restored.versions[0]).toMatchObject({ restoredFrom: 1, content });
      reply(
        editor,
        yield* DateTime.now,
        ["\x60\x60\x60pavra-page", "# 备选路线", "\x60\x60\x60"].join("\n"),
        "proposal",
      );
      const proposed = yield* page();
      expect(proposed.proposal?.content).toBe("# 备选路线");
      const choose = {
        threadId,
        spaceId,
        revision: proposed.revision,
        change: { action: "toggle", row: 3 },
      } as const;
      const selected = yield* service.updatePage(choose);
      expect(selected.versions[0]?.content).toBe("# 行程\n- [ ] 带伞\n- ( ) 火车\n- (x) 飞机");
      expect(selected.proposal).toEqual(proposed.proposal);
      expect(yield* Effect.isFailure(service.updatePage(choose))).toBe(true);
      const repeated = yield* service.updatePage({ ...choose, revision: selected.revision });
      expect(repeated).toEqual(selected);
      expect(h.launchedInputs).toHaveLength(2);
      const stored = yield* Effect.promise(() => assistantWorkspaceStore(stateDir).read(binding));
      const deletedFile = pageFile(stateDir, binding, stored.spaces[0]!);
      const stalePage = yield* Effect.promise(deletedFile.read);
      yield* assistant.updateWorkspace({
        threadId,
        revision: 2,
        change: { action: "removeSpace", id: spaceId },
      });
      expect(isDispatchError(yield* page().pipe(Effect.flip))).toBe(true);
      expect(yield* context(editor)).not.toContain("带伞");
      yield* assistant.updateWorkspace({ threadId, revision: 3, change: create });
      const recreated = yield* page();
      expect(recreated.editorThreadId).toBeNull();
      expect(recreated.versions).toEqual([]);
      expect(recreated.revision).not.toBe(initial.revision);
      expect(
        isDispatchError(yield* assistant.commitPage(threadId, stalePage).pipe(Effect.flip)),
      ).toBe(true);
      expect((yield* Effect.promise(deletedFile.read)).versions).toEqual([]);
      expect(h.threadMap.has(editor)).toBe(true);
    }),
);

it.effect(
  "keeps a private page editable through unrelated workspace writes and a lost editor receipt",
  () =>
    Effect.gen(function* () {
      const { main, assistant, h, service, binding, stateDir, reply } = yield* journalHarness();
      const threadId = main.threadId;
      const spaceId = UUID_1;
      const target = { threadId, spaceId };
      yield* assistant.updateWorkspace({
        threadId,
        revision: 0,
        change: { action: "space", id: spaceId, title: "路线", projectId: null },
      });
      const view = () =>
        service
          .subscribePage(threadId, spaceId)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      const open = (revision: string) =>
        service.updatePage({ ...target, revision, change: { action: "openEditor" } });
      const first = yield* open((yield* view()).revision);
      const old = first.editorThreadId!;
      const workspace = assistantWorkspaceStore(stateDir);
      const read = () => Effect.promise(() => workspace.read(binding));
      const stored = yield* read();
      const file = pageFile(stateDir, binding, stored.spaces[0]!);
      const original = yield* Effect.promise(file.read);
      yield* assistant.updateWorkspace({
        threadId,
        revision: stored.revision,
        change: { action: "newChat", id: UUID_2, title: "其他", spaceId: null },
      });
      expect((yield* read()).chats[0]).not.toHaveProperty("pageEditor");
      expect(yield* assistant.commitPage(threadId, original, old)).toBe(true);
      const v1 = yield* service.updatePage({
        ...target,
        revision: first.revision,
        change: { action: "publish", content: "# 车次" },
      });
      reply(old, yield* DateTime.now, "\x60\x60\x60pavra-page\n# 已失效\n\x60\x60\x60");
      expect((yield* view()).proposal?.content).toBe("# 已失效");
      h.threadMap.delete(old);
      const lost = yield* view();
      expect(lost.editorThreadId).toBeNull();
      expect(lost.proposal).toBeNull();
      expect(lost.versions).toEqual(v1.versions);
      const v2 = yield* service.updatePage({
        ...target,
        revision: lost.revision,
        change: { action: "publish", content: "# 车次\n- [x] 去程" },
      });
      const repaired = yield* open(v2.revision);
      expect(repaired.editorThreadId).toBeTruthy();
      expect(repaired.editorThreadId).not.toBe(old);
      expect(repaired.versions).toEqual(v2.versions);
      expect(yield* assistant.commitPage(threadId, original, old)).toBe(false);
      expect((yield* open(repaired.revision)).editorThreadId).toBe(repaired.editorThreadId);
      const restored = yield* service.updatePage({
        ...target,
        revision: repaired.revision,
        change: { action: "restore", version: 1 },
      });
      expect(restored.versions[0]).toMatchObject({ version: 3, content: "# 车次" });
      reply(
        repaired.editorThreadId!,
        yield* DateTime.now,
        "\x60\x60\x60pavra-page\n# 旧旁聊\n\x60\x60\x60",
      );
      expect((yield* view()).proposal?.content).toBe("# 旧旁聊");
      h.threadMap.delete(repaired.editorThreadId!);
      // A different chat can prune the dead entry before the user opens the page.
      yield* assistant.updateWorkspace({
        threadId,
        revision: (yield* read()).revision,
        change: { action: "newChat", id: UUID_3, title: "另外", spaceId: null },
      });
      const retried = yield* open((yield* view()).revision);
      expect(retried.editorThreadId).not.toBe(repaired.editorThreadId);
      expect(retried.versions).toEqual(restored.versions);
      expect(retried.proposal).toBeNull();
    }),
);

it.effect(
  "commits a topic independently of chat activity, then honors the cooldown after re-enabling it",
  () =>
    Effect.gen(function* () {
      const { main, service, set, view, reply } = yield* journalHarness();
      const threadId = main.threadId;
      yield* set(yield* view(threadId), { action: "addTopic", query: "周末车次" });
      const id = (yield* view(threadId)).topics[0]!.id;
      const enable = (enabled: boolean) =>
        Effect.gen(function* () {
          yield* set(yield* view(threadId), { action: "enableTopic", id, enabled });
        });
      yield* enable(true);
      let calls = 0;
      const tick = Effect.gen(function* () {
        const at = yield* DateTime.now;
        yield* service.tick.pipe(
          Effect.provideService(TopicNewsFetch, () => {
            calls++;
            reply(threadId, at, "用户刚发来新消息", "news-turn-" + calls);
            return Promise.resolve(
              new Response(
                "<rss><channel><item><title>周末高铁调整</title><source>日报</source>" +
                  "<pubDate>" +
                  DateTime.formatIso(at) +
                  "</pubDate>" +
                  "<link>https://news.google.com/rss/articles/rail</link></item></channel></rss>",
                { headers: { "content-type": "application/rss+xml" } },
              ),
            );
          }),
        );
      });
      yield* tick;
      const available = yield* view(threadId);
      expect(available.topics[0]?.refreshing).toBeUndefined();
      expect(available.topics[0]?.failed).toBe(false);
      expect(available.feed[0]?.source).toMatchObject({
        kind: "news",
        topicId: id,
        publisher: "日报",
      });
      expect(available.ideas[0]?.title).not.toBe(available.feed[0]?.title);
      expect(available.reminders).toEqual([]);
      yield* tick;
      expect(calls).toBe(1);
      yield* enable(false);
      expect((yield* view(threadId)).feed).toEqual([]);
      yield* enable(true);
      yield* tick;
      expect(calls).toBe(1);
      yield* TestClock.adjust("15 minutes");
      yield* tick;
      expect(calls).toBe(2);
      expect((yield* view(threadId)).feed.some((item) => item.source.kind === "news")).toBe(true);
      yield* set(yield* view(threadId), { action: "removeTopic", id });
      expect((yield* view(threadId)).ideas.some((item) => item.source.kind === "news")).toBe(false);
    }),
);

it.effect(
  "keeps public writing separate, preserves source links and skips repeated or dismissed reports",
  () =>
    Effect.gen(function* () {
      const { main, service, set, view, reply, prompts, results } = yield* journalHarness();
      const id = main.threadId;
      const start = yield* DateTime.now;
      reply(id, start, "仅当前会话可见的私人细节", "private-turn");
      yield* set(yield* view(id), { action: "addTopic", query: "自选检索词" });
      const topic = (yield* view(id)).topics[0]!;
      yield* set(yield* view(id), { action: "enableTopic", id: topic.id, enabled: true });
      const url = "https://news.google.com/rss/articles/rail";
      const tick = service.tick.pipe(
        Effect.provideService(TopicNewsFetch, () =>
          Promise.resolve(
            new Response(
              "<rss><channel><item><title>周末高铁调整</title><source>日报</source><pubDate>" +
                DateTime.formatIso(start) +
                "</pubDate><link>" +
                url +
                "</link></item></channel></rss>",
              { headers: { "content-type": "application/rss+xml" } },
            ),
          ),
        ),
      );
      results[0] = {
        index: 0,
        note: "新闻不应进入笔记",
        headline: "不要替换原题",
        update: "日报称部分列车有调整。",
        idea: "核对哪几趟列车有变动",
        reason: "需要查阅完整公告",
      };
      yield* tick;
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("周末高铁调整");
      expect(prompts[0]).not.toContain("检索词");
      expect(prompts[0]).not.toContain("私人细节");
      expect(prompts[0]).not.toContain(url);
      const initial = yield* view(id);
      expect(initial.notes).toEqual([]);
      expect(initial.shared).toEqual([]);
      expect(initial.feed[0]).toMatchObject({
        title: "周末高铁调整",
        detail: "日报称部分列车有调整。",
        source: { kind: "news", publisher: "日报", url },
      });
      expect(initial.ideas[0]).toMatchObject({
        title: "核对哪几趟列车有变动",
        detail: "需要查阅完整公告",
        source: initial.feed[0]?.source,
      });
      expect(initial.reminders).toEqual([]);
      // The later idle editorial Feed writer receives only anonymized taste themes (never raw
      // private conversation prose) and never mixes public news headlines into private synthesis.
      yield* set(initial, {
        action: "preferences",
        preferences: { ...initial.preferences, autoNotes: false },
      });
      yield* TestClock.adjust("5 minutes");
      yield* tick;
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).not.toContain("仅当前会话可见的私人细节");
      expect(prompts[1]).not.toContain("周末高铁调整");
      yield* TestClock.adjust("6 hours");
      yield* tick;
      expect(prompts).toHaveLength(2);
      const fresh = yield* view(id);
      expect(fresh.feed.find((row) => row.source.kind === "news")).toEqual(initial.feed[0]);
      yield* set(fresh, { action: "dismiss", itemId: initial.feed[0]!.id });
      yield* TestClock.adjust("6 hours");
      yield* tick;
      expect((yield* view(id)).feed.some((row) => row.source.kind === "news")).toBe(false);
      expect(prompts).toHaveLength(2);
    }),
);

it.effect(
  "contacts only opted-in topics and interrupts an outstanding fetch when access is revoked",
  () =>
    Effect.gen(function* () {
      const { main, service, set, view } = yield* journalHarness();
      const entered = yield* Deferred.make<void>();
      const requests: string[] = [];
      let aborted = false;
      const tick = service.tick.pipe(
        Effect.provideService(TopicNewsFetch, (url, init) => {
          requests.push(String(url));
          Deferred.doneUnsafe(entered, Effect.void);
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("cancelled"));
            });
          });
        }),
      );
      const first = yield* view(main.threadId);
      yield* set(first, { action: "addTopic", query: "公开主题" });
      yield* tick;
      expect(requests).toHaveLength(0);
      const registered = yield* view(main.threadId);
      const id = registered.topics[0]!.id;
      yield* set(registered, { action: "enableTopic", id, enabled: true });
      const pending = yield* Effect.forkChild(tick);
      yield* Deferred.await(entered);
      yield* set(yield* view(main.threadId), { action: "enableTopic", id, enabled: false });
      yield* Fiber.join(pending);
      expect(aborted).toBe(true);
      expect(requests).toHaveLength(1);
      expect(new URL(requests[0]!).searchParams.get("q")).toBe("公开主题");
      expect((yield* view(main.threadId)).feed).toEqual([]);
      yield* TestClock.adjust("12 hours");
      yield* tick;
      expect(requests).toHaveLength(1);
    }),
);

it.effect(
  "tracks goals across devices with atomic ack, deduped anomalies, recovery re-alert and intact manual checks",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(makeTempStateDir);
      yield* Effect.promise(() => writeNetworkFile(stateDir, "coordinator"));
      const harness = makeHarness({ stateDir });
      // Set clock before mounting Scheduler.layer so TestClock never steps 5s ticks from epoch 0.
      yield* TestClock.setTime(Date.parse("2026-10-31T05:29:00.000Z"));
      const setup = yield* harness.buildAssistant();
      yield* setup.provision;
      const { threadId: main } = yield* setup.request({ action: "open" });
      const hostId = setup.network!.id;
      const memberId = setup.network!.members[0]!.id;
      const ledger = taskLedger(NodePath.join(stateDir, "secrets"), hostId);
      const writeTasks = (
        status: "working" | "waiting" | "failed" | "completed",
        updatedAt: string,
      ) =>
        Effect.promise(() =>
          ledger.write({
            version: 1,
            machineId: hostId,
            inbox: [],
            outbox: [
              {
                id: TASK_ID,
                text: "Verify upgrade",
                machineId: memberId,
                status,
                assistant: main,
                attempted: true,
                returned: status === "completed" || status === "failed",
                updatedAt,
              },
            ],
          }),
        );
      yield* writeTasks("waiting", "2026-10-31T03:00:00.000Z");

      yield* setup.updateWorkspace({
        threadId: main,
        revision: 0,
        change: {
          action: "goal",
          id: UUID_1,
          title: "Upgrade release",
          detail: "",
          completed: false,
          spaceId: null,
          source: null,
        },
      });
      yield* setup.updateWorkspace({
        threadId: main,
        revision: 1,
        change: { action: "goalTask", goalId: UUID_1, taskId: TASK_ID, linked: true },
      });

      // Manual check without a watch records a check without creating a watch or alert.
      yield* setup.updateWorkspace({
        threadId: main,
        revision: 2,
        change: { action: "controlGoalWatch", goalId: UUID_1, response: "check" },
      });
      const afterManualNoWatch = Option.getOrThrow(yield* firstWorkspace(setup, main));
      expect(afterManualNoWatch.tracking?.watches).toEqual([]);
      expect(afterManualNoWatch.tracking?.checks).toEqual([
        {
          goalId: UUID_1,
          at: "2026-10-31T05:29:00.000Z",
          scheduledFor: null,
          progress: "atRisk",
          waiting: 1,
          failed: 0,
          stalled: 0,
          openChildren: 0,
          totalChildren: 0,
          reminderDue: false,
        },
      ]);

      // Day 1: configure watch on the live scheduled assistant, verify atomic cross-device alert & concurrent ack.
      const startAt = "2026-10-31T05:30:00.000Z"; // 01:30 EDT
      const launches = harness.launchedInputs.length;
      const dispatches = harness.dispatchedCommands.length;
      let revisionAfterDay1 = 0;
      yield* Effect.gen(function* () {
        const assistant = yield* harness.buildAssistant();
        yield* assistant.updateWorkspace({
          threadId: main,
          revision: afterManualNoWatch.revision,
          change: {
            action: "setGoalWatch",
            goalId: UUID_1,
            schedule: { startAt, timeZone: "America/New_York", repeat: "daily" },
            staleDays: 3,
          },
        });
        const phone = yield* collectWorkspaceStream(assistant, main);
        const mac = yield* collectWorkspaceStream(assistant, main);
        const before = Result.getOrThrow(yield* phone.take);
        expect(Result.getOrThrow(yield* mac.take)).toEqual(before);
        expect(before.tracking?.watches[0]).toMatchObject({
          goalId: UUID_1,
          nextAt: startAt,
          paused: false,
          staleDays: 3,
        });
        expect(before.tracking?.watches[0]?.alertAt).toBeUndefined();

        yield* TestClock.adjust("40 seconds");
        expect(Option.getOrThrow(yield* firstWorkspace(assistant, main)).revision).toBe(
          before.revision,
        );
        yield* TestClock.adjust("30 seconds");
        const alerted = Result.getOrThrow(yield* phone.take);
        expect(Result.getOrThrow(yield* mac.take)).toEqual(alerted);
        expect(alerted.tracking?.watches[0]).toMatchObject({
          nextAt: "2026-11-01T05:30:00.000Z",
          alertAt: "2026-10-31T05:30:00.000Z",
        });
        expect(alerted.tracking?.checks[0]).toMatchObject({
          at: "2026-10-31T05:30:00.000Z",
          scheduledFor: startAt,
          progress: "atRisk",
          waiting: 1,
        });

        const ack = assistant
          .updateWorkspace({
            threadId: main,
            revision: alerted.revision,
            change: { action: "controlGoalWatch", goalId: UUID_1, response: "acknowledge" },
          })
          .pipe(Effect.result);
        const acks = yield* Effect.all([ack, ack], { concurrency: "unbounded" });
        expect(acks.filter(Result.isSuccess)).toHaveLength(1);
        const acked = Result.getOrThrow(yield* phone.take);
        expect(Result.getOrThrow(yield* mac.take)).toEqual(acked);
        expect(acked.tracking?.watches[0]?.alertAt).toBeUndefined();
        revisionAfterDay1 = acked.revision;
        yield* phone.stop;
        yield* mac.stop;
      }).pipe(Effect.provide(Scheduler.layer));

      // Day 2 (DST fall-back Nov 1 01:30 EDT = 05:30Z): unchanged anomaly records check, stays quiet,
      // and advances to Nov 2 01:30 EST (06:30Z) instead of firing twice during the repeated hour.
      yield* TestClock.setTime(Date.parse("2026-11-01T05:30:00.000Z"));
      yield* Effect.gen(function* () {
        const assistant = yield* harness.buildAssistant();
        const stream = yield* collectWorkspaceStream(assistant, main);
        const snap = Result.getOrThrow(yield* stream.take);
        const day2 =
          snap.revision === revisionAfterDay1 ? Result.getOrThrow(yield* stream.take) : snap;
        expect(day2.tracking?.watches[0]?.alertAt).toBeUndefined();
        expect(day2.tracking?.watches[0]?.nextAt).toBe("2026-11-02T06:30:00.000Z");
        expect(day2.tracking?.checks[0]).toMatchObject({
          at: "2026-11-01T05:30:00.000Z",
          scheduledFor: "2026-11-01T05:30:00.000Z",
          progress: "atRisk",
        });

        // Manual check after task recovers does not change nextAt and clears ack for future recurrence.
        yield* writeTasks("working", "2026-11-01T05:00:00.000Z");
        yield* assistant.updateWorkspace({
          threadId: main,
          revision: day2.revision,
          change: { action: "controlGoalWatch", goalId: UUID_1, response: "check" },
        });
        const recovered = Result.getOrThrow(yield* stream.take);
        expect(recovered.tracking?.checks[0]).toMatchObject({
          scheduledFor: null,
          progress: "onTrack",
        });
        expect(recovered.tracking?.watches[0]?.nextAt).toBe("2026-11-02T06:30:00.000Z");
        revisionAfterDay1 = recovered.revision;
        yield* stream.stop;
      }).pipe(Effect.provide(Scheduler.layer));

      // Repeated fall-back hour (Nov 1 06:30Z) must not fire a second check.
      yield* TestClock.setTime(Date.parse("2026-11-01T06:30:00.000Z"));
      yield* Effect.gen(function* () {
        const assistant = yield* harness.buildAssistant();
        yield* TestClock.adjust("15 seconds");
        expect(Option.getOrThrow(yield* firstWorkspace(assistant, main)).revision).toBe(
          revisionAfterDay1,
        );
      }).pipe(Effect.provide(Scheduler.layer));

      // Anomaly recurs before Nov 2 06:30Z -> fresh alert fires on schedule.
      yield* writeTasks("waiting", "2026-11-02T05:00:00.000Z");
      yield* TestClock.setTime(Date.parse("2026-11-02T06:30:00.000Z"));
      yield* Effect.gen(function* () {
        const assistant = yield* harness.buildAssistant();
        const stream = yield* collectWorkspaceStream(assistant, main);
        const snap = Result.getOrThrow(yield* stream.take);
        const recurred =
          snap.revision === revisionAfterDay1 ? Result.getOrThrow(yield* stream.take) : snap;
        expect(recurred.tracking?.watches[0]?.alertAt).toBe("2026-11-02T06:30:00.000Z");
        expect(recurred.tracking?.watches[0]?.nextAt).toBe("2026-11-03T06:30:00.000Z");
        yield* stream.stop;
      }).pipe(Effect.provide(Scheduler.layer));

      expect(harness.launchedInputs).toHaveLength(launches);
      expect(harness.dispatchedCommands).toHaveLength(dispatches);
    }),
);

it.effect(
  "marks assistant-created goals as suggested, blocks forgery, preserves across edits and loads legacy v1 files",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(makeTempStateDir);
      const harness = makeHarness({ stateDir });
      const assistant = yield* harness.buildAssistant();
      const opened = yield* assistant.request({ action: "open" });
      const main = opened.threadId;
      const read = () => firstWorkspace(assistant, main).pipe(Effect.map(Option.getOrThrow));

      // Attempt to forge suggested:true via manual goal creation is ignored/stripped.
      const forged = {
        action: "goal",
        id: UUID_1,
        title: "Manual goal",
        detail: "",
        completed: false,
        spaceId: null,
        source: null,
        suggested: true,
      } as unknown as PavraWorkspaceUpdate["change"];
      yield* assistant.updateWorkspace({ threadId: main, revision: 0, change: forged });
      expect((yield* read()).goals[0]?.suggested).toBeUndefined();

      // Assistant create proposal confirmed by user gets suggested:true and keeps it across edits.
      yield* assistant.plan(main, {
        action: "create",
        title: "Suggested goal",
        requestId: "suggest-1",
      });
      const pending = yield* read();
      const proposal = pending.activity!.proposals[0]!;
      yield* assistant.updateWorkspace({
        threadId: main,
        revision: pending.revision,
        change: { action: "decidePlan", proposalId: proposal.id, decision: "accept" },
      });
      const created = yield* read();
      const suggestedGoal = created.goals.find((g) => g.id === proposal.goalId)!;
      expect(suggestedGoal.suggested).toBe(true);

      // Subsequent manual edit, completion, and reopen preserve suggested:true.
      yield* assistant.updateWorkspace({
        threadId: main,
        revision: created.revision,
        change: {
          action: "goal",
          id: suggestedGoal.id,
          title: "Edited suggested goal",
          detail: "Updated",
          completed: true,
          spaceId: null,
          source: null,
        },
      });
      const completed = yield* read();
      expect(completed.goals.find((g) => g.id === suggestedGoal.id)?.suggested).toBe(true);
      yield* assistant.updateWorkspace({
        threadId: main,
        revision: completed.revision,
        change: {
          action: "goal",
          id: suggestedGoal.id,
          title: "Reopened suggested goal",
          detail: "Updated",
          completed: false,
          spaceId: null,
          source: null,
        },
      });
      expect((yield* read()).goals.find((g) => g.id === suggestedGoal.id)?.suggested).toBe(true);

      // Legacy v1 workspace file without tracking or suggested decodes cleanly and projects empty tracking.
      const paths = workspacePaths(stateDir, opened.id);
      const legacyJson = JSON.stringify({
        version: 1,
        bindingId: opened.id,
        revision: 9,
        displayName: "Legacy",
        preferences: "",
        reactions: [],
        spaces: [],
        chats: [],
        goals: [
          {
            id: UUID_2,
            title: "Old v1 goal",
            spaceId: null,
            completed: false,
            detail: "",
            source: null,
            updatedAt: "2026-10-01T00:00:00.000Z",
          },
        ],
        saved: [],
      });
      yield* Effect.promise(() =>
        NodeFSP.writeFile(paths.file, legacyJson + "\n", { mode: 0o600 }),
      );
      const reloaded = yield* harness.buildAssistant();
      const legacyView = Option.getOrThrow(yield* firstWorkspace(reloaded, main));
      expect(legacyView.revision).toBe(9);
      expect(legacyView.tracking).toEqual({
        threadId: main,
        watches: [],
        checks: [],
        suggestions: [],
      });
      expect(legacyView.results).toEqual({ threadId: main, items: [] });
      expect(legacyView.goals[0]?.suggested).toBeUndefined();
    }),
);

it.effect(
  "isolates tracking across main, side and space chats, rejects forged prefixes and cleans up on complete, delete and chat retirement",
  () =>
    Effect.gen(function* () {
      const { main, assistant, h, service } = yield* journalHarness();
      const mainId = main.threadId;
      const read = (threadId: ThreadId) =>
        firstWorkspace(assistant, threadId).pipe(Effect.map(Option.getOrThrow));
      yield* TestClock.setTime(Date.parse("2026-11-01T00:00:00.000Z"));

      // Create a space with its dedicated space chat, an ordinary side chat, and a shared goal.
      yield* assistant.updateWorkspace({
        threadId: mainId,
        revision: 0,
        change: { action: "space", id: UUID_1, title: "Launch", projectId: null },
      });
      const pageView = yield* service
        .subscribePage(mainId, UUID_1)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      const openedEditor = yield* service.updatePage({
        threadId: mainId,
        spaceId: UUID_1,
        revision: pageView.revision,
        change: { action: "openEditor" },
      });
      const spaceChat = openedEditor.editorThreadId!;
      const revAfterEditor = (yield* read(mainId)).revision;
      yield* assistant.updateWorkspace({
        threadId: mainId,
        revision: revAfterEditor,
        change: { action: "newChat", id: UUID_2, title: "Side", spaceId: null },
      });
      const sideChat = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_2);
      yield* assistant.updateWorkspace({
        threadId: mainId,
        revision: revAfterEditor + 1,
        change: {
          action: "goal",
          id: UUID_3,
          title: "Shared goal",
          detail: "",
          completed: false,
          spaceId: null,
          source: null,
        },
      });

      const scheduleA = {
        startAt: "2026-11-02T01:00:00.000Z",
        timeZone: "Asia/Shanghai",
        repeat: "daily" as const,
      };
      const scheduleB = {
        startAt: "2026-11-03T02:00:00.000Z",
        timeZone: "UTC",
        repeat: "weekly" as const,
      };

      // Forged prefix (unregistered side chat ID) is rejected.
      const forgedThread = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_5);
      expect(
        yield* Effect.isFailure(
          assistant.updateWorkspace({
            threadId: forgedThread,
            revision: revAfterEditor + 2,
            change: { action: "setGoalWatch", goalId: UUID_3, schedule: scheduleA, staleDays: 3 },
          }),
        ),
      ).toBe(true);

      // Each originating chat configures an independent watch on the shared goal and runs a check.
      yield* assistant.updateWorkspace({
        threadId: mainId,
        revision: revAfterEditor + 2,
        change: { action: "setGoalWatch", goalId: UUID_3, schedule: scheduleA, staleDays: 1 },
      });
      yield* assistant.updateWorkspace({
        threadId: sideChat,
        revision: revAfterEditor + 3,
        change: { action: "setGoalWatch", goalId: UUID_3, schedule: scheduleB, staleDays: 7 },
      });
      yield* assistant.updateWorkspace({
        threadId: spaceChat,
        revision: revAfterEditor + 4,
        change: { action: "setGoalWatch", goalId: UUID_3, schedule: scheduleA, staleDays: 3 },
      });
      yield* assistant.updateWorkspace({
        threadId: sideChat,
        revision: revAfterEditor + 5,
        change: { action: "controlGoalWatch", goalId: UUID_3, response: "check" },
      });
      yield* assistant.updateWorkspace({
        threadId: spaceChat,
        revision: revAfterEditor + 6,
        change: { action: "controlGoalWatch", goalId: UUID_3, response: "check" },
      });

      const mainView = yield* read(mainId);
      const sideView = yield* read(sideChat);
      const spaceView = yield* read(spaceChat);
      expect(mainView.tracking?.watches.map((w) => w.staleDays)).toEqual([1]);
      expect(mainView.tracking?.checks).toEqual([]);
      expect(sideView.tracking?.watches.map((w) => w.staleDays)).toEqual([7]);
      expect(sideView.tracking?.checks).toHaveLength(1);
      expect(spaceView.tracking?.watches.map((w) => w.staleDays)).toEqual([3]);
      expect(spaceView.tracking?.checks).toHaveLength(1);
      // Cross-chat data never leaks into another chat's projection.
      expect(JSON.stringify(mainView.tracking)).not.toContain(String(sideChat));
      expect(JSON.stringify(mainView.tracking)).not.toContain(String(spaceChat));

      // Stopping in main only stops main's watch; side and space keep theirs.
      yield* assistant.updateWorkspace({
        threadId: mainId,
        revision: mainView.revision,
        change: { action: "controlGoalWatch", goalId: UUID_3, response: "stop" },
      });
      expect((yield* read(mainId)).tracking?.watches).toEqual([]);
      expect((yield* read(sideChat)).tracking?.watches).toHaveLength(1);
      expect((yield* read(spaceChat)).tracking?.watches).toHaveLength(1);

      // Completing the shared goal stops remaining watches across all chats while preserving check history.
      const beforeComplete = yield* read(mainId);
      yield* assistant.updateWorkspace({
        threadId: mainId,
        revision: beforeComplete.revision,
        change: {
          action: "goal",
          id: UUID_3,
          title: "Shared goal",
          detail: "",
          completed: true,
          spaceId: null,
          source: null,
        },
      });
      expect((yield* read(sideChat)).tracking?.watches).toEqual([]);
      expect((yield* read(sideChat)).tracking?.checks).toHaveLength(1);
      expect((yield* read(spaceChat)).tracking?.watches).toEqual([]);
      expect((yield* read(spaceChat)).tracking?.checks).toHaveLength(1);
      expect(
        yield* Effect.isFailure(
          assistant.updateWorkspace({
            threadId: sideChat,
            revision: beforeComplete.revision + 1,
            change: { action: "controlGoalWatch", goalId: UUID_3, response: "check" },
          }),
        ),
      ).toBe(true);

      // Deleting the goal removes both watches and historical checks everywhere.
      yield* assistant.updateWorkspace({
        threadId: mainId,
        revision: beforeComplete.revision + 1,
        change: { action: "removeGoal", id: UUID_3 },
      });
      expect((yield* read(sideChat)).tracking?.checks).toEqual([]);
      expect((yield* read(spaceChat)).tracking?.checks).toEqual([]);

      // Retiring a chat drops its tracking data and never transfers it to a replacement main chat.
      const revForRetire = (yield* read(mainId)).revision;
      yield* assistant.updateWorkspace({
        threadId: mainId,
        revision: revForRetire,
        change: {
          action: "goal",
          id: UUID_4,
          title: "Surviving goal",
          detail: "",
          completed: false,
          spaceId: null,
          source: null,
        },
      });
      yield* assistant.updateWorkspace({
        threadId: mainId,
        revision: revForRetire + 1,
        change: { action: "setGoalWatch", goalId: UUID_4, schedule: scheduleA, staleDays: 3 },
      });
      yield* assistant.updateWorkspace({
        threadId: mainId,
        revision: revForRetire + 2,
        change: { action: "controlGoalWatch", goalId: UUID_4, response: "check" },
      });
      h.threadMap.get(mainId)!.deletedAt = yield* DateTime.now;
      const replacement = yield* assistant.request({ action: "open" });
      const replacementView = yield* read(replacement.threadId);
      expect(replacementView.tracking).toEqual({
        threadId: replacement.threadId,
        suggestions: [],
        watches: [],
        checks: [],
      });
    }),
);

it.effect(
  "coalesces restart catch-up, avoids archived busy-loops or unarchive storms, fails closed on corrupt ledger and skips polling for legacy users",
  () =>
    Effect.gen(function* () {
      // 1. Legacy user with no reminders and no watches incurs zero extra thread polling.
      const legacyDir = yield* Effect.promise(makeTempStateDir);
      const legacyHarness = makeHarness({ stateDir: legacyDir });
      yield* Effect.gen(function* () {
        const legacy = yield* legacyHarness.buildAssistant();
        yield* legacy.request({ action: "open" });
        const baselineCalls = legacyHarness.shellSnapshotCalls;
        yield* TestClock.adjust("5 minutes");
        expect(legacyHarness.shellSnapshotCalls).toBe(baselineCalls);
      }).pipe(Effect.provide(Scheduler.layer));

      // 2. Restart catch-up runs once (no storm) and archived chats avoid busy-loops and unarchive storms.
      const stateDir = yield* Effect.promise(makeTempStateDir);
      yield* Effect.promise(() => writeNetworkFile(stateDir, "coordinator"));
      const harness = makeHarness({ stateDir });
      const initial = yield* harness.buildAssistant();
      yield* initial.provision;
      yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
      const { threadId: main } = yield* initial.request({ action: "open" });
      yield* initial.updateWorkspace({
        threadId: main,
        revision: 0,
        change: { action: "newChat", id: UUID_1, title: "Archived chat", spaceId: null },
      });
      const side = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1);
      yield* initial.updateWorkspace({
        threadId: main,
        revision: 1,
        change: {
          action: "goal",
          id: UUID_2,
          title: "Daily goal",
          detail: "",
          completed: false,
          spaceId: null,
          source: null,
        },
      });
      const schedule = {
        startAt: "2026-12-02T01:00:00.000Z",
        timeZone: "Asia/Shanghai",
        repeat: "daily" as const,
      };
      yield* initial.updateWorkspace({
        threadId: main,
        revision: 2,
        change: { action: "setGoalWatch", goalId: UUID_2, schedule, staleDays: 3 },
      });
      yield* initial.updateWorkspace({
        threadId: side,
        revision: 3,
        change: { action: "setGoalWatch", goalId: UUID_2, schedule, staleDays: 3 },
      });
      yield* initial.updateWorkspace({
        threadId: main,
        revision: 4,
        change: {
          action: "chat",
          threadId: side,
          title: "Archived chat",
          spaceId: null,
          archived: true,
        },
      });

      // Archived chat rejects new watches, checks, and resume, while allowing pause.
      expect(
        yield* Effect.isFailure(
          initial.updateWorkspace({
            threadId: side,
            revision: 5,
            change: { action: "controlGoalWatch", goalId: UUID_2, response: "check" },
          }),
        ),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(
          initial.updateWorkspace({
            threadId: side,
            revision: 5,
            change: { action: "setGoalWatch", goalId: UUID_2, schedule, staleDays: 1 },
          }),
        ),
      ).toBe(true);

      // Offline for 5 days, then restart with Scheduler active -> main catches up ONCE, side stays skipped.
      yield* TestClock.setTime(Date.parse("2026-12-06T12:00:00.000Z"));
      yield* Effect.gen(function* () {
        const restarted = yield* harness.buildAssistant();
        const stream = yield* collectWorkspaceStream(restarted, main);
        const snap = Result.getOrThrow(yield* stream.take);
        const afterCatchUp = snap.revision === 5 ? Result.getOrThrow(yield* stream.take) : snap;
        expect(afterCatchUp.tracking?.checks).toHaveLength(1);
        expect(afterCatchUp.tracking?.checks[0]).toMatchObject({
          at: "2026-12-06T12:00:00.000Z",
          scheduledFor: "2026-12-02T01:00:00.000Z",
          progress: "onTrack",
        });
        expect(afterCatchUp.tracking?.watches[0]?.nextAt).toBe("2026-12-07T01:00:00.000Z");

        // Archived side chat did not run checks and must not cause per-tick busy-loop polling.
        const sideView = Option.getOrThrow(yield* firstWorkspace(restarted, side));
        expect(sideView.tracking?.checks).toEqual([]);
        const scansBefore = harness.shellSnapshotCalls;
        yield* TestClock.adjust("1 minute");
        expect(harness.shellSnapshotCalls).toBe(scansBefore);

        // Unarchiving side chat advances its overdue nextAt past now -> zero catch-up storm.
        yield* restarted.updateWorkspace({
          threadId: main,
          revision: afterCatchUp.revision,
          change: {
            action: "chat",
            threadId: side,
            title: "Archived chat",
            spaceId: null,
            archived: false,
          },
        });
        const unarchivedSide = Option.getOrThrow(yield* firstWorkspace(restarted, side));
        expect(unarchivedSide.tracking?.watches[0]?.nextAt).toBe("2026-12-07T01:00:00.000Z");
        yield* TestClock.adjust("1 minute");
        expect(Option.getOrThrow(yield* firstWorkspace(restarted, side)).tracking?.checks).toEqual(
          [],
        );

        // 3. Corrupt task ledger fails closed on manual and scheduled checks without blocking ordinary reminders.
        yield* restarted.updateWorkspace({
          threadId: main,
          revision: unarchivedSide.revision,
          change: {
            action: "planGoal",
            id: UUID_2,
            title: "Daily goal",
            detail: "",
            completed: false,
            spaceId: null,
            source: null,
            schedule: {
              startAt: "2026-12-07T01:00:00.000Z",
              timeZone: "Asia/Shanghai",
              repeat: "once",
            },
          },
        });
        const beforeCorrupt = Option.getOrThrow(yield* firstWorkspace(restarted, main));
        const ledgerPath = NodePath.join(stateDir, "secrets", "pavra-tasks.json");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(ledgerPath, "{corrupt json", { mode: 0o600 }),
        );
        expect(
          yield* Effect.isFailure(
            restarted.updateWorkspace({
              threadId: main,
              revision: beforeCorrupt.revision,
              change: { action: "controlGoalWatch", goalId: UUID_2, response: "check" },
            }),
          ),
        ).toBe(true);
        // No fabricated check was stored.
        expect(
          Option.getOrThrow(yield* firstWorkspace(restarted, main)).tracking?.checks,
        ).toHaveLength(1);
        yield* stream.stop;
      }).pipe(Effect.provide(Scheduler.layer));

      // Jump past 2026-12-07T01:00:00.000Z outside Scheduler.layer, then boot Scheduler:
      // ordinary reminder still becomes due, while watch fails closed without fabricating onTrack.
      yield* TestClock.setTime(Date.parse("2026-12-07T01:00:00.000Z"));
      yield* Effect.gen(function* () {
        const restarted = yield* harness.buildAssistant();
        const stream = yield* collectWorkspaceStream(restarted, main);
        const snap = Result.getOrThrow(yield* stream.take);
        const afterCorruptTick =
          snap.goals[0]?.followUp?.state === "due" ? snap : Result.getOrThrow(yield* stream.take);
        expect(afterCorruptTick.goals[0]?.followUp?.state).toBe("due");
        expect(afterCorruptTick.tracking?.checks).toHaveLength(1);
        expect(afterCorruptTick.tracking?.watches[0]?.nextAt).toBe("2026-12-07T01:00:00.000Z");
        yield* stream.stop;
      }).pipe(Effect.provide(Scheduler.layer));
    }),
);

it.effect(
  "confirms a tracked goal and its private schedule atomically and revalidates replacement proposals",
  () =>
    Effect.gen(function* () {
      const { assistant, main, h } = yield* journalHarness("coordinator");
      yield* assistant.updateWorkspace({
        threadId: main.threadId,
        revision: 0,
        change: { action: "newChat", id: UUID_1, title: "Android", spaceId: null },
      });
      const side = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1);
      const launches = h.launchedInputs.length;
      const read = (threadId = side) =>
        firstWorkspace(assistant, threadId).pipe(Effect.map(Option.getOrThrow));
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const startAt = DateTime.formatIso(DateTime.makeUnsafe(now + 3_600_000));
      const schedule = { startAt, repeat: "daily" as const, timeZone: "Asia/Shanghai" };
      const input = {
        action: "createTracked" as const,
        title: "Ship the Android update",
        requestId: "android-1",
        ...schedule,
      };
      yield* assistant.plan(side, input);
      const pending = yield* read();
      const proposal = pending.tracking!.suggestions![0]!;
      expect(proposal).toMatchObject({
        action: "createTracked",
        title: input.title,
        staleDays: 3,
        schedule,
      });
      expect(pending.goals).toEqual([]);
      expect(pending.tracking!.watches).toEqual([]);
      expect(pending.activity!.proposals).toEqual([]);
      expect(JSON.stringify(yield* read(main.threadId))).not.toContain(input.title);
      yield* assistant.plan(side, input);
      expect((yield* read()).revision).toBe(pending.revision);
      yield* assistant.plan(side, { ...input, staleDays: 7 }).pipe(Effect.flip);
      const decision = {
        action: "decidePlan" as const,
        proposalId: proposal.id,
        decision: "accept" as const,
      };
      yield* assistant
        .updateWorkspace({ threadId: main.threadId, revision: pending.revision, change: decision })
        .pipe(Effect.flip);
      yield* assistant.updateWorkspace({
        threadId: side,
        revision: pending.revision,
        change: decision,
      });
      const accepted = yield* read();
      expect(accepted.revision).toBe(pending.revision + 1);
      expect(accepted.goals[0]).toMatchObject({ id: proposal.goalId, suggested: true });
      expect(accepted.goals[0]?.followUp).toBeUndefined();
      expect(accepted.tracking?.watches).toEqual([
        { goalId: proposal.goalId, paused: false, staleDays: 3, nextAt: startAt, schedule },
      ]);
      expect((yield* read(main.threadId)).tracking?.watches).toEqual([]);
      expect((yield* assistant.plan(side, { action: "listGoals" })).message).toContain(
        "progressChecks",
      );
      expect((yield* assistant.plan(main.threadId, { action: "listGoals" })).message).not.toContain(
        "progressChecks",
      );
      expect((yield* assistant.plan(side, input)).message).toContain("Already confirmed");
      const again = yield* h.buildAssistant();
      yield* again.provision;
      expect(
        (yield* firstWorkspace(again, side).pipe(Effect.map(Option.getOrThrow))).tracking,
      ).toEqual(accepted.tracking);
      yield* assistant.plan(side, {
        action: "track",
        requestId: "android-2",
        goalId: proposal.goalId,
        ...schedule,
        repeat: "weekly",
        staleDays: 1,
      });
      const replace = yield* read();
      const replacement = replace.tracking!.suggestions![0]!;
      yield* assistant.updateWorkspace({
        threadId: side,
        revision: replace.revision,
        change: { action: "controlGoalWatch", goalId: proposal.goalId, response: "pause" },
      });
      const paused = yield* read();
      expect(paused.tracking!.suggestions![0]?.stale).toBe(true);
      const stale = { ...decision, proposalId: replacement.id };
      yield* assistant
        .updateWorkspace({ threadId: side, revision: paused.revision, change: stale })
        .pipe(Effect.flip);
      yield* assistant.updateWorkspace({
        threadId: side,
        revision: paused.revision,
        change: { ...stale, decision: "dismiss" },
      });
      expect((yield* read()).tracking?.watches[0]?.paused).toBe(true);
      expect(h.launchedInputs).toHaveLength(launches);
    }),
);

it.effect(
  "references only same-chat settled replies, actual attachments and owned reports without sharing their contents with goals",
  () =>
    Effect.gen(function* () {
      const { assistant, main, h, stateDir, reply, context } = yield* journalHarness("coordinator");
      const side = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1);
      const read = (threadId = side) =>
        firstWorkspace(assistant, threadId).pipe(Effect.map(Option.getOrThrow));
      const write = Effect.fnUntraced(function* (
        change: PavraWorkspaceUpdate["change"],
        threadId = side,
      ) {
        const snapshot = yield* read(threadId);
        yield* assistant.updateWorkspace({ threadId, revision: snapshot.revision, change });
      });
      yield* write(
        { action: "newChat", id: UUID_1, title: "Android", spaceId: null },
        main.threadId,
      );
      yield* write(
        {
          action: "goal",
          id: UUID_2,
          title: "Release",
          spaceId: null,
          source: null,
          detail: "",
          completed: false,
        },
        main.threadId,
      );
      const at = yield* DateTime.now;
      const text = "Private answer 🧪\nDo not send this anywhere.";
      reply(side, at, text);
      const timeline = h.threadMap.get(side)!.timeline!;
      const response = timeline[1]!;
      if (response.item.type !== "assistant_message")
        throw new Error("Expected assistant response");
      const source = {
        kind: "message" as const,
        threadId: side,
        itemId: response.sourceItemId,
        messageId: response.item.messageId,
      };
      const save = { action: "saveResult", source, goalId: UUID_2 } as const;
      yield* write(save, main.threadId).pipe(Effect.flip);
      yield* write({ ...save, source: { ...source, messageId: "forged" } }).pipe(Effect.flip);
      yield* write({ ...save, source: { ...source, itemId: TurnItemId.make("wrong") } }).pipe(
        Effect.flip,
      );
      yield* write({ ...save, attachmentId: "nonexistent" }).pipe(Effect.flip);
      yield* write({ ...save, goalId: UUID_3 }).pipe(Effect.flip);
      const user = {
        ...save,
        source: { ...source, itemId: TurnItemId.make("one-user"), messageId: "one-user" },
      };
      yield* write(user).pipe(Effect.flip);
      for (const invalid of [
        { streaming: true },
        { phase: "commentary" as const },
        { phase: "partial_answer" as const },
      ]) {
        h.threadMap.get(side)!.timeline = [{ ...response, item: { ...response.item, ...invalid } }];
        yield* write(save).pipe(Effect.flip);
      }
      h.threadMap.get(side)!.timeline = [{ ...response, visibility: "inherited" }];
      yield* write(save).pipe(Effect.flip);
      h.threadMap.get(side)!.timeline = timeline;
      yield* write(save);
      const saved = yield* read();
      expect(saved.results!.items[0]).toMatchObject({
        kind: "message",
        source,
        title: "Private answer 🧪",
        goalId: UUID_2,
      });
      yield* write(save);
      expect((yield* read()).revision).toBe(saved.revision);
      expect((yield* read()).saved).toEqual([]);
      const req = timeline[0]!;
      if (req.item.type !== "user_message") throw new Error("Expected user message");
      h.threadMap.get(side)!.timeline = [
        {
          ...req,
          item: {
            ...req.item,
            attachments: [
              {
                id: "report-csv",
                name: "release.csv",
                type: "file",
                sizeBytes: 200,
                mimeType: "text/csv",
              },
              {
                id: "shot-png",
                name: "screenshot.png",
                type: "image",
                sizeBytes: 32,
                mimeType: "image/png",
              },
            ],
          },
        },
        response,
      ];
      yield* write({ ...user, attachmentId: "report-csv" });
      yield* write({ ...user, attachmentId: "shot-png", goalId: null });
      const hostId = assistant.network!.id;
      const memberId = assistant.network!.members[0]!.id;
      const report = {
        id: TASK_ID,
        text: "Verify release",
        status: "completed" as const,
        result: "Confidential build report",
        machineId: memberId,
        assistant: side,
        attempted: true,
        returned: true,
      };
      yield* Effect.promise(() =>
        taskLedger(NodePath.join(stateDir, "secrets"), hostId).write({
          version: 1,
          machineId: hostId,
          inbox: [],
          outbox: [report, { ...report, id: "b".repeat(64), status: "working" }],
        }),
      );
      const saveReport = { ...save, source: { kind: "task" as const, taskId: TASK_ID } };
      yield* write(saveReport, main.threadId).pipe(Effect.flip);
      yield* write({ ...saveReport, attachmentId: "file" }).pipe(Effect.flip);
      yield* write({ ...saveReport, source: { kind: "task", taskId: "b".repeat(64) } }).pipe(
        Effect.flip,
      );
      yield* write(saveReport);
      const results = (yield* read()).results!.items;
      expect(results.map((row) => row.kind)).toEqual(["report", "image", "data", "message"]);
      expect(results[0]?.preview).toBe(report.result);
      const clear = { action: "removeResult" as const, id: results[0]!.id };
      yield* write(clear, main.threadId).pipe(Effect.flip);
      const link = { action: "linkResult" as const, id: results[1]!.id, goalId: UUID_2 };
      yield* write(link, main.threadId).pipe(Effect.flip);
      yield* write(link);
      const other = yield* read(main.threadId);
      expect(other.results?.items).toEqual([]);
      expect(JSON.stringify(other)).not.toMatch(
        /Private answer|release\.csv|screenshot\.png|Confidential build/,
      );
      expect(JSON.stringify(yield* context(main.threadId))).not.toMatch(
        /Private answer|release\.csv|screenshot\.png|Confidential build/,
      );
      expect((yield* read()).results!.items.every((row) => row.goalId === UUID_2)).toBe(true);
      yield* write({ action: "removeGoal", id: UUID_2 }, main.threadId);
      expect((yield* read()).results!.items.every((row) => row.goalId === null)).toBe(true);
      yield* write(clear);
      expect((yield* read()).results!.items).toHaveLength(3);
      expect((yield* read()).goals).toEqual([]);
      const reboot = yield* h.buildAssistant();
      yield* reboot.provision;
      const after = yield* firstWorkspace(reboot, side).pipe(Effect.map(Option.getOrThrow));
      expect(after.results).toEqual((yield* read()).results);
    }),
);

const LegacyWorkspaceWithoutReorderSchema = Schema.Struct({
  version: PavraWorkspace.fields.version,
  revision: PavraWorkspace.fields.revision,
  mainThreadId: PavraWorkspace.fields.mainThreadId,
  goalTracking: PavraWorkspace.fields.goalTracking,
  displayName: PavraWorkspace.fields.displayName,
  preferences: PavraWorkspace.fields.preferences,
  reactions: PavraWorkspace.fields.reactions,
  spaces: PavraWorkspace.fields.spaces,
  chats: PavraWorkspace.fields.chats,
  goals: PavraWorkspace.fields.goals,
  saved: PavraWorkspace.fields.saved,
});
const encodePavraWorkspace = Schema.encodeEffect(PavraWorkspace);
const decodeLegacyWorkspace = Schema.decodeEffect(LegacyWorkspaceWithoutReorderSchema);

it.effect("reorders and reparents goals while remaining decodable by older clients", () =>
  Effect.gen(function* () {
    const stateDir = yield* Effect.promise(makeTempStateDir);
    const harness = makeHarness({ stateDir });
    const assistant = yield* harness.buildAssistant();
    const opened = yield* assistant.request({ action: "open" });

    const read = () =>
      firstWorkspace(assistant, opened.threadId).pipe(Effect.map(Option.getOrThrow));
    const write = (change: PavraWorkspaceUpdate["change"]) =>
      Effect.gen(function* () {
        const current = yield* read();
        yield* assistant.updateWorkspace({
          threadId: opened.threadId,
          revision: current.revision,
          change,
        });
      });

    yield* write({
      action: "goal",
      id: UUID_1,
      title: "First goal",
      spaceId: null,
      completed: false,
      detail: "",
      source: null,
    });
    yield* write({
      action: "goal",
      id: UUID_2,
      title: "Second goal",
      spaceId: null,
      completed: false,
      detail: "",
      source: null,
    });
    yield* write({
      action: "goal",
      id: UUID_3,
      title: "Third goal",
      spaceId: null,
      completed: false,
      detail: "",
      source: null,
    });

    const before = yield* read();
    expect(before.goalReorder).toBe(true);
    expect(before.goals.map((g) => g.id)).toEqual([UUID_1, UUID_2, UUID_3]);

    yield* write({ action: "reorderGoal", id: UUID_3, parentId: null, beforeId: UUID_1 });
    const reordered = yield* read();
    expect(reordered.goals.map((g) => g.id)).toEqual([UUID_3, UUID_1, UUID_2]);

    // Nest UUID_2 under UUID_3.
    yield* write({ action: "reorderGoal", id: UUID_2, parentId: UUID_3, beforeId: null });
    const nested = yield* read();
    expect(nested.goals.find((g) => g.id === UUID_2)?.parentId).toBe(UUID_3);

    // An older client schema without `goalReorder` still decodes the wire payload cleanly.
    const encoded = yield* encodePavraWorkspace(nested);
    const decodedByLegacy = yield* decodeLegacyWorkspace(encoded);
    expect(decodedByLegacy.goals.map((g) => g.id)).toEqual([UUID_3, UUID_2, UUID_1]);
    expect(decodedByLegacy.goals.find((g) => g.id === UUID_2)?.parentId).toBe(UUID_3);
  }),
);

it.effect(
  "resets PavraAssistant.displayName cache immediately when displayName is reverted or cleared without restart (P3-2)",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(makeTempStateDir);
      const harness = makeHarness({ stateDir });
      const assistant = yield* harness.buildAssistant();
      const opened = yield* assistant.request({ action: "open" });

      expect(yield* assistant.displayName!()).toBe("Pavra");

      yield* assistant.updateWorkspace({
        threadId: opened.threadId,
        revision: 0,
        change: { action: "rename", displayName: "Nova" },
      });
      expect(yield* assistant.displayName!()).toBe("Nova");

      // Reverting displayName back to "Pavra" updates the cache immediately without restarting.
      yield* assistant.updateWorkspace({
        threadId: opened.threadId,
        revision: 1,
        change: { action: "rename", displayName: "Pavra" },
      });
      expect(yield* assistant.displayName!()).toBe("Pavra");

      // Set custom name again, then simulate replacing/clearing the binding on open -> cache resets!
      yield* assistant.updateWorkspace({
        threadId: opened.threadId,
        revision: 2,
        change: { action: "rename", displayName: "Astra" },
      });
      expect(yield* assistant.displayName!()).toBe("Astra");

      const home = assistantHome(stateDir, "personal");
      const freshBinding = { ...newBinding(), launched: false };
      yield* Effect.promise(() => home.storeBinding(freshBinding));
      yield* assistant.request({ action: "open" });
      expect(yield* assistant.displayName!()).toBe("Pavra");
    }),
);

it.effect(
  "Astra P2-20: live-updates side-chat unread badges on ordinary assistant replies and clamps future seenAt timestamps",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const stateDir = yield* Effect.promise(makeTempStateDir);
        const harness = makeHarness({ stateDir });
        yield* TestClock.setTime(Date.parse("2026-12-25T00:00:00.000Z"));
        const assistant = yield* harness.buildAssistant();
        const opened = yield* assistant.request({ action: "open" });

        // Create a side chat.
        yield* assistant.updateWorkspace({
          threadId: opened.threadId,
          revision: 0,
          change: { action: "newChat", id: UUID_1, title: "Side check", spaceId: null },
        });
        const sideId = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1);

        // Subscribe to workspace from the main chat.
        const stream = yield* collectWorkspaceStream(assistant, opened.threadId);
        const initial = yield* stream.take;
        expect(Result.isSuccess(initial)).toBe(true);
        if (Result.isSuccess(initial)) {
          expect(initial.success.chats[0]?.unread).toBeUndefined();
        }

        // Ordinary assistant reply completes in the side chat (no worker task or reconnect!) ->
        // subscribeWorkspace MUST immediately emit unread: true!
        yield* TestClock.adjust("2 minutes");
        const replyAt = yield* DateTime.now;
        harness.threadMap.get(sideId)!.latestVisibleMessage = {
          id: MessageId.make("m-side-reply-1"),
          role: "assistant",
          text: "Finished reviewing your notes.",
          updatedAt: replyAt,
        };
        harness.emitDomainEvent({
          type: "message.updated",
          threadId: sideId,
          payload: { streaming: false, role: "assistant", status: "completed" },
        });

        const unreadUpdate = yield* stream.take;
        expect(Result.isSuccess(unreadUpdate)).toBe(true);
        if (Result.isSuccess(unreadUpdate)) {
          expect(unreadUpdate.success.chats[0]?.unread).toBe(true);
        }

        // Client with a clock set in year 2099 calls markChatSeen -> server MUST clamp seenAt to now/activity!
        yield* assistant.updateWorkspace({
          threadId: opened.threadId,
          revision: 1,
          change: {
            action: "markChatSeen",
            targetThreadId: sideId,
            seenAt: "2099-01-01T00:00:00.000Z",
          },
        });
        const cleared = yield* stream.take;
        expect(Result.isSuccess(cleared)).toBe(true);
        if (Result.isSuccess(cleared)) {
          expect(cleared.success.chats[0]?.unread).toBeUndefined();
        }

        // A newer reply 1 minute later MUST still turn unread back ON (was NOT suppressed by future 2099 seenAt!).
        yield* TestClock.adjust("1 minute");
        const replyAt2 = yield* DateTime.now;
        harness.threadMap.get(sideId)!.latestVisibleMessage = {
          id: MessageId.make("m-side-reply-2"),
          role: "assistant",
          text: "Follow-up reply after seen.",
          updatedAt: replyAt2,
        };
        harness.emitDomainEvent({
          type: "message.updated",
          threadId: sideId,
          payload: { streaming: false, role: "assistant", status: "completed" },
        });
        const unreadAgain = yield* stream.take;
        expect(Result.isSuccess(unreadAgain)).toBe(true);
        if (Result.isSuccess(unreadAgain)) {
          expect(unreadAgain.success.chats[0]?.unread).toBe(true);
        }
        yield* stream.stop;
      }),
    ),
);

const encodeAssistantSnapshot = Schema.encodeSync(PavraAssistantSnapshot);
const decodeAssistantSnapshot = Schema.decodeUnknownSync(PavraAssistantSnapshot);

it.effect(
  "Astra R1 #7, #13, #23, #24 + R2 P0-A, P1-I, P2-H, UI P2 #11: encoded PavraAssistantSnapshot wire contract, APFS case-variant side-chat rejection, authoritative goal.completed, setGoalMeta optimistic concurrency, and atomic starter category on planGoal",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const stateDir = yield* Effect.promise(makeTempStateDir);
        const harness = makeHarness({ stateDir });
        yield* TestClock.setTime(Date.parse("2026-12-26T10:00:00.000Z"));
        const assistant = yield* harness.buildAssistant();
        const opened = yield* assistant.request({ action: "open" });
        // P0-A: Actual wire schema encode + decode MUST pass on open, read, save, and conflicting save!
        expect(() => decodeAssistantSnapshot(encodeAssistantSnapshot(opened))).not.toThrow();
        const readSnap = yield* assistant.request({ action: "read" });
        expect(readSnap.conflict).toBe(false);
        expect(() => decodeAssistantSnapshot(encodeAssistantSnapshot(readSnap))).not.toThrow();
        const savedSnap = yield* assistant.request({
          action: "save",
          id: opened.id,
          revision: readSnap.revision,
          content: "- wire verified\n",
        });
        expect(savedSnap.conflict).toBe(false);
        expect(() => decodeAssistantSnapshot(encodeAssistantSnapshot(savedSnap))).not.toThrow();
        const conflictSnap = yield* assistant.request({
          action: "save",
          id: opened.id,
          revision: readSnap.revision,
          content: "- stale write\n",
        });
        expect(conflictSnap.conflict).toBe(true);
        expect(() => decodeAssistantSnapshot(encodeAssistantSnapshot(conflictSnap))).not.toThrow();

        // #13 + P1-I: Create side chat, delete it -> cannot reattach same OR uppercase UUID on APFS!
        yield* assistant.updateWorkspace({
          threadId: opened.threadId,
          revision: 0,
          change: { action: "newChat", id: UUID_1, title: "Temp side chat", spaceId: null },
        });
        const sideId = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1);
        yield* assistant.updateWorkspace({
          threadId: opened.threadId,
          revision: 1,
          change: { action: "deleteChat", targetThreadId: sideId },
        });
        const resolveDeletedExit = yield* Effect.exit(
          assistant.resolvePersonalConversation(sideId),
        );
        expect(resolveDeletedExit._tag).toBe("Failure");
        const reuseDeletedExit = yield* Effect.exit(
          assistant.updateWorkspace({
            threadId: opened.threadId,
            revision: 2,
            change: { action: "newChat", id: UUID_1, title: "Reattach deleted", spaceId: null },
          }),
        );
        expect(reuseDeletedExit._tag).toBe("Failure");
        const uppercaseReuseExit = yield* Effect.exit(
          assistant.updateWorkspace({
            threadId: opened.threadId,
            revision: 2,
            change: {
              action: "newChat",
              id: UUID_1.toUpperCase(),
              title: "Reattach uppercase",
              spaceId: null,
            },
          }),
        );
        expect(uppercaseReuseExit._tag).toBe("Failure");

        // #24 + P2-H + UI P2 #11: Atomic category on `goal`/`planGoal`, revision bump on `setGoalMeta`,
        // stale `setGoalMeta` rejected, and `goal.completed` strictly authoritative!
        yield* assistant.updateWorkspace({
          threadId: opened.threadId,
          revision: 2,
          change: {
            action: "planGoal",
            id: UUID_2,
            title: "Run 5k",
            detail: "Morning jogs",
            spaceId: null,
            completed: false,
            source: null,
            category: "Health",
            origin: "user_goal",
          },
        });
        yield* assistant.updateWorkspace({
          threadId: opened.threadId,
          revision: 3,
          change: { action: "setGoalMeta", id: UUID_2, status: "paused", category: "Health" },
        });
        // P2-H: Stale revision after setGoalMeta MUST be rejected!
        const staleAfterMetaExit = yield* Effect.exit(
          assistant.updateWorkspace({
            threadId: opened.threadId,
            revision: 3,
            change: { action: "setGoalMeta", id: UUID_2, category: "Career" },
          }),
        );
        expect(staleAfterMetaExit._tag).toBe("Failure");
        yield* assistant.updateWorkspace({
          threadId: opened.threadId,
          revision: 4,
          change: {
            action: "goal",
            id: UUID_2,
            title: "Run 10k",
            detail: "Morning jogs",
            spaceId: null,
            completed: false,
            source: null,
          },
        });
        const stream = yield* collectWorkspaceStream(assistant, opened.threadId);
        const snap1 = yield* stream.take;
        expect(Result.isSuccess(snap1)).toBe(true);
        if (Result.isSuccess(snap1)) {
          const g = snap1.success.goals.find((row) => row.id === UUID_2);
          expect(g?.title).toBe("Run 10k");
          expect(g?.status).toBe("paused");
          expect(g?.completed).toBe(false);
        }
        // Complete via setGoalMeta -> syncs goal.completed = true & bumps workspace revision!
        yield* assistant.updateWorkspace({
          threadId: opened.threadId,
          revision: 5,
          change: { action: "setGoalMeta", id: UUID_2, status: "completed" },
        });
        const snap2 = yield* stream.take;
        expect(Result.isSuccess(snap2)).toBe(true);
        if (Result.isSuccess(snap2)) {
          expect(snap2.success.revision).toBe(6);
          const g = snap2.success.goals.find((row) => row.id === UUID_2);
          expect(g?.completed).toBe(true);
          expect(g?.status).toBe("completed");
        }
        yield* stream.stop;

        // #7: Legacy request read path reconciles & fails closed on corrupt exclusions.json!
        const exclusionsPath = `${stateDir}/pavra/memory-state/${opened.id}/exclusions.json`;
        yield* Effect.promise(() =>
          import("node:fs/promises").then(async (fs) => {
            await fs.mkdir(`${stateDir}/pavra/memory-state/${opened.id}`, {
              recursive: true,
              mode: 0o700,
            });
            await fs.writeFile(exclusionsPath, "{corrupt-exclusions", { mode: 0o600 });
          }),
        );
        const corruptReadExit = yield* Effect.exit(assistant.request({ action: "open" }));
        expect(corruptReadExit._tag).toBe("Failure");
      }),
    ),
);

it.effect(
  "Phase 1B hub createSideChatForHub: enforces Main-only creation, space validation, idempotency/conflict, initialPrompt dispatch with active model, and cleans up side-capture/chat-hub on deletion",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const stateDir = yield* Effect.promise(makeTempStateDir);
        const configuredModel: ModelSelection = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-5",
        };
        const harness = makeHarness({
          stateDir,
          pavraAssistantModel: configuredModel,
          providers: [makeTestProvider("claudeAgent", "claudeAgent", "claude-sonnet-4-5")],
          allowSendToThread: true,
        });
        const assistant = yield* harness.buildAssistant();
        yield* assistant.provision;
        const opened = yield* assistant.request({ action: "open" });

        // Add a valid space to workspace.
        yield* assistant.updateWorkspace({
          threadId: opened.threadId,
          revision: 0,
          change: { action: "space", id: UUID_1, title: "Core Infra", projectId: null },
        });

        // 1. Create side chat with valid space + initialPrompt from Main Chat.
        const created = yield* assistant.createSideChatForHub!({
          callerThreadId: opened.threadId,
          requestId: "hub-create-req-1",
          title: "Profiler audit",
          spaceId: UUID_1,
          initialPrompt: "Inspect heap allocations in PavraChatService",
        });
        expect(created.created).toBe(true);
        expect(created.dispatched).toBe(true);
        expect(created.spaceId).toBe(UUID_1);
        expect(harness.launchedInputs.at(-1)?.modelSelection).toEqual(configuredModel);
        expect(harness.sentMessages).toHaveLength(1);
        expect(harness.sentMessages[0]?.threadId).toBe(created.threadId);
        expect(harness.sentMessages[0]?.text).toBe("Inspect heap allocations in PavraChatService");

        // 2. Idempotent retry with identical requestId does NOT launch or re-send initialPrompt.
        const launchesBefore = harness.launchedInputs.length;
        const retried = yield* assistant.createSideChatForHub!({
          callerThreadId: opened.threadId,
          requestId: "hub-create-req-1",
          title: "Profiler audit",
          spaceId: UUID_1,
          initialPrompt: "Inspect heap allocations in PavraChatService",
        });
        expect(retried.threadId).toBe(created.threadId);
        expect(retried.created).toBe(false);
        expect(harness.launchedInputs).toHaveLength(launchesBefore);
        expect(harness.sentMessages).toHaveLength(1);

        // 3. Conflicting params on same requestId, unknown spaceId, and side-chat recursion are all rejected!
        expect(
          Result.isFailure(
            yield* Effect.result(
              assistant.createSideChatForHub!({
                callerThreadId: opened.threadId,
                requestId: "hub-create-req-1",
                title: "Different title",
                spaceId: UUID_1,
              }),
            ),
          ),
        ).toBe(true);
        expect(
          Result.isFailure(
            yield* Effect.result(
              assistant.createSideChatForHub!({
                callerThreadId: opened.threadId,
                requestId: "hub-create-bad-space",
                title: "Bad space",
                spaceId: UUID_5,
              }),
            ),
          ),
        ).toBe(true);
        expect(
          Result.isFailure(
            yield* Effect.result(
              assistant.createSideChatForHub!({
                callerThreadId: created.threadId,
                requestId: "hub-create-recurse",
                title: "Recursive side chat",
                spaceId: null,
              }),
            ),
          ),
        ).toBe(true);

        // 4. Deleting the side chat cleans up both side-capture.json and chat-hub/<bindingId>.json!
        const memStore = memoryVersionStore(stateDir);
        const hub = chatHubStore(stateDir);
        yield* Effect.promise(() =>
          memStore.updateSideCapture(opened.id, (cur) => ({
            ...cur,
            chats: [...cur.chats, { threadId: created.threadId, lastCapturedMessageId: "m-1" }],
          })),
        );
        yield* Effect.promise(() =>
          hub.recordExplicitReport(opened.id, {
            originChatId: created.threadId,
            originChatTitle: "Profiler audit",
            requestId: "rep-before-del",
            summary: "Heap spike traced to buffer cache",
            nowIso: IsoDateTime.make("2026-12-25T10:00:00.000Z"),
            nowMs: Date.parse("2026-12-25T10:00:00.000Z"),
          }),
        );
        const curWs = Option.getOrThrow(yield* firstWorkspace(assistant, opened.threadId));
        yield* assistant.updateWorkspace({
          threadId: opened.threadId,
          revision: curWs.revision,
          change: { action: "deleteChat", targetThreadId: created.threadId },
        });
        const sideCapAfter = yield* Effect.promise(() => memStore.readSideCapture(opened.id));
        expect(sideCapAfter.chats.some((c) => c.threadId === created.threadId)).toBe(false);
        const hubAfter = yield* Effect.promise(() => hub.read(opened.id));
        expect(hubAfter.pending.some((p) => p.originChatId === created.threadId)).toBe(false);
      }),
    ),
);

it.effect(
  "Probe 5 (P2-3): createSideChatForHub validates model selection via resolveAssistantModel (live Main Chat switch -> settings default -> initialSelection), propagates idempotency write failures, and rolls back workspace/thread on initialPrompt dispatch failure",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const stateDir = yield* Effect.promise(makeTempStateDir);
        const defaultClaude: ModelSelection = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-5",
        };
        const switchedGemini: ModelSelection = {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-2.5-pro",
        };
        const codexFallback: ModelSelection = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        };
        let failNextSend = false;
        const providerList: ServerProvider[] = [
          makeTestProvider("claudeAgent", "claudeAgent", "claude-sonnet-4-5"),
          makeTestProvider("antigravity", "antigravity", "gemini-2.5-pro"),
          makeTestProvider("codex", "codex", "gpt-5.4"),
        ];
        const harness = makeHarness({
          stateDir,
          pavraAssistantModel: defaultClaude,
          providers: providerList,
          allowSendToThread: true,
          failSendToThread: () => failNextSend,
        });
        const assistant = yield* harness.buildAssistant();
        yield* assistant.provision;
        const opened = yield* assistant.request({ action: "open" });

        // 1. Live switched Main Chat modelSelection (antigravity) takes precedence over settings.pavraAssistantModel (claudeAgent)!
        harness.threadMap.get(opened.threadId)!.modelSelection = switchedGemini;
        const createdSwitched = yield* assistant.createSideChatForHub!({
          callerThreadId: opened.threadId,
          requestId: "probe5-switched",
          title: "Switched provider chat",
          spaceId: null,
        });
        expect(harness.launchedInputs.at(-1)?.modelSelection).toEqual(switchedGemini);
        expect(createdSwitched.created).toBe(true);

        // 2. When Main Chat's model becomes unavailable/unauthenticated, fall back to validated settings.pavraAssistantModel!
        providerList[1] = makeTestProvider("antigravity", "antigravity", "gemini-2.5-pro", {
          authStatus: "unauthenticated",
        });
        const createdDefaultFallback = yield* assistant.createSideChatForHub!({
          callerThreadId: opened.threadId,
          requestId: "probe5-default-fallback",
          title: "Settings default fallback chat",
          spaceId: null,
        });
        expect(harness.launchedInputs.at(-1)?.modelSelection).toEqual(defaultClaude);
        expect(createdDefaultFallback.created).toBe(true);

        // 3. When BOTH Main Chat model AND settings.pavraAssistantModel are unavailable, fall back to initialSelection (healthy codex)!
        providerList[0] = makeTestProvider("claudeAgent", "claudeAgent", "claude-sonnet-4-5", {
          enabled: false,
        });
        const createdInitialFallback = yield* assistant.createSideChatForHub!({
          callerThreadId: opened.threadId,
          requestId: "probe5-initial-fallback",
          title: "Initial selection fallback chat",
          spaceId: null,
        });
        expect(harness.launchedInputs.at(-1)?.modelSelection).toEqual(codexFallback);
        expect(createdInitialFallback.created).toBe(true);

        // 4. Failed initialPrompt dispatch on a brand-new side chat rolls back workspace.json, chat-hub idempotency, AND deletes the thread!
        const wsBeforeDispatchFail = Option.getOrThrow(
          yield* firstWorkspace(assistant, opened.threadId),
        );
        failNextSend = true;
        const failedDispatch = yield* Effect.result(
          assistant.createSideChatForHub!({
            callerThreadId: opened.threadId,
            requestId: "probe5-dispatch-fail",
            title: "Orphan candidate",
            spaceId: null,
            initialPrompt: "This dispatch will fail",
          }),
        );
        failNextSend = false;
        expect(Result.isFailure(failedDispatch)).toBe(true);
        const wsAfterDispatchFail = Option.getOrThrow(
          yield* firstWorkspace(assistant, opened.threadId),
        );
        expect(wsAfterDispatchFail.chats.map((c) => c.title)).toEqual(
          wsBeforeDispatchFail.chats.map((c) => c.title),
        );
        expect(wsAfterDispatchFail.chats.some((c) => c.title === "Orphan candidate")).toBe(false);
        const rolledBackLaunch = harness.launchedInputs.at(-1)!;
        expect(harness.threadMap.get(rolledBackLaunch.threadId!)?.deletedAt).not.toBeNull();
        expect(
          yield* Effect.promise(() =>
            chatHubStore(stateDir).lookupCreateIdempotency(opened.id, "probe5-dispatch-fail"),
          ),
        ).toBeNull();

        // 5. Idempotency persistence failure MUST NOT be swallowed with Effect.ignore — fails cleanly and rolls back!
        const chatHubDir = NodePath.join(stateDir, "pavra", "chat-hub");
        const chatHubFile = NodePath.join(chatHubDir, `${opened.id}.json`);
        // Make chat-hub dir read-only during write while allowing read so lookup succeeds and recordCreateIdempotency fails!
        yield* Effect.promise(() => NodeFSP.chmod(chatHubDir, 0o500));
        const failedIdem = yield* Effect.result(
          assistant.createSideChatForHub!({
            callerThreadId: opened.threadId,
            requestId: "probe5-idem-fail",
            title: "Unpersisted idempotency chat",
            spaceId: null,
          }),
        ).pipe(
          Effect.ensuring(Effect.promise(() => NodeFSP.chmod(chatHubDir, 0o700).catch(() => {}))),
        );
        expect(Result.isFailure(failedIdem)).toBe(true);
        const wsAfterIdemFail = Option.getOrThrow(
          yield* firstWorkspace(assistant, opened.threadId),
        );
        expect(wsAfterIdemFail.chats.some((c) => c.title === "Unpersisted idempotency chat")).toBe(
          false,
        );
        const rolledBackIdemLaunch = harness.launchedInputs.at(-1)!;
        expect(harness.threadMap.get(rolledBackIdemLaunch.threadId!)?.deletedAt).not.toBeNull();
        // Ensure chat-hub file itself remains healthy after chmod restore.
        expect(yield* Effect.promise(() => NodeFSP.stat(chatHubFile).then(() => true))).toBe(true);
      }),
    ),
);
