// oxlint-disable effecttsgo/node-builtin-import -- Verify real atomic journal files, v1 compatibility, and corrupted file rejection on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import { afterEach, expect, it } from "@effect/vitest";
import {
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type CommandId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  PAVRA_BRIEF_LATER_MS,
  PAVRA_BRIEF_SIGNALS_MAX,
  type PavraJournal,
  type PavraJournalChange,
  type PavraJournalItem,
} from "@t3tools/contracts/pavraJournal";
import { PAVRA_SIDE_CHAT_PREFIX } from "@t3tools/contracts/pavraWorkspace";
import type { Project } from "@t3tools/contracts/project";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
import { AssistantFileError } from "./assistantHome.ts";
import { changeJournal } from "./journalChanges.ts";
import { appendDigests, reconcileSources } from "./journalDigest.ts";
import { conversationFile, sharedFile, type Conversation } from "./journalStore.ts";
import { JournalWriter } from "./JournalWriter.ts";
import * as PavraAssistant from "./PavraAssistant.ts";
import * as PavraJournalService from "./PavraJournalService.ts";
import * as PavraTaskEngine from "./PavraTaskEngine.ts";
import { taskKey, taskLedger } from "./taskLedger.ts";
import { TopicNewsFetch } from "./topicNews.ts";

const isDispatchError = Schema.is(OrchestrationDispatchCommandError);
const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";
const TASK_ID = "a".repeat(64);

const tempRoots: string[] = [];
async function makeTempStateDir(): Promise<string> {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-briefing-"));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((root) => NodeFSP.rm(root, { recursive: true, force: true })),
  );
});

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
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: record.timeline?.length ?? 0,
    visibleItemCount: record.timeline?.length ?? 0,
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

