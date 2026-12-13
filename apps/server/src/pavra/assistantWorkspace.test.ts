// oxlint-disable effecttsgo/node-builtin-import -- Verify real atomic workspace files, links, permissions and binding isolation on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  OrchestrationDispatchCommandError,
  PAVRA_ASSISTANT_PROJECT_PREFIX,
  PAVRA_SIDE_CHAT_PREFIX,
  PavraWorkspace,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type PavraWorkspaceUpdate,
  type Project,
  type ServerSettings,
} from "@t3tools/contracts";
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
import { layerEmpty as layerEmptyProviders } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as PavraAssistant from "./PavraAssistant.ts";
import * as PavraTaskEngine from "./PavraTaskEngine.ts";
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
    latestRunId: null,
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
  readonly onLaunch?: (input: ThreadLaunchInput) => Effect.Effect<void>;
}

async function writeNetworkFile(stateDir: string, role: "coordinator" | "member") {
  const secretsDir = NodePath.join(stateDir, "secrets");
  await NodeFSP.mkdir(secretsDir, { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(
    NodePath.join(secretsDir, "pavra-network.json"),
    JSON.stringify({
      version: 1,
      name: role === "coordinator" ? "Spark" : "Mac",
      role,
      members: [],
      projects: [],
      secretKey: "11".repeat(32),
      registrationKey: "22".repeat(32),
      relayUrl: "ws://127.0.0.1:24931",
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
  let settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    pavraAssistantModel: options.pavraAssistantModel ?? null,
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
    getShellSnapshot: ({ threadIds }: { readonly threadIds: readonly ThreadId[] }) =>
      Effect.sync(() => {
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
        }
        return {} as never;
      }),
    sendToThread: () => Effect.die("workspace must never send messages"),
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
    stateDir: options.stateDir,
    secretsDir: NodePath.join(options.stateDir, "secrets"),
  } as ServerConfig["Service"];

  const secureRandom = {
    uuidV4: () => Effect.sync(() => NodeCrypto.randomUUID()),
  } as unknown as SecureRandom.SecureRandom["Service"];

  const dependencies = Layer.mergeAll(
    Layer.succeed(ServerConfig, serverConfig),
    Layer.succeed(ProjectService, projectService),
    Layer.succeed(ThreadManagementService, threadService),
    Layer.succeed(ThreadLaunchService, launchService),
    layerEmptyProviders,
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
    dependencies,
    buildAssistant,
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

it.effect("exposes pavraWorkspace on standalone and coordinator hosts, never on members", () =>
  Effect.gen(function* () {
    const standaloneDir = yield* Effect.promise(makeTempStateDir);
    const standalone = yield* makeHarness({ stateDir: standaloneDir }).buildAssistant();
    expect(standalone.features().pavraWorkspace).toBe(true);
    expect(standalone.features().pavraAssistant).toBe(true);

    const coordinatorDir = yield* Effect.promise(makeTempStateDir);
    yield* Effect.promise(() => writeNetworkFile(coordinatorDir, "coordinator"));
    const coordinator = yield* makeHarness({ stateDir: coordinatorDir }).buildAssistant();
    expect(coordinator.features().pavraWorkspace).toBe(true);

    const memberDir = yield* Effect.promise(makeTempStateDir);
    yield* Effect.promise(() => writeNetworkFile(memberDir, "member"));
    const memberHarness = makeHarness({ stateDir: memberDir });
    const member = yield* memberHarness.buildAssistant();
    expect(member.features().pavraWorkspace).toBeUndefined();
    expect(member.features().pavraAssistant).toBeUndefined();

    // Even if a stale personal binding exists on disk, a member machine must refuse workspace access.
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
      const machineId = assistant.network!.id;
      const task = {
        text: "Task summary",
        status: "completed" as const,
        machineId,
        attempted: true,
        returned: true,
      };
      const staleTask = "e".repeat(64);
      yield* Effect.promise(() =>
        taskLedger(NodePath.join(stateDir, "secrets"), machineId).write({
          version: 1,
          machineId,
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
      const supervisor = yield* assistant.request({ action: "open", role: "supervisor" });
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
      // Unregistered thread with the side-chat prefix inside the personal project must still be denied.
      const spoofedInProject = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_5);
      harness.addThread(spoofedInProject, opened.projectId);

      // Supervisor, ordinary, and unregistered prefix threads cannot read or write workspace.
      for (const unauthorized of [supervisor.threadId, ordinaryThread, spoofedInProject]) {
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

      // Side chat gets NO main-session memory and NO supervisor/pavra_task authority.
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
      expect(sideTurnContext).not.toContain("TOP_SECRET_PERSONAL_NOTE");
      expect(sideTurnContext).not.toContain("pavra_task");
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
      expect(
        Result.isFailure(yield* Effect.result(taskEngine.run(sideChatId, { action: "machines" }))),
      ).toBe(true);
      expect(Result.isFailure(yield* Effect.result(taskEngine.details(sideChatId, TASK_ID)))).toBe(
        true,
      );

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
      // Soft archive does not archive the native thread.
      expect(harness.threadMap.get(sideChatId)?.archivedAt).toBeNull();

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
      expect(phoneInitial).toEqual(macInitial);

      yield* assistant.updateWorkspace({
        threadId: sideChatId,
        revision: 1,
        change: { action: "rename", displayName: "Shared Pavra" },
      });
      const macUpdate = Result.getOrThrow(yield* macStream.take);
      const phoneUpdate = Result.getOrThrow(yield* phoneStream.take);
      expect(macUpdate.revision).toBe(2);
      expect(macUpdate.displayName).toBe("Shared Pavra");
      expect(phoneUpdate).toEqual(macUpdate);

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