async function writeCoordinatorNetwork(stateDir: string) {
  const secretsDir = NodePath.join(stateDir, "secrets");
  await NodeFSP.mkdir(secretsDir, { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(
    NodePath.join(secretsDir, "pavra-network.json"),
    JSON.stringify({
      version: 1,
      name: "Spark",
      role: "coordinator",
      members: [
        {
          name: "Builder",
          origin: pavraRelayOrigin(
            "ws://127.0.0.1:24931",
            noisePublicKey(new Uint8Array(32).fill(7)),
          ),
          token: "8".repeat(64),
        },
      ],
      projects: [],
      secretKey: "11".repeat(32),
      registrationKey: "22".repeat(32),
      relayUrl: "ws://127.0.0.1:24931",
    }),
    { mode: 0o600 },
  );
}

const briefingHarness = Effect.fn("test.briefingHarness")(function* (coordinator = false) {
  const stateDir = yield* Effect.promise(makeTempStateDir);
  if (coordinator) yield* Effect.promise(() => writeCoordinatorNetwork(stateDir));
  const projectMap = new Map<ProjectId, FakeProjectRecord>();
  const threadMap = new Map<ThreadId, FakeThreadRecord>();
  const receipts = new Set<CommandId>();
  let settings: ServerSettings = { ...DEFAULT_SERVER_SETTINGS, pavraAssistantModel: null };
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
    getTimelinePage: (id: ThreadId, options: { limit: number; itemId?: TurnItemId }) =>
      Effect.sync(() => {
        const rows = threadMap.get(id)?.timeline ?? [];
        return {
          items: options.itemId
            ? rows.filter((row) => row.sourceItemId === options.itemId)
            : rows.slice(-options.limit),
        };
      }),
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
        return found && found.deletedAt === null ? toThreadShell(found) : null;
      }),
    hasReceipt: (commandId: CommandId) => Effect.sync(() => receipts.has(commandId)),
    dispatch: () => Effect.succeed({} as never),
    sendToThread: () => Effect.die("briefing must never send messages"),
  } as unknown as ThreadManagementService["Service"];

  const launchService = {
    launch: (input: ThreadLaunchInput) =>
      Effect.sync(() => {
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

  const dependencies = Layer.mergeAll(
    Layer.succeed(ServerConfig, {
      baseDir: stateDir,
      stateDir,
      secretsDir: NodePath.join(stateDir, "secrets"),
    } as ServerConfig["Service"]),
    Layer.succeed(ProjectService, projectService),
    Layer.succeed(ThreadManagementService, threadService),
    Layer.succeed(ThreadLaunchService, launchService),
    layerEmptyProviders,
    Layer.succeed(ServerSettingsService, {
      getSettings: Effect.sync(() => settings),
      updateSettings: (patch: Partial<ServerSettings>) =>
        Effect.sync(() => {
          settings = { ...settings, ...patch };
          return settings;
        }),
    } as unknown as ServerSettingsService["Service"]),
    Layer.succeed(CommandReceipts.OrchestrationCommandReceiptRepository, {
      hasExplicitModelSelection: () => Effect.succeed(false),
    } as unknown as CommandReceipts.OrchestrationCommandReceiptRepository["Service"]),
    Layer.succeed(SecureRandom.SecureRandom, {
      uuidV4: () => Effect.sync(() => NodeCrypto.randomUUID()),
    } as unknown as SecureRandom.SecureRandom["Service"]),
  );

  const assistant = yield* PavraAssistant.make.pipe(Effect.provide(dependencies));
  if (coordinator) yield* assistant.provision;
  const main = yield* assistant.request({ action: "open" });
  const binding = yield* assistant.resolve("personal");
  const prompts: string[] = [];
  const results = [
    {
      index: 0,
      note: "",
      headline: "安卓发布检查",
      update: "核对打包版本与签名",
      idea: "验证发布包",
      reason: "尚未验收",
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
      Effect.provide(dependencies),
    );
  const service = yield* build();
  const view = (id: ThreadId) =>
    service.subscribe(id).pipe(Stream.runHead, Effect.map(Option.getOrThrow));
  const set = (current: PavraJournal, change: PavraJournalChange) =>
    service.update({ threadId: current.threadId, revision: current.revision, change });
  function reply(threadId: ThreadId, at: DateTime.Utc, text: string, turn: string) {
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
      text: "请帮我跟踪这次发布进度",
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
    const existing = threadMap.get(threadId)!.timeline ?? [];
    threadMap.get(threadId)!.timeline = [
      ...existing,
      ...[request, answer].map((item, idx) => ({
        item,
        position: existing.length + idx,
        visibility: "local" as const,
        sourceItemId: item.id,
        sourceThreadId: threadId,
      })),
    ];
  }
  return {
    stateDir,
    assistant,
    main,
    binding,
    service,
    build,
    view,
    set,
    reply,
    prompts,
    results,
  };
});

it.effect(
  "reads legacy v1 journals, preserves briefing across old-client preference saves, and blocks stale preference/read overwrites",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-15T08:00:00.000Z"));
      const { stateDir, main, binding, service, build, view, set } = yield* briefingHarness();
      const file = conversationFile(stateDir, binding, main.threadId);
      const itemA: PavraJournalItem = {
        id: taskKey("brief", main.threadId, "m-1"),
        title: "Android 打包进展",
        detail: "检查签名与构建产物",
        updatedAt: "2026-12-15T07:50:00.000Z",
        reason: "conversation",
        source: { kind: "message", threadId: main.threadId, messageId: "m-1" },
      };
      const itemB: PavraJournalItem = {
        id: taskKey("brief", main.threadId, "m-2"),
        title: "周末天气提醒",
        detail: "周六多云转晴",
        updatedAt: "2026-12-15T07:40:00.000Z",
        reason: "conversation",
        source: { kind: "message", threadId: main.threadId, messageId: "m-2" },
      };

      // Write an authentic legacy v1 file on disk with no `briefing` field.
      const legacy = yield* Effect.promise(file.read);
      yield* Effect.promise(() =>
        file.write({
          ...legacy,
          feed: [itemA, itemB],
        }),
      );
      expect(yield* Effect.promise(file.read)).not.toHaveProperty("briefing");

      // New host always exposes `briefing` in PavraJournal.
      const initial = yield* view(main.threadId);
      expect(initial.briefing).toEqual({ focus: "", read: [], feedback: [] });

      yield* set(initial, { action: "briefFocus", focus: "Android,\n打包" });
      yield* set(yield* view(main.threadId), {
        action: "briefRead",
        itemIds: [itemA.id],
        read: true,
      });
      yield* set(yield* view(main.threadId), {
        action: "briefFeedback",
        itemId: itemB.id,
        kind: "irrelevant",
      });

      const afterBrief = yield* view(main.threadId);
      expect(afterBrief.briefing?.focus).toBe("Android,\n打包");
      expect(afterBrief.briefing?.read).toEqual([itemA.id]);
      expect(afterBrief.briefing?.feedback).toMatchObject([
        { itemId: itemB.id, kind: "irrelevant", until: null },
      ]);
      expect(afterBrief.briefing?.signals).toHaveLength(1);

      // Old client saving preferences must not erase briefing focus, read, feedback, or signals.
      yield* set(afterBrief, {
        action: "preferences",
        preferences: { ...afterBrief.preferences, quietFrom: 23 * 60 },
      });

      // Stale briefRead against old revision must fail instead of overwriting preferences.
      const staleError = yield* Effect.flip(
        set(afterBrief, { action: "briefRead", itemIds: [itemB.id], read: true }),
      );
      expect(isDispatchError(staleError)).toBe(true);

      // Restarting service loads persisted briefing and preferences intact.
      const restarted = yield* build();
      const loaded = yield* restarted
        .subscribe(main.threadId)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      expect(loaded.preferences.quietFrom).toBe(23 * 60);
      expect(loaded.briefing?.focus).toBe("Android,\n打包");
      expect(loaded.briefing?.read).toEqual([itemA.id]);
      expect(loaded.briefing?.feedback).toMatchObject([
        { itemId: itemB.id, kind: "irrelevant", until: null },
      ]);
      expect(loaded.briefing?.signals).toHaveLength(1);

      // Retry with fresh revision updates read without disturbing preferences.
      yield* restarted.update({
        threadId: loaded.threadId,
        revision: loaded.revision,
        change: { action: "briefRead", itemIds: [itemA.id], read: false },
      });
      const finalView = yield* view(main.threadId);
      expect(finalView.preferences.quietFrom).toBe(23 * 60);
      expect(finalView.briefing?.read).toEqual([]);
      expect(finalView.briefing?.focus).toBe("Android,\n打包");
      void service;
    }),
);

it.effect(
  "isolates briefing state strictly per chat across main, side and space chats without extra model or network calls",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-15T08:00:00.000Z"));
      const { stateDir, assistant, main, binding, service, view, set, prompts } =
        yield* briefingHarness();

      yield* assistant.updateWorkspace({
        threadId: main.threadId,
        revision: 0,
        change: { action: "newChat", id: UUID_1, title: "旁聊", spaceId: null },
      });
      yield* assistant.updateWorkspace({
        threadId: main.threadId,
        revision: 1,
        change: { action: "space", id: UUID_2, title: "空间", projectId: null },
      });
      const pageInit = yield* service
        .subscribePage(main.threadId, UUID_2)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      const spaceEditor = (yield* service.updatePage({
        threadId: main.threadId,
        spaceId: UUID_2,
        revision: pageInit.revision,
        change: { action: "openEditor" },
      })).editorThreadId!;
      const side = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1);

      const mainItem: PavraJournalItem = {
        id: taskKey("brief", main.threadId, "main-only"),
        title: "主聊私密动态",
        detail: "仅主聊可见",
        updatedAt: "2026-12-15T07:55:00.000Z",
        reason: "conversation",
        source: { kind: "message", threadId: main.threadId, messageId: "main-only" },
      };
      const mainFile = conversationFile(stateDir, binding, main.threadId);
      yield* Effect.promise(() =>
        mainFile.read().then((doc) => mainFile.write({ ...doc, feed: [mainItem] })),
      );

      yield* set(yield* view(main.threadId), { action: "briefFocus", focus: "私密关键词" });
      yield* set(yield* view(main.threadId), {
        action: "briefRead",
        itemIds: [mainItem.id],
        read: true,
      });
      yield* set(yield* view(main.threadId), {
        action: "briefFeedback",
        itemId: mainItem.id,
        kind: "repetitive",
      });

      // Side chat and space chat remain completely isolated with zero shared preferences or signals.
      const sideView = yield* view(side);
      const spaceView = yield* view(spaceEditor);
      expect(sideView.briefing).toEqual({ focus: "", read: [], feedback: [] });
      expect(spaceView.briefing).toEqual({ focus: "", read: [], feedback: [] });

      // Cross-chat itemId mutations are rejected cleanly.
      expect(
        isDispatchError(
          yield* Effect.flip(
            set(sideView, { action: "briefRead", itemIds: [mainItem.id], read: true }),
          ),
        ),
      ).toBe(true);
      expect(
        isDispatchError(
          yield* Effect.flip(
            set(spaceView, { action: "briefFeedback", itemId: mainItem.id, kind: "hide" }),
          ),
        ),
      ).toBe(true);

      // No model prompts or network fetches were triggered by briefing operations.
      let fetches = 0;
      yield* service.tick.pipe(
        Effect.provideService(TopicNewsFetch, () => {
          fetches += 1;
          return Promise.resolve(new Response("<rss><channel></channel></rss>"));
        }),
      );
      expect(prompts).toHaveLength(0);
      expect(fetches).toBe(0);
    }),
);

it.effect(
  "keeps batch briefRead explicit without clearing important reminders and handles task transitions cleanly",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-15T09:00:00.000Z"));
      const { stateDir, assistant, main, binding, build, view, set } = yield* briefingHarness(true);
      const machineId = assistant.network!.id;
      const ledger = taskLedger(NodePath.join(stateDir, "secrets"), machineId);
      const writeTask = (status: "waiting" | "failed", updatedAt: string) =>
        Effect.promise(() =>
          ledger.write({
            version: 1,
            machineId,
            inbox: [],
            outbox: [
              {
                id: TASK_ID,
                text: "构建发布版本",
                machineId: assistant.network!.members[0]!.id,
                assistant: main.threadId,
                attempted: true,
                returned: status === "failed",
                status,
                updatedAt,
              },
            ],
          }),
        );
      yield* writeTask("waiting", "2026-12-15T08:30:00.000Z");

      const conv1: PavraJournalItem = {
        id: taskKey("brief", main.threadId, "c1"),
        title: "第一条对话简报",
        detail: "细节一",
        updatedAt: "2026-12-15T08:40:00.000Z",
        reason: "conversation",
        source: { kind: "message", threadId: main.threadId, messageId: "c1" },
      };
      const conv2: PavraJournalItem = {
        id: taskKey("brief", main.threadId, "c2"),
        title: "第二条对话简报",
        detail: "细节二",
        updatedAt: "2026-12-15T08:50:00.000Z",
        reason: "conversation",
        source: { kind: "message", threadId: main.threadId, messageId: "c2" },
      };
      const file = conversationFile(stateDir, binding, main.threadId);
      yield* Effect.promise(() =>
        file.read().then((doc) =>
          file.write({
            ...doc,
            preferences: { ...doc.preferences, importantReminders: true },
            feed: [conv2, conv1],
          }),
        ),
      );

      const before = yield* view(main.threadId);
      const waitingId = before.reminders[0]!;
      expect(before.reminders).toEqual([waitingId]);

      // Batch mark waitingId and conv1 read: conv2 remains unread and waitingId stays in reminders.
      yield* set(before, { action: "briefRead", itemIds: [waitingId, conv1.id], read: true });
      const afterRead = yield* view(main.threadId);
      expect(afterRead.briefing?.read).toEqual([waitingId, conv1.id]);
      expect(afterRead.reminders).toEqual([waitingId]);

      // Task transitions to failed: stale waitingId read/feedback is pruned from view, new failed id surfaces unread.
      yield* set(afterRead, { action: "briefFeedback", itemId: waitingId, kind: "later" });
      yield* writeTask("failed", "2026-12-15T09:05:00.000Z");
      const reloaded = yield* build();
      const failedView = yield* reloaded
        .subscribe(main.threadId)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      const failedId = failedView.reminders[0]!;
      expect(failedId).not.toBe(waitingId);
      expect(failedView.briefing?.read).toEqual([conv1.id]);
      expect(failedView.briefing?.feedback).toEqual([]);
    }),
);

it.effect(
  "preserves active later news across 6h topic refresh, revokes topic signals on disable/remove, supports undo, and keeps dismiss permanent",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-15T08:00:00.000Z"));
      const { stateDir, main, binding, service, view, set } = yield* briefingHarness();
      yield* set(yield* view(main.threadId), { action: "addTopic", query: "高铁动态" });
      const topicId = (yield* view(main.threadId)).topics[0]!.id;
      yield* set(yield* view(main.threadId), { action: "enableTopic", id: topicId, enabled: true });

      let wave = 0;
      const tick = Effect.gen(function* () {
        wave += 1;
        const at = yield* DateTime.now;
        const xml =
          wave === 1
            ? "<rss><channel>" +
              "<item><title>首波高铁调图</title><source>交通报</source><pubDate>" +
              DateTime.formatIso(at) +
              "</pubDate><link>https://news.google.com/rss/articles/rail-w1-a</link></item>" +
              "<item><title>首波车站改造</title><source>日报</source><pubDate>" +
              DateTime.formatIso(at) +
              "</pubDate><link>https://news.google.com/rss/articles/rail-w1-b</link></item>" +
              "</channel></rss>"
            : "<rss><channel>" +
              "<item><title>次波春运加开</title><source>交通报</source><pubDate>" +
              DateTime.formatIso(at) +
              "</pubDate><link>https://news.google.com/rss/articles/rail-w2-a</link></item>" +
              "</channel></rss>";
        yield* service.tick.pipe(
          Effect.provideService(TopicNewsFetch, () =>
            Promise.resolve(
              new Response(xml, { headers: { "content-type": "application/rss+xml" } }),
            ),
          ),
        );
      });

      yield* tick;
      const w1 = yield* view(main.threadId);
      const itemA = w1.feed.find((item) => item.title === "首波高铁调图")!;
      const itemB = w1.feed.find((item) => item.title === "首波车站改造")!;
      expect(itemA).toBeDefined();
      expect(itemB).toBeDefined();

      // Mark itemA as later (24h) and itemB as irrelevant.
      yield* set(w1, { action: "briefFeedback", itemId: itemA.id, kind: "later" });
      const afterLater = yield* view(main.threadId);
      expect(afterLater.briefing?.feedback).toMatchObject([
        {
          itemId: itemA.id,
          kind: "later",
          until: DateTime.formatIso(
            DateTime.makeUnsafe(Date.parse("2026-12-15T08:00:00.000Z") + PAVRA_BRIEF_LATER_MS),
          ),
        },
      ]);
      yield* set(afterLater, { action: "briefFeedback", itemId: itemB.id, kind: "irrelevant" });
      const afterIrr = yield* view(main.threadId);
      expect(afterIrr.briefing?.signals).toHaveLength(1);

      // Switching from irrelevant to hide ("只隐藏") clears the negative signal.
      yield* set(afterIrr, { action: "briefFeedback", itemId: itemB.id, kind: "hide" });
      expect((yield* view(main.threadId)).briefing?.signals).toBeUndefined();

      // Re-apply repetitive, then undo removes both feedback and signal.
      yield* set(yield* view(main.threadId), {
        action: "briefFeedback",
        itemId: itemB.id,
        kind: "repetitive",
      });
      expect((yield* view(main.threadId)).briefing?.signals).toHaveLength(1);
      yield* set(yield* view(main.threadId), {
        action: "briefFeedback",
        itemId: itemB.id,
        kind: "undo",
      });
      const afterUndo = yield* view(main.threadId);
      expect(afterUndo.briefing?.signals).toBeUndefined();
      expect(afterUndo.briefing?.feedback.some((f) => f.itemId === itemB.id)).toBe(false);

      // Six hours later, a topic refresh brings new headlines while preserving actively snoozed itemA.
      yield* TestClock.adjust("6 hours");
      yield* tick;
      const w2 = yield* view(main.threadId);
      expect(w2.feed.some((item) => item.id === itemA.id)).toBe(true);
      expect(w2.feed.some((item) => item.title === "次波春运加开")).toBe(true);
      expect(w2.feed.find((item) => item.id === itemA.id)?.updatedAt).toBe(itemA.updatedAt);

      // Mark new article repetitive, then disable topic: revoked topic cleans items, feedback, read, and signals on disk.
      const w2New = w2.feed.find((item) => item.title === "次波春运加开")!;
      yield* set(w2, { action: "briefFeedback", itemId: w2New.id, kind: "repetitive" });
      yield* set(yield* view(main.threadId), {
        action: "enableTopic",
        id: topicId,
        enabled: false,
      });
      const disabled = yield* view(main.threadId);
      expect(disabled.feed).toEqual([]);
      expect(disabled.briefing?.feedback).toEqual([]);
      expect(disabled.briefing?.signals).toBeUndefined();
      const stored = yield* Effect.promise(conversationFile(stateDir, binding, main.threadId).read);
      expect(stored.briefing?.signals).toBeUndefined();

      // Legacy dismiss remains permanent and cleans briefing entries for that item.
      const permItem: PavraJournalItem = {
        id: taskKey("brief", main.threadId, "perm"),
        title: "永久忽略测试",
        detail: "不再恢复",
        updatedAt: "2026-12-15T14:00:00.000Z",
        reason: "conversation",
        source: { kind: "message", threadId: main.threadId, messageId: "perm" },
      };
      const file = conversationFile(stateDir, binding, main.threadId);
      yield* Effect.promise(() =>
        file.read().then((doc) => file.write({ ...doc, feed: [permItem] })),
      );
      yield* set(yield* view(main.threadId), {
        action: "briefRead",
        itemIds: [permItem.id],
        read: true,
      });
      yield* set(yield* view(main.threadId), { action: "dismiss", itemId: permItem.id });
      const dismissed = yield* view(main.threadId);
      expect(dismissed.feed).toEqual([]);
      expect(dismissed.briefing?.read).toEqual([]);
      const diskAfterDismiss = yield* Effect.promise(file.read);
      expect(diskAfterDismiss.ignored).toContain(permItem.id);
      expect(diskAfterDismiss.briefing?.read).toEqual([]);
    }),
);

it.effect(
  "rejects corrupted journal briefing files without breaking sibling chats, keeps urgent tasks under overflow, and deduplicates ideas",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-15T10:00:00.000Z"));
      const { stateDir, assistant, main, binding, service, view, set, reply } =
        yield* briefingHarness();

      // Create a healthy side chat alongside main chat.
      yield* assistant.updateWorkspace({
        threadId: main.threadId,
        revision: 0,
        change: { action: "newChat", id: UUID_1, title: "健康旁聊", spaceId: null },
      });
      const side = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + UUID_1);

      // Corrupt main chat journal on disk (later feedback missing `until`).
      const mainFile = conversationFile(stateDir, binding, main.threadId);
      const validDoc = yield* Effect.promise(mainFile.read);
      const corruptPath = NodePath.join(
        stateDir,
        "pavra",
        "journals",
        binding.id,
        "chat-" + taskKey(main.threadId) + ".json",
      );
      yield* Effect.promise(() =>
        NodeFSP.mkdir(NodePath.dirname(corruptPath), { recursive: true, mode: 0o700 }),
      );
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          corruptPath,
          JSON.stringify({
            ...validDoc,
            briefing: {
              focus: "",
              read: [],
              feedback: [{ itemId: "1".repeat(64), kind: "later", until: null }],
            },
          }),
          { mode: 0o600 },
        ),
      );

      // Reading damaged chat fails safely with AssistantFileError.
      yield* Effect.promise(() =>
        expect(mainFile.read()).rejects.toBeInstanceOf(AssistantFileError),
      );

      // Background tick isolates damaged main chat and still processes healthy side chat,
      // while preserving side chat's briefing focus/read across background appendDigests.
      yield* set(yield* view(side), { action: "briefFocus", focus: "发布" });
      reply(side, yield* DateTime.now, "核对发布清单与签名状态。", "turn-1");
      yield* TestClock.adjust("5 minutes");
      yield* service.tick;
      const sideAfterDigest = yield* view(side);
      expect(sideAfterDigest.briefing?.focus).toBe("发布");
      expect(sideAfterDigest.feed[0]?.title).toBe("安卓发布检查");

      // Bounded signals + idea deduplication + urgent task retention under 24-item feed overflow.
      const common = yield* Effect.promise(sharedFile(stateDir, binding).read);
      let conv: Conversation = {
        ...validDoc,
        threadId: side,
        feed: Array.from({ length: 24 }, (_, idx) => ({
          id: taskKey("brief", side, "f-" + idx),
          title: "安卓专题更新 " + idx,
          detail: "内容",
          updatedAt: DateTime.formatIso(
            DateTime.makeUnsafe(Date.parse("2026-12-15T12:00:00.000Z") + idx * 1000),
          ),
          reason: "conversation" as const,
          source: { kind: "message" as const, threadId: side, messageId: "f-" + idx },
        })),
        ideas: [
          {
            id: taskKey("idea", side, "i-old"),
            title: "验证发布包",
            detail: "尚未验收",
            updatedAt: "2026-12-15T09:00:00.000Z",
            reason: "followUp",
            source: { kind: "message", threadId: side, messageId: "i-old" },
          },
        ],
      };

      // Add > PAVRA_BRIEF_SIGNALS_MAX irrelevant signals and verify strict bound.
      for (let i = 0; i < PAVRA_BRIEF_SIGNALS_MAX + 5; i++) {
        const synthetic: PavraJournalItem = {
          id: taskKey("sig", side, String(i)),
          title: "条目 " + i,
          detail: "测试 " + i,
          updatedAt: "2026-12-15T10:00:00.000Z",
          reason: "conversation",
          source: { kind: "message", threadId: side, messageId: "s-" + i },
        };
        const changed = changeJournal(
          conv,
          common,
          { action: "briefFeedback", itemId: synthetic.id, kind: "irrelevant" },
          "2026-12-15T10:00:00.000Z",
          UUID_2,
          { ...conv, feed: [synthetic] },
        );
        expect(changed).not.toBeNull();
        conv = changed!.local;
      }
      expect(conv.briefing?.signals?.length).toBe(PAVRA_BRIEF_SIGNALS_MAX);

      const recurring = [
        {
          id: TASK_ID,
          machineId: "e".repeat(64),
          machineName: "Builder",
          status: "completed" as const,
          updatedAt: "2026-12-15T12:59:00.000Z",
          title: "运行安卓测试",
          unreachable: false,
          recurringCandidate: true as const,
        },
      ];
      const suggested = reconcileSources(conv, { saved: [] }, recurring);
      const idea = suggested.ideas.find((row) => row.source.kind === "task");
      expect(idea).toMatchObject({ reason: "followUp", source: { kind: "task", taskId: TASK_ID } });
      expect(idea?.detail).toContain("至少三次");
      expect(suggested.reminders).toEqual([]);
      const disabled = reconcileSources(
        { ...suggested, preferences: { ...conv.preferences, autoBriefs: false } },
        { saved: [] },
        recurring,
      );
      expect(disabled.ideas.some((row) => row.source.kind === "task")).toBe(false);

      // Older waiting task must never be evicted by 24 newer focused items even when importantReminders is false.
      const reconciled = reconcileSources(
        {
          ...conv,
          preferences: { ...conv.preferences, importantReminders: false },
          briefing: { ...conv.briefing!, focus: "安卓" },
        },
        { saved: [] },
        [
          {
            id: TASK_ID,
            machineId: "e".repeat(64),
            machineName: "Mac",
            status: "waiting",
            updatedAt: "2026-12-15T01:00:00.000Z",
            title: "Urgent task",
            unreachable: false,
          },
        ],
        Date.parse("2026-12-15T13:00:00.000Z"),
      );
      expect(
        reconciled.feed.some((item) => item.source.kind === "task" && item.reason === "waiting"),
      ).toBe(true);
      expect(reconciled.feed).toHaveLength(24);

      // Duplicate idea from a newer turn deduplicates and preserves the newer item's original time and source.
      const pair = {
        request: {
          threadId: side,
          messageId: "u-new",
          text: "请再核对一次发布包",
          updatedAt: "2026-12-15T11:00:00.000Z",
        },
        answer: {
          threadId: side,
          messageId: "a-new",
          text: "好的，等待你验收。",
          updatedAt: "2026-12-15T11:01:00.000Z",
        },
      };
      const digested = appendDigests(
        conv,
        [pair],
        new Map([
          [
            pair,
            {
              index: 0,
              note: "",
              headline: "发布复核",
              update: "等待验收",
              idea: "验证发布包!",
              reason: "尚未验收",
            },
          ],
        ]),
        pair.answer.updatedAt,
        "2026-12-15T11:06:00.000Z",
      );
      expect(digested.ideas).toHaveLength(1);
      expect(digested.ideas[0]).toMatchObject({
        updatedAt: "2026-12-15T11:01:00.000Z",
        source: { kind: "message", threadId: side, messageId: "a-new" },
      });
    }),
);
