import {
  CommandId,
  MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL, DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PAVRA_ASSISTANT_THREAD_PREFIX,
  type PavraAssistantRequest,
  type PavraAssistantSnapshot,
  isPavraAssistantProject,
} from "@t3tools/contracts/pavraAssistant";
import {
  type PavraSource,
  type PavraWorkspace,
  PavraWorkspaceUpdate,
  isPavraSideChat,
} from "@t3tools/contracts/pavraWorkspace";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderAvailable,
  type ServerProvider,
  type ServerConfig as ClientServerConfig,
} from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { resolveAssistantModel } from "@t3tools/shared/pavra/assistantModel";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { AllowPavraThreadCreate } from "../orchestration-v2/Orchestrator.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as CommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import { Scheduler } from "../scheduling/Scheduler.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  isAssistantFileError,
  assistantHome,
  type AgentRole,
  type Binding,
  newBinding,
  sideChatAllowedRoots,
  sideChatHome,
  sideChatProjectId,
} from "./assistantHome.ts";
import {
  applyWorkspaceChange,
  assistantWorkspaceStore,
  isValidSideChatId,
  sameOptionalSource,
  sameWorkspace,
  sideChatThreadId,
  type StoredWorkspace,
} from "./assistantWorkspace.ts";

import { type Outbox, pruneCoordinatorLocalTasks, taskLedger } from "./taskLedger.ts";
import { changeResults, projectResults } from "./goalResults.ts";
import { summarizeTaskTitle } from "./taskProgress.ts";
import { changeTaskLink, projectActivity, recordDueGoals, retainActivity } from "./goalActivity.ts";
import {
  advanceChatWatchesAfterUnarchive,
  controlGoalWatch,
  hasDueWatch,
  nextDueGoalWork,
  projectTracking,
  pruneTrackingForGoalChange,
  retainTracking,
  runDueWatches,
  setGoalWatch,
} from "./goalChecks.ts";
import { decidePlan, listPlans, proposePlan } from "./goalPlans.ts";
import * as PavraPlanning from "./PavraPlanning.ts";
import { markGoalsDue, projectGoals, retainGoalReminders } from "./goalTracking.ts";
import {
  conversationFile,
  editorChat,
  editorId,
  pageFile,
  type Page,
  type Space,
} from "./journalStore.ts";
import { chatHubStore } from "./chatHubStore.ts";
import { chatPinStore, isDeletedSideChat } from "./chatPinStore.ts";
import { buildChatSeenMap, chatSeenStore, computeSideChatUnread } from "./chatSeenStore.ts";
import { feedBriefFile } from "./feedBriefStore.ts";
import { feedTasteFile } from "./feedTasteStore.ts";
import { goalBookkeepingStore } from "./goalBookkeepingStore.ts";
import {
  goalEventsHash,
  goalMetaStore,
  goalSnapshotFingerprint,
  workspaceSnapshotHash,
} from "./goalMetaStore.ts";
import { heartbeatStore } from "./heartbeatStore.ts";
import { memoryEmbeddingIndexStore } from "./memoryEmbeddingIndex.ts";
import { readStandingIdentityFile } from "./memoryStandingFiles.ts";
import {
  mergeWorkspaceForgetRollback,
  type WorkspaceForgetRequest,
  type WorkspaceForgetResult,
  type WorkspaceForgetRollback,
} from "./memoryForget.ts";
import { routineGoalLinksStore, routineReportModeStore } from "./routinesStore.ts";
import { sha256Hex, stableSavedExcerptRef } from "./memoryRedaction.ts";
import { removeSideChatMemoryDir } from "./memoryStandingFiles.ts";
import { buildExclusionLookup, memoryVersionStore } from "./memoryVersioning.ts";
import { emitSideChatRetired } from "./memoryWriteCoordinator.ts";
import { readNetwork, type PavraNetwork } from "./network.ts";
import { proactiveEditionsStore, proactiveOutreachStore } from "./proactiveEditions.ts";
import { spaceAppsStore } from "./spaceAppsStore.ts";
import { spaceProposalsStore } from "./spaceProposalsStore.ts";
import { spaceStateStore } from "./spaceStateStore.ts";
import { taskHandoffStore } from "./taskHandoffStore.ts";
import { taskHubStore } from "./taskHubStore.ts";

export class PavraAssistant extends Context.Service<
  PavraAssistant,
  {
    readonly network: PavraNetwork | null;
    readonly provision: Effect.Effect<void, OrchestrationDispatchCommandError>;
    readonly features: () => Pick<
      ClientServerConfig,
      | "pavraHost"
      | "pavraNode"
      | "pavraMachine"
      | "pavraAssistant"
      | "pavraWorkspace"
      | "pavraJournal"
      | "pavraMemory"
      | "pavraProactive"
      | "pavraProactiveOutreach"
      | "pavraExecutableIdeas"
      | "pavraGoalBookkeeping"
      | "pavraInteractiveSpaces"
      | "pavraMuse"
      | "pavraAssistantModelSettings"
      | "pavraPersonalProviderSwitch"
      | "pavraTaskApprovals"
    >;
    readonly resolve: (
      role: AgentRole,
    ) => Effect.Effect<Binding, OrchestrationDispatchCommandError>;
    readonly retiredTaskOrigins: (
      candidates: ReadonlySet<ThreadId>,
    ) => Effect.Effect<ReadonlySet<ThreadId>, OrchestrationDispatchCommandError>;
    readonly activeSideChats?: () => Effect.Effect<
      ReadonlyMap<ThreadId, { readonly title: string; readonly archived: boolean }>,
      OrchestrationDispatchCommandError
    >;
    readonly resolvePersonalConversation: (threadId: ThreadId) => Effect.Effect<
      {
        readonly binding: Binding;
        readonly projectId: ProjectId;
        readonly archived: boolean;
      },
      OrchestrationDispatchCommandError
    >;
    readonly request: (
      input: PavraAssistantRequest,
    ) => Effect.Effect<PavraAssistantSnapshot, OrchestrationDispatchCommandError>;
    readonly plan: PavraPlanning.PavraPlanning["Service"]["run"];
    readonly subscribeWorkspace: (
      threadId: ThreadId,
    ) => Stream.Stream<PavraWorkspace, OrchestrationDispatchCommandError>;
    readonly updateWorkspace: (
      input: PavraWorkspaceUpdate,
      /** Internal only, supplied by PavraJournalService. Never decoded from a client action. */
      editorSpace?: Space,
    ) => Effect.Effect<void, OrchestrationDispatchCommandError>;
    readonly commitPage: (
      threadId: ThreadId,
      page: Page,
      proposalEditor?: ThreadId,
    ) => Effect.Effect<boolean, OrchestrationDispatchCommandError>;
    readonly removeForgottenWorkspaceItems?: (
      binding: Binding,
      request: WorkspaceForgetRequest,
    ) => Effect.Effect<WorkspaceForgetResult, OrchestrationDispatchCommandError>;
    readonly restoreForgottenWorkspaceItems?: (
      binding: Binding,
      rollback: WorkspaceForgetRollback,
    ) => Effect.Effect<void, OrchestrationDispatchCommandError>;
    readonly displayName?: () => Effect.Effect<string>;
    readonly notifyChatActivity?: (threadId: ThreadId) => Effect.Effect<void>;
    readonly createSideChatForHub?: (input: {
      readonly callerThreadId: ThreadId;
      readonly requestId: string;
      readonly title: string;
      readonly spaceId: string | null;
      readonly initialPrompt?: string | undefined;
    }) => Effect.Effect<
      {
        readonly threadId: ThreadId;
        readonly title: string;
        readonly spaceId: string | null;
        readonly created: boolean;
        readonly dispatched: boolean;
      },
      OrchestratorMcpFailure
    >;
  }
>()("t3/pavra/PavraAssistant") {}

export function initialSelection(
  binding: Pick<Binding, "projectId">,
  settings: ServerSettings,
  providers: readonly ServerProvider[],
  now: number,
): ModelSelection {
  const enabled = providers.filter(
    (entry) =>
      entry.enabled &&
      resolveProjectProviderInstanceEnabled(settings, binding.projectId, entry.instanceId),
  );
  const ready = enabled.filter(
    (entry) =>
      entry.installed && entry.auth.status !== "unauthenticated" && isProviderAvailable(entry),
  );
  const preferred = settings.defaultModelSelection;
  const candidate =
    ready.find((entry) => entry.instanceId === preferred?.instanceId) ??
    ready[0] ??
    enabled.find((entry) => entry.instanceId === preferred?.instanceId) ??
    enabled[0];
  const model =
    candidate?.models.find((entry) => entry.isDefault && !entry.isCustom)?.slug ??
    candidate?.models[0]?.slug ??
    (candidate && DEFAULT_MODEL_BY_PROVIDER[candidate.driver]);
  const selection =
    preferred && (!candidate || preferred.instanceId === candidate.instanceId)
      ? preferred
      : candidate && model
        ? { instanceId: candidate.instanceId, model }
        : { instanceId: ProviderInstanceId.make("codex"), model: DEFAULT_MODEL };
  return (
    resolveNewThreadModelSelection({
      defaultSelection: selection,
      fallbackSelection: settings.fallbackModelSelection,
      providers,
      settings,
      projectId: binding.projectId,
      now,
    }).selection ?? selection
  );
}

const isDispatchFailure = Schema.is(OrchestrationDispatchCommandError);
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const encodeHubCreateParams = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      title: Schema.String,
      spaceId: Schema.NullOr(Schema.String),
      initialPrompt: Schema.NullOr(Schema.String),
    }),
  ),
);
const decodeWorkspaceUpdate = Schema.decodeUnknownEffect(PavraWorkspaceUpdate);
const failed = (message: string) => new OrchestrationDispatchCommandError({ message });
const files = <T>(tryFile: () => Promise<T>) =>
  Effect.tryPromise({
    try: tryFile,
    catch: (cause) =>
      failed(
        isAssistantFileError(cause)
          ? cause.message
          : "Pavra could not access the assistant's local files. Check the assistant home and file permissions.",
      ),
  });

interface WorkspaceBroadcast {
  readonly seq: number;
  readonly bindingId: string;
  readonly stored?: StoredWorkspace | undefined;
  readonly snapshot?: Effect.Effect<PavraWorkspace, OrchestrationDispatchCommandError> | undefined;
}

const isValidSideChatShell = (
  binding: Binding,
  shell: OrchestrationV2ThreadShell | null,
): shell is OrchestrationV2ThreadShell =>
  shell !== null &&
  shell.deletedAt === null &&
  isValidSideChatId(shell.id) &&
  shell.projectId === sideChatProjectId(binding, shell.id) &&
  shell.lineage.parentThreadId === null &&
  shell.forkedFrom === null &&
  shell.worktreePath === null;

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const projects = yield* ProjectService;
  const threads = yield* ThreadManagementService;
  const launch = yield* ThreadLaunchService;
  const providers = yield* ProviderRegistry;
  const serverSettings = yield* ServerSettingsService;
  const receipts = yield* CommandReceipts.OrchestrationCommandReceiptRepository;
  const random = yield* SecureRandom.SecureRandom;
  const network = yield* Effect.promise(() => readNetwork(config.stateDir));
  const workspaceStore = assistantWorkspaceStore(config.stateDir);
  const seenStore = chatSeenStore(config.stateDir);
  const pinStore = chatPinStore(config.stateDir);
  const goalMeta = goalMetaStore(config.stateDir);
  const handoffStore = taskHandoffStore(config.stateDir);
  const goalHint = DueHint.make();
  const workspaceChanges = yield* PubSub.sliding<WorkspaceBroadcast>(64);
  let workspaceSeq = 0;
  let personalProjectId: Binding["projectId"] | null = null;
  let cachedDisplayName: string | null = null;
  // One permit for the server, shared by every socket and device.
  const serial = yield* Semaphore.make(1);

  // Untraced: broadcast helper inside already-traced open and updateWorkspace operations.
  const publishWorkspace = Effect.fnUntraced(function* (
    binding: Binding,
    stored?: StoredWorkspace,
    archivedThreads?: ReadonlySet<ThreadId>,
  ) {
    cachedDisplayName = stored?.displayName?.trim() || null;
    yield* goalHint.invalidate;
    if (stored)
      yield* goalHint.record(
        yield* goalHint.version,
        nextDueGoalWork(stored, archivedThreads),
        DateTime.toEpochMillis(yield* DateTime.now),
      );
    workspaceSeq += 1;
    const snapshot = stored
      ? yield* Effect.cached(
          projectWorkspace(binding, stored).pipe(Effect.mapError(toWorkspaceError)),
        )
      : undefined;
    yield* PubSub.publish(workspaceChanges, {
      seq: workspaceSeq,
      bindingId: binding.id,
      stored,
      snapshot,
    });
  });

  const commitWorkspace = Effect.fn("PavraAssistant.commitWorkspace")(
    (binding: Binding, next: StoredWorkspace, archivedThreads?: ReadonlySet<ThreadId>) =>
      files(() => workspaceStore.write(binding, next)).pipe(
        Effect.andThen(publishWorkspace(binding, next, archivedThreads)),
        Effect.uninterruptible,
      ),
  );

  // Untraced: resolves the effective model for a hub-created side chat using live availability
  // validation (matching Orchestrator.resolvePersonalAssistantEffectiveModel): prefer validated
  // Main Chat `thread.modelSelection`, then validated `settings.pavraAssistantModel`, then
  // `initialSelection(...)`.
  const resolveHubSideChatModelSelection = Effect.fnUntraced(function* (
    binding: Pick<Binding, "projectId">,
    project: Project,
    mainThreadSelection: ModelSelection,
  ) {
    const settings = resolveProjectSettings(
      yield* serverSettings.getSettings,
      project.id,
      project,
    ).settings;
    const providerList = yield* providers.getProviders;
    const { managedPolicy } = serverSettings;
    const assistantConfig = {
      settings,
      providers: providerList,
      ...(managedPolicy ? { managedPolicy } : {}),
      pavraAssistantModelSettings: { projectId: binding.projectId },
      pavraPersonalProviderSwitch: true as const,
    };
    const validatedMainThread = resolveAssistantModel(
      assistantConfig,
      mainThreadSelection,
      binding.projectId,
    );
    if (validatedMainThread !== null) return validatedMainThread.selection;
    const validatedDefault = resolveAssistantModel(
      assistantConfig,
      settings.pavraAssistantModel,
      binding.projectId,
    );
    if (validatedDefault !== null) return validatedDefault.selection;
    if (providerList.length === 0 && settings.pavraAssistantModel !== null) {
      return settings.pavraAssistantModel;
    }
    return initialSelection(
      binding,
      settings,
      providerList,
      DateTime.toEpochMillis(yield* DateTime.now),
    );
  });

  // Untraced: shares the enclosing open or updateWorkspace span.
  const resolveAssistantModelSelection = Effect.fnUntraced(function* (
    role: AgentRole,
    binding: Pick<Binding, "projectId">,
    project: Project,
  ) {
    const settings = resolveProjectSettings(
      yield* serverSettings.getSettings,
      project.id,
      project,
    ).settings;
    return (
      (role === "personal" ? settings.pavraAssistantModel : null) ??
      initialSelection(
        binding,
        settings,
        yield* providers.getProviders,
        DateTime.toEpochMillis(yield* DateTime.now),
      )
    );
  });

  const open = Effect.fn("PavraAssistant.open")(function* (
    role: AgentRole,
    initialTitle: string | undefined,
  ) {
    const home = assistantHome(config.stateDir, role);
    const previousBinding = role === "personal" ? yield* files(home.readBinding) : null;
    let binding = yield* files(home.initialize);
    const oldProject = yield* projects.getById(binding.projectId, { includeDeleted: true });
    if (
      Option.isSome(oldProject) &&
      (oldProject.value.deletedAt !== null ||
        oldProject.value.workspaceRoot !== home.directory(binding))
    ) {
      const next = newBinding(binding.id, role);
      binding = yield* files(() => home.storeBinding(next));
    }
    const workspaceRoot = home.directory(binding);
    const { project } = yield* projects.bootstrap({
      projectId: binding.projectId,
      commandId: CommandId.make("pavra-open-" + binding.projectId),
      title: role === "personal" ? "Pavra" : (network?.name ?? "Pavra"),
      workspaceRoot,
    });
    if (project.id !== binding.projectId || project.workspaceRoot !== workspaceRoot) {
      return yield* failed(
        "The assistant home belongs to a different project. Check its folder before opening Pavra.",
      );
    }
    if (project.archivedAt !== null) {
      yield* projects.update({
        projectId: project.id,
        commandId: CommandId.make(yield* random.uuidV4()),
        archived: false,
        allowReservedPavraUnarchive: true,
      });
    }
    let thread = yield* threads.getThreadShell(binding.threadId);
    // Shell queries omit tombstones. A receipt covers a crash between creating the thread and
    // recording launched=true, even if that thread was subsequently deleted.
    const createCommandId = (id: ThreadId) => CommandId.make("pavra-open-" + id);
    if (
      (!thread &&
        (binding.launched || (yield* threads.hasReceipt(createCommandId(binding.threadId))))) ||
      (thread &&
        (thread.deletedAt !== null ||
          thread.projectId !== project.id ||
          thread.worktreePath !== null))
    ) {
      const next = {
        ...binding,
        launched: false,
        threadId: newBinding(binding.id, role).threadId,
      };
      binding = yield* files(() => home.storeBinding(next));
      thread = null;
    }
    if (!thread) {
      const modelSelection = yield* resolveAssistantModelSelection(role, binding, project);
      yield* launch
        .launch({
          commandId: createCommandId(binding.threadId),
          projectId: project.id,
          threadId: binding.threadId,
          title:
            initialTitle?.trim() || (role === "personal" ? "Personal assistant" : "Supervisor"),
          titleRenamed: true,
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(Effect.provideService(AllowPavraThreadCreate, true));
    } else if (thread.archivedAt !== null) {
      yield* threads.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make(yield* random.uuidV4()),
        threadId: thread.id,
      });
      if (role === "personal") {
        const stored = yield* files(() => workspaceStore.read(binding));
        const now = DateTime.formatIso(yield* DateTime.now);
        const tracking = advanceChatWatchesAfterUnarchive(stored.tracking, binding.threadId, now);
        if (tracking && tracking !== stored.tracking) {
          yield* commitWorkspace(binding, {
            ...stored,
            revision: stored.revision + 1,
            tracking,
          });
        } else {
          yield* goalHint.invalidate;
        }
      }
    }
    const previousProjectId = personalProjectId;
    if (role === "personal") personalProjectId = binding.projectId;
    const saved = binding.launched
      ? binding
      : yield* files(() => home.storeBinding({ ...binding, launched: true }));
    if (
      role === "personal" &&
      (previousBinding === null ||
        previousBinding.id !== saved.id ||
        previousBinding.projectId !== saved.projectId ||
        previousBinding.threadId !== saved.threadId ||
        (previousProjectId !== null && previousProjectId !== saved.projectId))
    ) {
      yield* publishWorkspace(saved);
    }
    return saved;
  });

  const toDispatchError = (error: unknown) =>
    isDispatchFailure(error)
      ? error
      : failed(
          "Pavra could not open this assistant. Check the project and model settings and try again.",
        );

  const toWorkspaceError = (error: unknown) =>
    isDispatchFailure(error)
      ? error
      : failed("Pavra could not access the personal workspace. Reload and try again.");

  // Untraced: shares the enclosing resolve, subscribeWorkspace or updateWorkspace span.
  const resolveRole = Effect.fnUntraced(function* (role: AgentRole) {
    if (role === "personal" && network?.role === "member") {
      return yield* failed("Open the personal assistant on the coordinator.");
    }
    if (role === "supervisor" && network?.role !== "member") {
      return yield* failed("Only a member machine can run a supervisor.");
    }
    const home = assistantHome(config.stateDir, role);
    const binding = yield* files(home.readBinding);
    if (!binding?.launched || role === "supervisor") {
      return yield* failed("This machine has no active binding for that role.");
    }
    const project = yield* projects.getById(binding.projectId);
    const thread = yield* threads.getThreadShell(binding.threadId);
    if (
      Option.isNone(project) ||
      project.value.workspaceRoot !== home.directory(binding) ||
      project.value.deletedAt !== null ||
      !thread ||
      thread.projectId !== binding.projectId ||
      thread.deletedAt !== null ||
      thread.worktreePath !== null
    ) {
      return yield* failed(
        "The bound project or thread is unavailable. Check the machine binding.",
      );
    }
    return { binding, project: project.value, thread };
  });

  const resolve = Effect.fn("PavraAssistant.resolve")(function* (role: AgentRole) {
    return (yield* resolveRole(role)).binding;
  }, Effect.mapError(toDispatchError));

  // Untraced: resolves visible and archived personal conversations once per scheduler run.
  const conversationStates = Effect.fnUntraced(function* (
    binding: Binding,
    project: Project,
    thread: OrchestrationV2ThreadShell,
    stored: StoredWorkspace,
    watchedThreads: ReadonlySet<ThreadId>,
  ) {
    const threadIds = stored.chats.map((chat) => chat.threadId).filter(isValidSideChatId);
    const visible = new Set<ThreadId>();
    const archived = new Set<ThreadId>();
    if (thread.archivedAt !== null || project.archivedAt !== null) {
      archived.add(binding.threadId);
    }
    const chatArchived = new Map(stored.chats.map((chat) => [chat.threadId, chat.archived]));
    if (threadIds.length) {
      const snapshot = yield* threads.getShellSnapshot({ threadIds });
      for (const shell of [...snapshot.threads, ...snapshot.archivedThreads]) {
        if (!isValidSideChatShell(binding, shell)) continue;
        visible.add(shell.id);
        if (chatArchived.get(shell.id) || shell.archivedAt !== null) {
          archived.add(shell.id);
        } else if (watchedThreads.has(shell.id)) {
          const sideProject = yield* projects.getById(shell.projectId);
          if (Option.isNone(sideProject) || sideProject.value.archivedAt !== null) {
            archived.add(shell.id);
          }
        }
      }
    }
    return { visible, archived };
  });

  // Untraced: read-only ledger snapshot without acquiring PavraTaskEngine's lock.
  const readLedgerOutbox = Effect.fnUntraced(function* () {
    if (network?.role !== "coordinator") return [] as readonly Outbox[];
    const ledger = yield* files(() => taskLedger(config.secretsDir, network.id).read());
    return pruneCoordinatorLocalTasks(ledger).outbox;
  });

  // No provider turn, push notification, or machine dispatch. Due reminders and
  // goal checks are durable workspace state scoped to their own conversation.
  const runDueGoals = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = DateTime.formatIso(now);
    if (yield* goalHint.isIdle(nowMs)) return;
    yield* serial.withPermits(1)(
      Effect.gen(function* () {
        const active = yield* resolveRole("personal").pipe(Effect.option);
        if (Option.isNone(active)) {
          yield* goalHint.record(yield* goalHint.version, Infinity, nowMs);
          return;
        }
        const { binding, project, thread } = active.value;
        const stored = yield* files(() => workspaceStore.read(binding));
        const hasReminders = stored.goals.some((row) => row.followUp);
        const watchedThreads = new Set(
          (stored.tracking?.watches ?? [])
            .filter((watch) => !watch.paused)
            .map((watch) => watch.threadId),
        );
        if (!hasReminders && watchedThreads.size === 0) {
          yield* goalHint.record(yield* goalHint.version, Infinity, nowMs);
          return;
        }
        const { visible, archived } = yield* conversationStates(
          binding,
          project,
          thread,
          stored,
          watchedThreads,
        );
        const activeGoals = retainGoalReminders(stored.goals, binding.threadId, visible);
        const activeTracking = stored.tracking
          ? retainTracking(stored.tracking, binding.threadId, visible)
          : undefined;
        const goals = markGoalsDue(activeGoals, nowIso);
        const goalsChanged = goals !== stored.goals;
        const trackingPruned = activeTracking !== stored.tracking;

        const baseAfterReminders: StoredWorkspace = goalsChanged
          ? {
              ...recordDueGoals(stored, goals, nowIso),
              ...(activeTracking ? { tracking: activeTracking } : {}),
            }
          : trackingPruned && activeTracking
            ? { ...stored, revision: stored.revision + 1, tracking: activeTracking }
            : stored;

        if (!hasDueWatch(activeTracking, nowIso, archived)) {
          if (goalsChanged || trackingPruned) {
            yield* commitWorkspace(binding, baseAfterReminders, archived);
          } else {
            yield* goalHint.record(
              yield* goalHint.version,
              nextDueGoalWork(baseAfterReminders, archived),
              nowMs,
            );
          }
          return;
        }

        const outboxResult = yield* readLedgerOutbox().pipe(Effect.result);
        if (Result.isFailure(outboxResult)) {
          if (goalsChanged || trackingPruned) {
            yield* commitWorkspace(binding, baseAfterReminders, archived);
          }
          return yield* outboxResult.failure;
        }

        const checked = runDueWatches(baseAfterReminders, nowIso, archived, outboxResult.success);
        const next =
          checked !== baseAfterReminders
            ? {
                ...checked,
                revision: goalsChanged || trackingPruned ? checked.revision : stored.revision + 1,
              }
            : baseAfterReminders;
        if (next !== stored) {
          yield* commitWorkspace(binding, next, archived);
        } else {
          yield* goalHint.record(yield* goalHint.version, nextDueGoalWork(next, archived), nowMs);
        }
      }),
    );
  }).pipe(Effect.mapError(toWorkspaceError));

  const retireDeletedSideChat = Effect.fnUntraced(function* (
    binding: Binding,
    targetThreadId: ThreadId,
  ): Effect.fn.Return<boolean> {
    emitSideChatRetired(config.stateDir, binding.id, targetThreadId);
    let allSucceeded = true;
    const threadRetired = yield* threads
      .dispatch({
        type: "thread.delete",
        commandId: CommandId.make("pavra-delete-chat-" + targetThreadId),
        threadId: targetThreadId,
      })
      .pipe(
        Effect.as(true),
        Effect.catch(() =>
          threads
            .dispatch({
              type: "thread.archive",
              commandId: CommandId.make("pavra-archive-deleted-chat-" + targetThreadId),
              threadId: targetThreadId,
            })
            .pipe(
              Effect.as(true),
              Effect.catch(() =>
                threads.getThreadShell(targetThreadId).pipe(
                  Effect.map(
                    (shell) =>
                      shell === null || shell.deletedAt !== null || shell.archivedAt !== null,
                  ),
                  Effect.orElseSucceed(() => false),
                ),
              ),
            ),
        ),
      );
    if (!threadRetired) allSucceeded = false;

    // Advance side deletion epoch & remove exclusions BEFORE scrubbing embedding cache so any
    // concurrent semantic reindex immediately sees the bumped deletion epoch inside writeIfFenced!
    const exclCleanup = yield* files(() =>
      memoryVersionStore(config.stateDir).removeSideExclusions(binding.id, targetThreadId),
    ).pipe(Effect.result);
    if (Result.isFailure(exclCleanup)) allSucceeded = false;

    const cleanupSteps = yield* Effect.all([
      files(() => conversationFile(config.stateDir, binding, targetThreadId).remove()).pipe(
        Effect.result,
      ),
      files(() => feedBriefFile(config.stateDir, binding, targetThreadId).remove()).pipe(
        Effect.result,
      ),
      files(() => feedTasteFile(config.stateDir, binding, targetThreadId).remove()).pipe(
        Effect.result,
      ),
      files(() => proactiveEditionsStore(config.stateDir, binding, targetThreadId).remove()).pipe(
        Effect.result,
      ),
      files(() => seenStore.remove(binding.id, targetThreadId)).pipe(Effect.result),
      files(() => removeSideChatMemoryDir(config.stateDir, binding, targetThreadId)).pipe(
        Effect.result,
      ),
      files(() =>
        memoryEmbeddingIndexStore(config.stateDir).scrubContentHashes(binding.id, new Set(), {
          originThreadId: targetThreadId,
        }),
      ).pipe(Effect.asVoid, Effect.result),
      files(() =>
        taskHubStore(config.stateDir).pruneRetiredOrigins(binding.id, new Set([targetThreadId])),
      ).pipe(Effect.asVoid, Effect.result),
      files(() =>
        memoryVersionStore(config.stateDir).removeSideCapture(binding.id, targetThreadId),
      ).pipe(Effect.asVoid, Effect.result),
      files(() =>
        chatHubStore(config.stateDir).pruneRetiredOrigins(binding.id, new Set([targetThreadId])),
      ).pipe(Effect.asVoid, Effect.result),
      files(() =>
        spaceProposalsStore(config.stateDir).pruneRetiredOrigins(
          binding.id,
          new Set([targetThreadId]),
        ),
      ).pipe(Effect.asVoid, Effect.result),
      files(() =>
        routineReportModeStore(config.stateDir).pruneRetiredThreads(
          binding,
          new Set([targetThreadId]),
        ),
      ).pipe(Effect.asVoid, Effect.result),
      files(() => heartbeatStore(config.stateDir).pruneSideOrigin(binding.id, targetThreadId)).pipe(
        Effect.asVoid,
        Effect.result,
      ),
      files(() =>
        proactiveOutreachStore(config.stateDir).pruneSideOrigin(binding.id, targetThreadId),
      ).pipe(Effect.asVoid, Effect.result),
      files(() =>
        proactiveEditionsStore(config.stateDir, binding, binding.threadId).pruneSideOrigin(
          targetThreadId,
        ),
      ).pipe(Effect.asVoid, Effect.result),
    ]);
    for (const step of cleanupSteps) {
      if (Result.isFailure(step)) allSucceeded = false;
    }
    return allSucceeded;
  });

  // Crash recovery: if deletion persisted a tombstone before retiring the thread, pruning
  // workspace.chats, or completing ALL sidecar/daily-memory/exclusion/vector cleanups, finish
  // retiring those chats immediately and retain recovery state until every step succeeds!
  // Match exact threadId casing so legacy uppercase & lowercase UUID siblings never prune each other.
  const recoverInterruptedDeletions = Effect.fnUntraced(function* (
    binding: Binding,
    stored: StoredWorkspace,
  ) {
    const pinState = yield* files(() => pinStore.read(binding.id));
    const dangling = stored.chats.filter((entry) => isDeletedSideChat(pinState, entry.threadId));
    const pendingCleanup = new Map<string, ThreadId>();
    for (const tid of pinState.pendingCleanupThreadIds ?? []) {
      pendingCleanup.set(tid, tid);
    }
    for (const entry of dangling) {
      pendingCleanup.set(entry.threadId, entry.threadId);
    }
    if (dangling.length === 0 && pendingCleanup.size === 0) return stored;

    for (const targetTid of pendingCleanup.values()) {
      const cleanedOk = yield* retireDeletedSideChat(binding, targetTid);
      if (cleanedOk) {
        yield* files(() => pinStore.markCleanupComplete(binding.id, targetTid)).pipe(Effect.ignore);
      }
    }
    if (dangling.length === 0) return stored;
    const danglingSet = new Set(dangling.map((entry) => entry.threadId));
    const cleaned: StoredWorkspace = {
      ...stored,
      revision: stored.revision + 1,
      chats: stored.chats.filter((entry) => !danglingSet.has(entry.threadId)),
      reactions: stored.reactions.filter((row) => !danglingSet.has(row.source.threadId)),
      ...(stored.results !== undefined
        ? {
            results: stored.results.filter((row) => !danglingSet.has(row.threadId)),
          }
        : {}),
    };
    yield* commitWorkspace(binding, cleaned);
    return cleaned;
  });

  // An unavailable binding or a failed read is transient. Only an authoritative
  // replacement, an absent registration or a deleted thread retires a route.
  const retiredTaskOrigins = Effect.fn("PavraAssistant.retiredTaskOrigins")(function* (
    candidates: ReadonlySet<ThreadId>,
  ) {
    const binding = yield* resolve("personal");
    const retired = new Set(candidates);
    retired.delete(binding.threadId);
    if (!retired.size) return retired;
    const [stored, pinState] = yield* Effect.all([
      files(() => workspaceStore.read(binding)),
      files(() => pinStore.read(binding.id)),
    ]);
    for (const chat of stored.chats) {
      if (!retired.has(chat.threadId)) continue;
      if (isDeletedSideChat(pinState, chat.threadId)) continue;
      const shell = yield* threads.getThreadShell(chat.threadId);
      if (shell && shell.deletedAt === null) retired.delete(chat.threadId);
    }
    return retired;
  }, Effect.mapError(toDispatchError));

  // Read-only lock-free lookup of registered non-deleted side chats with titles and archived flags,
  // used by Main Chat hub visibility & proactive briefings without acquiring `serial`.
  const activeSideChats = Effect.fn("PavraAssistant.activeSideChats")(function* () {
    const binding = yield* resolve("personal");
    const [stored, pinState] = yield* Effect.all([
      files(() => workspaceStore.read(binding)),
      files(() => pinStore.read(binding.id)),
    ]);
    const result = new Map<ThreadId, { readonly title: string; readonly archived: boolean }>();
    const candidateIds = stored.chats
      .map((chat) => chat.threadId)
      .filter((tid) => isValidSideChatId(tid) && !isDeletedSideChat(pinState, tid));
    if (candidateIds.length === 0) return result;
    const shells = yield* threads.getShellSnapshot({ threadIds: candidateIds });
    const shellById = new Map<ThreadId, OrchestrationV2ThreadShell>();
    for (const shell of [...shells.threads, ...shells.archivedThreads]) {
      if (isValidSideChatShell(binding, shell)) {
        shellById.set(shell.id, shell);
      }
    }
    for (const chat of stored.chats) {
      if (isDeletedSideChat(pinState, chat.threadId)) continue;
      const shell = shellById.get(chat.threadId);
      if (!shell) continue;
      const sideProject = yield* projects.getById(shell.projectId);
      if (Option.isNone(sideProject) || sideProject.value.deletedAt !== null) continue;
      const allowedRoots = yield* files(() =>
        sideChatAllowedRoots(config.stateDir, binding, chat.threadId),
      );
      if (!allowedRoots.includes(sideProject.value.workspaceRoot)) continue;
      result.set(chat.threadId, {
        title: chat.title,
        archived:
          chat.archived || shell.archivedAt !== null || sideProject.value.archivedAt !== null,
      });
    }
    return result;
  }, Effect.mapError(toDispatchError));

  // Runs without taking `serial` (same as `resolve`) so callers holding another lock or
  // invoking from within Pavra services cannot deadlock; files are atomically replaced.
  const resolvePersonalConversation = Effect.fn("PavraAssistant.resolvePersonalConversation")(
    function* (threadId: ThreadId) {
      const { binding, project, thread } = yield* resolveRole("personal");
      if (threadId === binding.threadId) {
        return {
          binding,
          projectId: binding.projectId,
          archived: thread.archivedAt !== null || project.archivedAt !== null,
        };
      }
      if (!isValidSideChatId(threadId)) {
        return yield* failed(
          "Only the active personal assistant and its side chats can access this conversation.",
        );
      }
      const pinState = yield* files(() => pinStore.read(binding.id));
      if (isDeletedSideChat(pinState, threadId)) {
        return yield* failed("That side chat has been deleted.");
      }
      const stored = yield* files(() => workspaceStore.read(binding));
      const entry = stored.chats.find((chat) => chat.threadId === threadId);
      if (!entry) {
        return yield* failed(
          "Only the active personal assistant and its side chats can access this conversation.",
        );
      }
      const shell = yield* threads.getThreadShell(threadId);
      if (!isValidSideChatShell(binding, shell)) {
        return yield* failed("That side chat is no longer available.");
      }
      const allowedRoots = yield* files(() =>
        sideChatAllowedRoots(config.stateDir, binding, threadId),
      );
      const sideProject = yield* projects.getById(shell.projectId);
      if (
        Option.isNone(sideProject) ||
        sideProject.value.deletedAt !== null ||
        !allowedRoots.includes(sideProject.value.workspaceRoot)
      ) {
        return yield* failed("That side chat is no longer available.");
      }
      return {
        binding,
        projectId: shell.projectId,
        archived:
          entry.archived || shell.archivedAt !== null || sideProject.value.archivedAt !== null,
      };
    },
    Effect.mapError(toDispatchError),
  );

  // Untraced: helper shared by workspace authorization, source checks and projection.
  const isValidRegisteredSideChat = Effect.fnUntraced(function* (
    binding: Binding,
    stored: StoredWorkspace,
    threadId: ThreadId,
  ) {
    if (!isValidSideChatId(threadId)) return false;
    if (!stored.chats.some((entry) => entry.threadId === threadId)) return false;
    const pinState = yield* files(() => pinStore.read(binding.id));
    if (isDeletedSideChat(pinState, threadId)) return false;
    const shell = yield* threads.getThreadShell(threadId);
    return isValidSideChatShell(binding, shell);
  });

  // Untraced: shares the enclosing subscribeWorkspace or updateWorkspace span.
  const authorizeWorkspaceCaller = Effect.fnUntraced(function* (
    binding: Binding,
    stored: StoredWorkspace,
    threadId: ThreadId,
  ) {
    if (threadId === binding.threadId) return;
    if (yield* isValidRegisteredSideChat(binding, stored, threadId)) return;
    return yield* failed(
      "Only the active personal assistant and its side chats can access this workspace.",
    );
  });

  // The task engine calls back into this service. Read its atomic ledger without
  // acquiring another lock while holding the workspace permit.
  const ownedTaskFor = Effect.fn("PavraAssistant.ownedTaskFor")(function* (
    threadId: ThreadId,
    taskId: string,
  ) {
    const row = (yield* readLedgerOutbox()).find(
      (task) => task.id === taskId && task.assistant === threadId,
    );
    if (row) return row;
    return yield* failed("That task does not belong to this conversation.");
  });

  const taskTitleFor = (threadId: ThreadId, taskId: string) =>
    ownedTaskFor(threadId, taskId).pipe(Effect.map((row) => summarizeTaskTitle(row.text)));

  // Untraced: shares the enclosing updateWorkspace span.
  const validateWorkspaceSource = Effect.fnUntraced(function* (
    binding: Binding,
    stored: StoredWorkspace,
    source: PavraSource,
    callerThreadId: ThreadId,
  ) {
    if (source.kind === "task") {
      yield* taskTitleFor(callerThreadId, source.taskId);
      return;
    }
    if (source.threadId === binding.threadId) return;
    if (yield* isValidRegisteredSideChat(binding, stored, source.threadId)) return;
    return yield* failed(
      "Message references must belong to the active personal assistant or one of its side chats.",
    );
  });

  // Untraced: per-snapshot projection inside subscribeWorkspace.
  const visibleSideChatShells = Effect.fnUntraced(function* (
    binding: Binding,
    stored: StoredWorkspace,
  ) {
    const threadIds = stored.chats.map((chat) => chat.threadId).filter(isValidSideChatId);
    const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (threadIds.length) {
      const snapshot = yield* threads.getShellSnapshot({ threadIds });
      for (const shell of [...snapshot.threads, ...snapshot.archivedThreads]) {
        if (isValidSideChatShell(binding, shell)) shells.set(shell.id, shell);
      }
    }
    return shells;
  });

  const visibleSideChats = Effect.fnUntraced(function* (binding: Binding, stored: StoredWorkspace) {
    const shells = yield* visibleSideChatShells(binding, stored);
    return new Set(shells.keys());
  });

  // Use the same ownership view for manual edits, agent proposals and scheduling.
  // A reminder from a replaced chat cannot claim a shared goal indefinitely.
  const activeGoalState = Effect.fnUntraced(function* (
    binding: Binding,
    stored: StoredWorkspace,
    pruneChats: boolean,
  ) {
    const visible = yield* visibleSideChats(binding, stored);
    return {
      ...stored,
      goals: retainGoalReminders(stored.goals, binding.threadId, visible),
      ...(stored.planning && {
        planning: retainActivity(stored.planning, binding.threadId, visible),
      }),
      ...(stored.tracking && {
        tracking: retainTracking(stored.tracking, binding.threadId, visible),
      }),
      ...(stored.results && {
        results: stored.results.filter(
          (row) => row.threadId === binding.threadId || visible.has(row.threadId),
        ),
      }),
      ...(pruneChats && { chats: stored.chats.filter((row) => visible.has(row.threadId)) }),
    };
  });

  const countUnreadAssistantMessages = Effect.fnUntraced(function* (
    threadId: ThreadId,
    baselineIso: string | undefined,
    fallbackHasAssistantReply = false,
  ) {
    if (typeof threads.getTimelinePage !== "function") return 1;
    const baselineMs = baselineIso ? Date.parse(baselineIso) : Number.NaN;
    let count = 0;
    let totalObservedRows = 0;
    let beforePosition = Number.POSITIVE_INFINITY;
    for (let pageIdx = 0; pageIdx < 8 && count < 99; pageIdx += 1) {
      const page = yield* Effect.suspend(() =>
        threads.getTimelinePage(threadId, {
          view: "messages",
          limit: 80,
          beforePosition,
        }),
      ).pipe(Effect.catchCause(() => Effect.succeed(null)));
      if (!page || page.items.length === 0) break;
      totalObservedRows += page.items.length;
      let oldestSeenMs = Number.POSITIVE_INFINITY;
      for (const row of page.items) {
        const item = row.item;
        const msgMs = DateTime.toEpochMillis(item.updatedAt);
        if (Number.isFinite(msgMs) && msgMs < oldestSeenMs) oldestSeenMs = msgMs;
        if (
          row.visibility !== "local" ||
          row.sourceThreadId !== threadId ||
          item.threadId !== threadId ||
          item.type !== "assistant_message" ||
          item.streaming ||
          item.status !== "completed" ||
          item.phase === "commentary" ||
          item.phase === "partial_answer" ||
          !item.text.trim()
        ) {
          continue;
        }
        if (!Number.isFinite(baselineMs) || msgMs > baselineMs) {
          count += 1;
          if (count >= 99) break;
        }
      }
      if (count >= 99 || !page.hasEarlier) break;
      if (Number.isFinite(baselineMs) && oldestSeenMs <= baselineMs) break;
      const oldestPos = page.items[0]!.position;
      if (
        typeof oldestPos !== "number" ||
        !Number.isFinite(oldestPos) ||
        oldestPos >= beforePosition
      ) {
        break;
      }
      beforePosition = oldestPos;
    }
    if (totalObservedRows === 0 && fallbackHasAssistantReply) return 1;
    return Math.min(99, count);
  });

  const projectWorkspace = Effect.fnUntraced(function* (binding: Binding, stored: StoredWorkspace) {
    const shells = yield* visibleSideChatShells(binding, stored);
    const visible = new Set(shells.keys());
    const [seenState, handoffState, pinState, goalMetaState, mainShell] = yield* Effect.all([
      Effect.tryPromise({
        try: () => seenStore.read(binding.id),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null)),
      Effect.tryPromise({
        try: () => handoffStore.read(binding.id),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null)),
      files(() => pinStore.read(binding.id)),
      Effect.tryPromise({
        try: () => goalMeta.read(binding.id, stored.revision),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null)),
      threads.getThreadShell(binding.threadId).pipe(Effect.orElseSucceed(() => null)),
    ]);
    const seenMap = seenState ? buildChatSeenMap(seenState) : new Map<ThreadId, string>();
    const deletedSet = new Set(pinState?.deletedThreadIds ?? []);
    const pinIndex = new Map((pinState?.pinnedThreadIds ?? []).map((id, idx) => [id, idx]));
    const metaByGoalId = new Map((goalMetaState?.entries ?? []).map((e) => [e.goalId, e]));
    const editors = new Map(
      stored.spaces.map((space) => [space.id, sideChatThreadId(editorId(binding, space))]),
    );

    // Compute real main-chat unread count only when seenAt is recorded and a newer assistant reply exists.
    let mainUnreadCount: number | undefined;
    const mainSeenAt = seenMap.get(binding.threadId);
    if (mainSeenAt && mainShell) {
      const mainRunMs = mainShell.latestRunCompletedAt
        ? DateTime.toEpochMillis(mainShell.latestRunCompletedAt)
        : 0;
      const mainMsgMs = mainShell.latestVisibleMessage?.updatedAt
        ? DateTime.toEpochMillis(mainShell.latestVisibleMessage.updatedAt)
        : 0;
      const mainLatestMs = Math.max(mainRunMs, mainMsgMs);
      const mainLatestIso =
        mainLatestMs > 0 ? DateTime.formatIso(DateTime.makeUnsafe(mainLatestMs)) : null;
      const mainUnreadState = computeSideChatUnread({
        archived: false,
        chatUpdatedAt: mainSeenAt,
        seenAt: mainSeenAt,
        latestActivityAt: mainLatestIso,
        latestMessageRole:
          mainShell.latestVisibleMessage?.role === "user"
            ? "user"
            : mainShell.latestVisibleMessage?.role === "assistant"
              ? "assistant"
              : null,
      });
      if (mainUnreadState.unread) {
        const countedMain = yield* countUnreadAssistantMessages(
          binding.threadId,
          mainSeenAt,
          mainShell.latestVisibleMessage?.role === "assistant" &&
            mainMsgMs > Date.parse(mainSeenAt),
        );
        if (countedMain > 0) mainUnreadCount = countedMain;
      }
    }

    const projectedChats: Array<PavraWorkspace["chats"][number]> = [];
    for (const chat of stored.chats) {
      if (!visible.has(chat.threadId) || deletedSet.has(chat.threadId)) continue;
      const { threadId, spaceId, title, archived, updatedAt } = chat;
      const shell = shells.get(threadId);
      const runCompletedAt = shell?.latestRunCompletedAt
        ? DateTime.toEpochMillis(shell.latestRunCompletedAt)
        : 0;
      const visibleMsgAt = shell?.latestVisibleMessage?.updatedAt
        ? DateTime.toEpochMillis(shell.latestVisibleMessage.updatedAt)
        : 0;
      const latestMs = Math.max(runCompletedAt, visibleMsgAt);
      const latestActivityAt =
        latestMs > 0 ? DateTime.formatIso(DateTime.makeUnsafe(latestMs)) : null;
      const seenAt = seenMap.get(threadId);
      const unreadState = computeSideChatUnread({
        archived,
        chatUpdatedAt: updatedAt,
        seenAt,
        latestActivityAt,
        latestMessageRole:
          shell?.latestVisibleMessage?.role === "user"
            ? "user"
            : shell?.latestVisibleMessage?.role === "assistant"
              ? "assistant"
              : null,
      });
      const baselineMsForSide = Date.parse(seenAt ?? updatedAt);
      const counted = unreadState.unread
        ? yield* countUnreadAssistantMessages(
            threadId,
            seenAt ?? updatedAt,
            shell?.latestVisibleMessage?.role === "assistant" &&
              Number.isFinite(baselineMsForSide) &&
              visibleMsgAt > baselineMsForSide,
          )
        : 0;
      const hasUnread = unreadState.unread && counted > 0;
      const pOrder = pinIndex.get(threadId);
      projectedChats.push({
        threadId,
        spaceId,
        title,
        archived,
        updatedAt,
        ...(spaceId && editors.get(spaceId) === threadId ? { pageEditor: true as const } : {}),
        ...(pOrder !== undefined ? { pinned: true as const, pinOrder: pOrder } : {}),
        ...(hasUnread ? { unread: true as const, unreadCount: counted } : {}),
        ...(unreadState.lastActivityAt ? { lastActivityAt: unreadState.lastActivityAt } : {}),
      });
    }

    const retainedGoals = retainGoalReminders(stored.goals, binding.threadId, visible).map(
      (goal) => {
        const meta = metaByGoalId.get(goal.id);
        const origin = meta?.origin ?? (goal.suggested ? "assistant_tracking" : "user_goal");
        // `goal.completed` in the authoritative workspace store always governs completed status.
        const status = goal.completed
          ? ("completed" as const)
          : meta?.status === "completed"
            ? ("active" as const)
            : (meta?.status ?? ("active" as const));
        const completedAt = goal.completed ? (meta?.completedAt ?? goal.updatedAt) : undefined;
        const lastEventAt = meta?.lastEventAt ?? goal.updatedAt;
        return {
          ...goal,
          origin,
          status,
          ...(meta?.category ? { category: meta.category } : {}),
          ...(completedAt ? { completedAt } : {}),
          lastEventAt,
        };
      },
    );

    const workspace: PavraWorkspace = {
      version: stored.version,
      revision: stored.revision,
      mainThreadId: binding.threadId,
      ...(mainUnreadCount !== undefined ? { mainUnreadCount } : {}),
      goalTracking: true,
      goalReorder: true,
      ...(handoffState ? { workerHandoffMode: handoffState.defaultHandoffMode } : {}),
      displayName: stored.displayName,
      preferences: stored.preferences,
      reactions: stored.reactions,
      spaces: stored.spaces.map(({ id, title, projectId, updatedAt }) => ({
        id,
        title,
        projectId,
        updatedAt,
      })),
      chats: projectedChats,
      goals: retainedGoals,
      saved: stored.saved,
    };
    return workspace;
  });

  const forCaller = (
    workspace: PavraWorkspace,
    stored: StoredWorkspace,
    threadId: ThreadId,
  ): PavraWorkspace => {
    const baseGoals = workspace.goals.map(
      ({ origin: _o, status: _s, category: _c, completedAt: _ca, lastEventAt: _le, ...base }) =>
        base,
    );
    const { activity, suggestions } = projectActivity({ ...stored, goals: baseGoals }, threadId);
    return {
      ...workspace,
      tracking: { ...projectTracking(stored, threadId), suggestions },
      results: projectResults(stored.results, threadId),
      activity,
      goals: projectGoals(workspace.goals, threadId),
      reactions: workspace.reactions.filter((entry) => entry.source.threadId === threadId),
    };
  };

  const subscribeWorkspace = (
    threadId: ThreadId,
  ): Stream.Stream<PavraWorkspace, OrchestrationDispatchCommandError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(workspaceChanges);
        const activityQueue = yield* Queue.sliding<void>(1);
        const domainEvents = threads.streamDomainEvents;
        if (domainEvents) {
          yield* domainEvents.pipe(
            Stream.filter(
              (event) =>
                (isPavraSideChat(event.threadId) ||
                  event.threadId.startsWith(PAVRA_ASSISTANT_THREAD_PREFIX)) &&
                ((event.type === "message.updated" && !event.payload.streaming) ||
                  (event.type === "run.updated" && event.payload.status === "completed")),
            ),
            Stream.runForEach(() => Queue.offer(activityQueue, undefined).pipe(Effect.asVoid)),
            Effect.ignore,
            Effect.forkScoped,
          );
        }
        const initial = yield* serial.withPermits(1)(
          Effect.gen(function* () {
            const { binding } = yield* resolveRole("personal");
            const rawStored = yield* files(() => workspaceStore.read(binding));
            const stored = yield* recoverInterruptedDeletions(binding, rawStored);
            yield* authorizeWorkspaceCaller(binding, stored, threadId);
            return {
              seq: workspaceSeq,
              snapshot: forCaller(yield* projectWorkspace(binding, stored), stored, threadId),
            };
          }),
        );
        let lastSeq = initial.seq;
        let lastSnapshot = initial.snapshot;
        const workspaceTriggers = Stream.fromSubscription(subscription).pipe(
          Stream.filter((event) => event.seq > lastSeq),
          Stream.map((event) => ({ kind: "workspace" as const, event })),
        );
        const sideChatActivityTriggers = Stream.fromQueue(activityQueue).pipe(
          Stream.map(() => ({ kind: "activity" as const })),
        );
        const live = Stream.merge(workspaceTriggers, sideChatActivityTriggers).pipe(
          Stream.mapEffect(
            Effect.fnUntraced(function* (trigger) {
              // Per-broadcast projection; avoid creating a span for every subscriber notification.
              const next = yield* serial.withPermits(1)(
                Effect.gen(function* () {
                  const { binding } = yield* resolveRole("personal");
                  if (trigger.kind === "workspace") {
                    const event = trigger.event;
                    const stored =
                      event.stored !== undefined && event.bindingId === binding.id
                        ? event.stored
                        : yield* files(() => workspaceStore.read(binding));
                    yield* authorizeWorkspaceCaller(binding, stored, threadId);
                    const view =
                      event.snapshot && event.bindingId === binding.id
                        ? yield* event.snapshot
                        : yield* projectWorkspace(binding, stored);
                    return forCaller({ ...view, mainThreadId: binding.threadId }, stored, threadId);
                  }
                  const stored = yield* files(() => workspaceStore.read(binding));
                  yield* authorizeWorkspaceCaller(binding, stored, threadId);
                  const view = yield* projectWorkspace(binding, stored);
                  return forCaller({ ...view, mainThreadId: binding.threadId }, stored, threadId);
                }),
              );
              if (trigger.kind === "workspace") {
                lastSeq = trigger.event.seq;
              }
              if (sameWorkspace(lastSnapshot, next)) return null;
              lastSnapshot = next;
              return next;
            }),
          ),
          Stream.filter((value): value is PavraWorkspace => value !== null),
        );
        return Stream.concat(Stream.make(lastSnapshot), live);
      }),
    ).pipe(Stream.mapError(toWorkspaceError));

  const plan = Effect.fn("PavraPlanning.run")(
    function* (threadId: ThreadId, input: PavraPlanning.PavraPlanInput) {
      const { binding, archived } = yield* resolvePersonalConversation(threadId);
      if (archived) return yield* failed("Restore this conversation to manage goals.");
      const stored = yield* files(() => workspaceStore.read(binding));
      const now = DateTime.formatIso(yield* DateTime.now);
      if (input.action === "listGoals" || input.action === "listReminders") {
        return { message: listPlans(stored, threadId, input, now) };
      }
      const taskTitle = input.taskId ? yield* taskTitleFor(threadId, input.taskId) : undefined;
      const current = yield* activeGoalState(binding, stored, false);
      const outcome = proposePlan(current, threadId, input, yield* random.uuidV4(), now, taskTitle);
      if (!outcome.ok)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: outcome.message,
        });
      if (outcome.next !== current) yield* commitWorkspace(binding, outcome.next);
      return { message: outcome.message };
    },
    serial.withPermits(1),
    Effect.mapError((error) =>
      error._tag === "OrchestratorMcpFailure"
        ? error
        : new OrchestratorMcpFailure({ code: "capability_denied", message: error.message }),
    ),
  );

  const updateWorkspace = Effect.fn("PavraAssistant.updateWorkspace")(
    function* (rawInput: PavraWorkspaceUpdate, editorSpace?: Space) {
      const input = yield* decodeWorkspaceUpdate(rawInput).pipe(
        Effect.mapError(() => failed("Invalid workspace update.")),
      );
      const { binding, project, thread } = yield* resolveRole("personal");
      const rawStored = yield* files(() => workspaceStore.read(binding));
      const stored = yield* recoverInterruptedDeletions(binding, rawStored);
      yield* authorizeWorkspaceCaller(binding, stored, input.threadId);
      let current = stored;
      let replacementId: string | undefined;
      if (editorSpace) {
        const change = input.change;
        const space = stored.spaces.find((row) => row.id === editorSpace.id);
        if (
          !space ||
          space.generation !== editorSpace.generation ||
          space.editorGeneration !== editorSpace.editorGeneration ||
          change.action !== "newChat" ||
          change.spaceId !== space.id ||
          change.id !== editorId(binding, space)
        )
          return yield* failed("The editor changed. Reopen this space.");
        const prior = editorChat(binding, stored, space);
        const target = sideChatThreadId(change.id);
        // A launch receipt without a workspace entry may be an interrupted creation.
        // Reuse a healthy one, but never reclaim a tombstone or retarget the page.
        const stale = prior
          ? Option.isNone(yield* resolvePersonalConversation(target).pipe(Effect.option))
          : (yield* threads.hasReceipt(CommandId.make("pavra-side-chat-" + change.id))) &&
            !isValidSideChatShell(binding, yield* threads.getThreadShell(target));
        if (stale) {
          const replacement = { ...space, editorGeneration: (space.editorGeneration ?? 0) + 1 };
          current = {
            ...stored,
            spaces: stored.spaces.map((row) => (row.id === space.id ? replacement : row)),
            chats: stored.chats.filter((row) => row.threadId !== target),
          };
          replacementId = editorId(binding, replacement);
        }
      }
      const change =
        input.change.action === "newChat"
          ? { ...input.change, id: (replacementId ?? input.change.id).toLowerCase() }
          : input.change;

      // Exact retries of an already registered active side chat are idempotent without relaunching.
      if (change.action === "newChat") {
        const targetThreadId = sideChatThreadId(change.id);
        const pinState = yield* files(() => pinStore.read(binding.id));
        if (isDeletedSideChat(pinState, targetThreadId)) {
          return yield* failed(
            "That side chat was deleted and cannot be reused. Start a new chat instead.",
          );
        }
        const existingChat = current.chats.find(
          (entry) => entry.threadId.toLowerCase() === targetThreadId.toLowerCase(),
        );
        if (existingChat && input.revision <= current.revision) {
          const existingShell = yield* threads.getThreadShell(existingChat.threadId);
          if (
            existingChat.threadId === targetThreadId &&
            isValidSideChatShell(binding, existingShell) &&
            existingChat.title === change.title &&
            existingChat.spaceId === change.spaceId &&
            !existingChat.archived
          ) {
            return;
          }
          if (input.revision === current.revision) {
            return yield* failed("A side chat with that ID already exists.");
          }
        }
      }

      if (change.action === "markChatSeen") {
        if (
          change.targetThreadId !== binding.threadId &&
          !(yield* isValidRegisteredSideChat(binding, current, change.targetThreadId))
        ) {
          return yield* failed("Only active assistant chats can be marked as seen.");
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const targetShell = yield* threads
          .getThreadShell(change.targetThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        const latestActivityMs = Math.max(
          targetShell?.latestRunCompletedAt
            ? DateTime.toEpochMillis(targetShell.latestRunCompletedAt)
            : 0,
          targetShell?.latestVisibleMessage?.updatedAt
            ? DateTime.toEpochMillis(targetShell.latestVisibleMessage.updatedAt)
            : 0,
        );
        const ceilingMs = Math.max(nowMs, latestActivityMs);
        const requestedMs = change.seenAt ? Date.parse(change.seenAt) : ceilingMs;
        const clampedMs = Number.isFinite(requestedMs)
          ? Math.min(requestedMs, ceilingMs)
          : ceilingMs;
        const seenAt = DateTime.formatIso(DateTime.makeUnsafe(clampedMs));
        const changed = yield* files(() =>
          seenStore.markSeen(binding.id, change.targetThreadId, seenAt),
        );
        if (changed) yield* publishWorkspace(binding, current);
        return;
      }

      if (input.revision !== current.revision) {
        return yield* failed(
          "The personal workspace changed on another device. Reload and try again.",
        );
      }

      if (change.action === "setWorkerHandoffMode") {
        yield* files(() => handoffStore.setDefaultMode(binding.id, change.mode));
        yield* publishWorkspace(binding, current);
        return;
      }

      if (change.action === "pinChat") {
        if (!(yield* isValidRegisteredSideChat(binding, current, change.targetThreadId))) {
          return yield* failed("Only active side chats can be pinned.");
        }
        const changed = yield* files(() =>
          pinStore.pinChat(
            binding.id,
            change.targetThreadId,
            change.pinned,
            change.beforeThreadId,
            change.afterThreadId,
          ),
        );
        if (changed) yield* publishWorkspace(binding, current);
        return;
      }

      if (change.action === "deleteChat") {
        if (change.targetThreadId === binding.threadId) {
          return yield* failed("The main assistant conversation cannot be deleted.");
        }
        const registered = current.chats.find((entry) => entry.threadId === change.targetThreadId);
        if (!registered) {
          return yield* failed("Unknown workspace side chat.");
        }
        const assignedSpace = current.spaces.find((space) => space.id === registered.spaceId);
        if (
          assignedSpace &&
          registered.threadId.toLowerCase() ===
            sideChatThreadId(editorId(binding, assignedSpace)).toLowerCase()
        ) {
          return yield* failed("A space's dedicated editor chat cannot be deleted separately.");
        }
        yield* files(() => pinStore.markDeleted(binding.id, change.targetThreadId));
        emitSideChatRetired(config.stateDir, binding.id, change.targetThreadId);
        const cleanedOk = yield* retireDeletedSideChat(binding, change.targetThreadId);
        if (cleanedOk) {
          yield* files(() => pinStore.markCleanupComplete(binding.id, change.targetThreadId)).pipe(
            Effect.ignore,
          );
        }
        const nextStored: StoredWorkspace = {
          ...current,
          revision: current.revision + 1,
          chats: current.chats.filter((entry) => entry.threadId !== change.targetThreadId),
          reactions: current.reactions.filter(
            (row) => row.source.threadId !== change.targetThreadId,
          ),
          ...(current.results !== undefined
            ? {
                results: current.results.filter((row) => row.threadId !== change.targetThreadId),
              }
            : {}),
        };
        return yield* commitWorkspace(binding, nextStored);
      }

      if (change.action === "setGoalMeta") {
        const target = current.goals.find((row) => row.id === change.id);
        if (!target) {
          return yield* failed("Choose an existing goal.");
        }
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const targetPrevMs = Date.parse(target.updatedAt);
        const nowMs = Date.parse(nowIso);
        const goalUpdatedAt =
          Number.isFinite(targetPrevMs) && Number.isFinite(nowMs) && nowMs <= targetPrevMs
            ? DateTime.formatIso(DateTime.makeUnsafe(targetPrevMs + 1))
            : nowIso;
        const wantsCompleted =
          change.status === "completed" ? true : change.status !== undefined ? false : undefined;
        let nextWorkspace: StoredWorkspace = {
          ...current,
          revision: current.revision + 1,
          goals: current.goals.map((row) =>
            row.id === target.id ? { ...row, updatedAt: goalUpdatedAt } : row,
          ),
        };
        if (wantsCompleted !== undefined && wantsCompleted !== target.completed) {
          const goalOutcome = applyWorkspaceChange(
            current,
            {
              action: "goal",
              id: target.id,
              title: target.title,
              spaceId: target.spaceId,
              detail: target.detail,
              completed: wantsCompleted,
              source: target.source,
              ...(target.parentId ? { parentId: target.parentId } : {}),
            },
            goalUpdatedAt,
            input.threadId,
          );
          if (!goalOutcome.ok) return yield* failed(goalOutcome.message);
          nextWorkspace = goalOutcome.next;
        }
        const metaPatch = {
          ...(change.origin !== undefined ? { origin: change.origin } : {}),
          ...(change.status !== undefined ? { status: change.status } : {}),
          ...(change.category !== undefined ? { category: change.category } : {}),
          ...(wantsCompleted !== undefined
            ? { completedAt: wantsCompleted ? goalUpdatedAt : null }
            : {}),
          lastEventAt: goalUpdatedAt,
        };
        const nextTargetGoal = nextWorkspace.goals.find((row) => row.id === change.id);
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            // Reconcile any previously committed pending goal metadata and stage the new pending
            // patch BEFORE writing workspace so a second goal edit never clobbers a committed one,
            // recording the exact expected goal fingerprint & completed state as 2.16.0-safe proof!
            yield* files(() =>
              goalMeta.stagePending(
                binding.id,
                nextWorkspace.revision,
                "upsert",
                change.id,
                metaPatch,
                current.revision,
                {
                  previousGoalUpdatedAt: target.updatedAt,
                  expectedGoalUpdatedAt: goalUpdatedAt,
                  expectedWorkspaceHash: workspaceSnapshotHash(nextWorkspace),
                  expectedGoalEventsHash: goalEventsHash(nextWorkspace, change.id),
                  ...(nextTargetGoal
                    ? {
                        expectedGoalCompleted: nextTargetGoal.completed,
                        expectedGoalFingerprint: goalSnapshotFingerprint(nextTargetGoal),
                      }
                    : {}),
                },
              ),
            );
            yield* files(() => workspaceStore.write(binding, nextWorkspace));
            yield* files(() => goalMeta.upsert(binding.id, change.id, metaPatch));
            yield* publishWorkspace(binding, nextWorkspace);
          }),
        );
      }

      if (
        change.action === "saveResult" ||
        change.action === "linkResult" ||
        change.action === "removeResult"
      ) {
        const { archived } = yield* resolvePersonalConversation(input.threadId);
        if (
          archived &&
          change.action !== "removeResult" &&
          (change.action === "saveResult" || change.goalId !== null)
        )
          return yield* failed("Restore this conversation to manage results.");
        current = yield* activeGoalState(binding, current, false);
        if (
          change.action !== "removeResult" &&
          change.goalId !== null &&
          !current.goals.some((row) => row.id === change.goalId)
        )
          return yield* failed("Choose an existing goal.");
        const rows = current.results ?? [];
        const results = yield* changeResults(
          rows,
          input.threadId,
          change,
          DateTime.formatIso(yield* DateTime.now),
          {
            report: (taskId) => ownedTaskFor(input.threadId, taskId),
            message: (itemId) =>
              threads.getTimelinePage(input.threadId, { itemId, view: "messages", limit: 1 }).pipe(
                Effect.map((page) => page.items[0]),
                Effect.mapError(() => failed("That message is no longer available.")),
              ),
          },
        );
        if (results === rows) return;
        return yield* commitWorkspace(binding, {
          ...current,
          results,
          revision: current.revision + 1,
        });
      }

      if (change.action === "setGoalWatch" || change.action === "controlGoalWatch") {
        const { archived } = yield* resolvePersonalConversation(input.threadId);
        if (
          archived &&
          (change.action === "setGoalWatch" ||
            change.response === "check" ||
            change.response === "resume")
        ) {
          return yield* failed("Restore this conversation to track goals.");
        }
        current = yield* activeGoalState(binding, current, false);
        const now = DateTime.formatIso(yield* DateTime.now);
        let outbox: readonly Outbox[] | undefined;
        if (change.action === "controlGoalWatch" && change.response === "check") {
          const target = current.goals.find((row) => row.id === change.goalId);
          if (!target || target.completed) {
            return yield* failed("Choose an active goal to check.");
          }
          outbox = yield* readLedgerOutbox();
        }
        const result =
          change.action === "setGoalWatch"
            ? setGoalWatch(current, input.threadId, change, now)
            : controlGoalWatch(current, input.threadId, change, now, outbox);
        if (!result.ok) return yield* failed(result.message);
        if (!result.changed) return;
        return yield* commitWorkspace(binding, result.next);
      }

      if (change.action === "decidePlan" || change.action === "goalTask") {
        const { archived } = yield* resolvePersonalConversation(input.threadId);
        current = yield* activeGoalState(binding, current, false);
        const now = DateTime.formatIso(yield* DateTime.now);
        if (change.action === "decidePlan") {
          const entry = current.planning?.pending.find(
            (item) => item.threadId === input.threadId && item.proposal.id === change.proposalId,
          );
          if (!entry) return yield* failed("This suggestion is no longer available.");
          if (change.decision === "accept") {
            if (archived) return yield* failed("Restore this conversation before confirming.");
            const { taskId, taskTitle } = entry.proposal;
            if (taskId && (yield* taskTitleFor(input.threadId, taskId)) !== taskTitle)
              return yield* failed("This task changed. Request a new suggestion.");
          }
          const result = decidePlan(current, entry, change.decision, now);
          if (!result.ok) return yield* failed(result.message);
          return yield* commitWorkspace(binding, result.next);
        }
        const { goalId, taskId, linked } = change;
        if (linked && archived)
          return yield* failed("Restore this conversation before linking tasks.");
        const title = linked
          ? yield* taskTitleFor(input.threadId, taskId)
          : current.planning?.links.find(
              (row) =>
                row.goalId === goalId && row.taskId === taskId && row.threadId === input.threadId,
            )?.title;
        if (!title) return yield* failed("No such link in this conversation.");
        const updated = { ...current, revision: current.revision + 1 };
        const result = changeTaskLink(
          updated,
          input.threadId,
          { goalId, taskId, title },
          linked,
          now,
        );
        if (!result.ok) return yield* failed(result.message);
        if (result.next === updated) return;
        return yield* commitWorkspace(binding, result.next);
      }

      if (
        change.action === "space" &&
        change.projectId !== null &&
        current.spaces.find((space) => space.id === change.id)?.projectId !== change.projectId
      ) {
        if (isPavraAssistantProject(change.projectId) || change.projectId === binding.projectId) {
          return yield* failed("Choose a local non-assistant project for this space.");
        }
        const targetProject = yield* projects.getById(change.projectId);
        if (
          Option.isNone(targetProject) ||
          targetProject.value.deletedAt !== null ||
          targetProject.value.archivedAt !== null
        ) {
          return yield* failed("Choose an active, unarchived local project for this space.");
        }
      } else if (
        (change.action === "goal" || change.action === "planGoal") &&
        change.source !== null
      ) {
        const existing = current.goals.find((entry) => entry.id === change.id);
        if (
          (!existing || !sameOptionalSource(existing.source, change.source)) &&
          !current.saved.some((entry) => sameOptionalSource(entry.source, change.source))
        ) {
          yield* validateWorkspaceSource(binding, current, change.source, input.threadId);
        }
      } else if (change.action === "react" || change.action === "unreact") {
        if (change.source.threadId !== input.threadId)
          return yield* failed("Reactions belong to the current chat.");
      } else if (change.action === "save") {
        yield* validateWorkspaceSource(binding, current, change.source, input.threadId);
      } else if (change.action === "chat") {
        const registered = current.chats.find((entry) => entry.threadId === change.threadId);
        if (!registered) {
          return yield* failed("Unknown workspace side chat.");
        }
        const assigned = current.spaces.find((space) => space.id === registered.spaceId);
        if (
          assigned &&
          change.spaceId !== assigned.id &&
          registered.threadId === sideChatThreadId(editorId(binding, assigned))
        ) {
          return yield* failed("A space's dedicated chat stays with its page.");
        }
        const shell = yield* threads.getThreadShell(change.threadId);
        if (!isValidSideChatId(change.threadId) || !isValidSideChatShell(binding, shell)) {
          return yield* failed("That side chat is no longer available.");
        }
      }

      const now = DateTime.formatIso(yield* DateTime.now);
      let base = current;
      if (
        (change.action === "newChat" && current.chats.length > 0) ||
        (change.action === "planGoal" && change.schedule)
      ) {
        base = yield* activeGoalState(binding, current, change.action === "newChat");
      }
      if ((change.action === "planGoal" && change.schedule) || change.action === "goalReminder") {
        const owner = yield* resolvePersonalConversation(input.threadId);
        if (
          owner.archived &&
          (change.action === "planGoal" ||
            change.response === "resume" ||
            change.response === "snooze")
        )
          return yield* failed("Restore this conversation to schedule reminders.");
      }
      const outcome = applyWorkspaceChange(base, change, now, input.threadId);
      if (!outcome.ok) return yield* failed(outcome.message);
      if (!outcome.changed) return;

      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (change.action === "newChat") {
            const targetThreadId = sideChatThreadId(change.id);
            const pinState = yield* files(() => pinStore.read(binding.id));
            if (
              isDeletedSideChat(pinState, targetThreadId) ||
              current.chats.some(
                (entry) => entry.threadId.toLowerCase() === targetThreadId.toLowerCase(),
              )
            ) {
              return yield* failed("That side chat ID cannot be reused. Start a new chat instead.");
            }
            const createCommandId = CommandId.make("pavra-side-chat-" + change.id);
            const existingShell = yield* threads.getThreadShell(targetThreadId);
            const hasReceipt = yield* threads.hasReceipt(createCommandId);
            if (
              (existingShell || hasReceipt) &&
              !(isValidSideChatShell(binding, existingShell) && hasReceipt)
            ) {
              return yield* failed("That side chat ID cannot be reused. Start a new chat instead.");
            }
            const projectId = sideChatProjectId(binding, targetThreadId);
            const workspaceRoot = yield* files(() =>
              sideChatHome(config.stateDir, binding, targetThreadId, !existingShell),
            );
            const existingProject = yield* projects.getById(projectId, { includeDeleted: true });
            const sideProject = Option.isSome(existingProject)
              ? existingProject.value
              : existingShell
                ? null
                : (yield* projects.bootstrap({
                    projectId,
                    commandId: CommandId.make("pavra-open-" + projectId),
                    title: "Pavra",
                    workspaceRoot,
                  })).project;
            if (
              !sideProject ||
              sideProject.id !== projectId ||
              sideProject.workspaceRoot !== workspaceRoot ||
              sideProject.deletedAt !== null ||
              sideProject.archivedAt !== null
            ) {
              return yield* failed("That chat folder is unavailable. Start a new chat instead.");
            }
            if (!existingShell) {
              const modelSelection = yield* resolveHubSideChatModelSelection(
                binding,
                project,
                thread.modelSelection,
              );
              yield* launch
                .launch({
                  commandId: createCommandId,
                  projectId,
                  threadId: targetThreadId,
                  title: change.title,
                  titleRenamed: true,
                  modelSelection,
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  workspaceStrategy: { type: "root" },
                  createdBy: "user",
                  creationSource: "server",
                })
                .pipe(Effect.provideService(AllowPavraThreadCreate, true));
            }
          }

          const goalMetaPatch =
            change.action === "goal" || change.action === "planGoal"
              ? (() => {
                  const prevGoal = current.goals.find((entry) => entry.id === change.id);
                  const completedTransition =
                    change.completed && !prevGoal?.completed
                      ? now
                      : !change.completed && prevGoal?.completed
                        ? null
                        : undefined;
                  // Only change goalMeta.status on creation or an actual completed transition so
                  // ordinary edits to title/detail preserve `paused` or `archived` status!
                  const nextStatus = !prevGoal
                    ? change.completed
                      ? ("completed" as const)
                      : ("active" as const)
                    : change.completed !== prevGoal.completed
                      ? change.completed
                        ? ("completed" as const)
                        : ("active" as const)
                      : undefined;
                  const nextGoal = outcome.next.goals.find((entry) => entry.id === change.id);
                  return {
                    goalId: change.id,
                    previousGoalUpdatedAt: prevGoal?.updatedAt,
                    expectedGoalUpdatedAt: nextGoal?.updatedAt,
                    expectedGoalCompleted: nextGoal?.completed,
                    expectedGoalFingerprint: nextGoal
                      ? goalSnapshotFingerprint(nextGoal)
                      : undefined,
                    expectCreated: !prevGoal,
                    patch: {
                      ...(change.origin !== undefined ? { origin: change.origin } : {}),
                      ...(change.category !== undefined ? { category: change.category } : {}),
                      ...(completedTransition !== undefined
                        ? { completedAt: completedTransition }
                        : {}),
                      ...(nextStatus !== undefined ? { status: nextStatus } : {}),
                      lastEventAt: now,
                    },
                  };
                })()
              : null;
          if (goalMetaPatch) {
            yield* files(() =>
              goalMeta.stagePending(
                binding.id,
                outcome.next.revision,
                "upsert",
                goalMetaPatch.goalId,
                goalMetaPatch.patch,
                current.revision,
                {
                  ...(goalMetaPatch.previousGoalUpdatedAt !== undefined
                    ? { previousGoalUpdatedAt: goalMetaPatch.previousGoalUpdatedAt }
                    : {}),
                  ...(goalMetaPatch.expectedGoalUpdatedAt !== undefined
                    ? { expectedGoalUpdatedAt: goalMetaPatch.expectedGoalUpdatedAt }
                    : {}),
                  ...(goalMetaPatch.expectedGoalCompleted !== undefined
                    ? { expectedGoalCompleted: goalMetaPatch.expectedGoalCompleted }
                    : {}),
                  ...(goalMetaPatch.expectedGoalFingerprint !== undefined
                    ? { expectedGoalFingerprint: goalMetaPatch.expectedGoalFingerprint }
                    : {}),
                  expectedWorkspaceHash: workspaceSnapshotHash(outcome.next),
                  expectedGoalEventsHash: goalEventsHash(outcome.next, goalMetaPatch.goalId),
                  ...(goalMetaPatch.expectCreated ? { expectCreated: true } : {}),
                },
              ),
            );
          } else if (change.action === "removeGoal") {
            yield* files(() =>
              goalMeta.stagePending(
                binding.id,
                outcome.next.revision,
                "remove",
                change.id,
                undefined,
                current.revision,
                { expectedWorkspaceHash: workspaceSnapshotHash(outcome.next) },
              ),
            );
          }

          yield* files(() => workspaceStore.write(binding, outcome.next));
          if (change.action === "chat" && change.archived === true) {
            emitSideChatRetired(config.stateDir, binding.id, change.threadId);
            yield* Effect.all([
              files(() =>
                heartbeatStore(config.stateDir).pruneSideOrigin(binding.id, change.threadId),
              ).pipe(Effect.ignore),
              files(() =>
                proactiveOutreachStore(config.stateDir).pruneSideOrigin(
                  binding.id,
                  change.threadId,
                ),
              ).pipe(Effect.ignore),
              files(() =>
                proactiveEditionsStore(config.stateDir, binding, binding.threadId).pruneSideOrigin(
                  change.threadId,
                ),
              ).pipe(Effect.ignore),
              files(() =>
                taskHubStore(config.stateDir).pruneSideOrigin(binding.id, change.threadId),
              ).pipe(Effect.ignore),
            ]);
          }
          if (goalMetaPatch) {
            yield* files(() =>
              goalMeta.upsert(binding.id, goalMetaPatch.goalId, goalMetaPatch.patch),
            );
          } else if (change.action === "removeGoal") {
            yield* files(() => goalMeta.remove(binding.id, change.id));
            yield* files(() =>
              goalBookkeepingStore(config.stateDir).removeGoal(binding.id, change.id),
            ).pipe(Effect.ignore);
            yield* files(() =>
              routineGoalLinksStore(config.stateDir).pruneGoalIds(binding, new Set([change.id])),
            ).pipe(Effect.ignore);
          }
          if (change.action === "removeSpace") {
            const removed = current.spaces.find((entry) => entry.id === change.id);
            if (removed) {
              yield* files(pageFile(config.stateDir, binding, removed).remove);
              yield* files(() =>
                spaceAppsStore(config.stateDir).removeSpace(binding.id, removed.id),
              ).pipe(Effect.ignore);
              yield* files(() =>
                spaceStateStore(config.stateDir).removeSpaceState(binding.id, removed.id),
              ).pipe(Effect.ignore);
              yield* files(() =>
                spaceProposalsStore(config.stateDir).removeBySpaceId(binding.id, removed.id),
              ).pipe(Effect.ignore);
            }
          }
          yield* publishWorkspace(binding, outcome.next);
        }),
      );
    },
    serial.withPermits(1),
    Effect.mapError(toWorkspaceError),
  );

  // Page edits and space deletion share the same final write lock. A slow proposal may
  // have been read before deletion, even when its original id has since been reused.
  const commitPage = Effect.fn("PavraAssistant.commitPage")(
    function* (threadId: ThreadId, page: Page, proposalEditor?: ThreadId) {
      const { binding } = yield* resolveRole("personal");
      const stored = yield* files(() => workspaceStore.read(binding));
      yield* authorizeWorkspaceCaller(binding, stored, threadId);
      const space = stored.spaces.find((entry) => entry.id === page.spaceId);
      if (!space || binding.id !== page.bindingId || (space.generation ?? 0) !== page.generation)
        return yield* failed("This space changed. Reopen it before saving.");
      if (proposalEditor) {
        const editor = editorChat(binding, stored, space);
        if (!editor || editor.threadId !== proposalEditor || editor.archived) return false;
      }
      yield* files(() => pageFile(config.stateDir, binding, space).write(page));
      return true;
    },
    serial.withPermits(1),
    Effect.mapError(toWorkspaceError),
  );

  // Startup precedes client writes. A legacy thread's creation model alone is only a placeholder.
  // 2-tier gateway: member machines no longer auto-provision a supervisor LLM thread, while
  // staying crash-safe if historical `pavra-supervisor-*` threads exist in SQLite.
  const provision = Effect.gen(function* () {
    if (network?.role === "member") {
      return;
    }
    const binding = yield* resolve("personal").pipe(Effect.option);
    if (Option.isNone(binding)) return;
    personalProjectId = binding.value.projectId;
    const rawStored = yield* files(() => workspaceStore.read(binding.value)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (rawStored) {
      yield* recoverInterruptedDeletions(binding.value, rawStored).pipe(Effect.ignore);
    }
    if (
      (yield* serverSettings.getSettings).pavraAssistantModel ||
      !(yield* receipts.hasExplicitModelSelection(binding.value.threadId))
    )
      return;
    const thread = yield* threads.getThreadShell(binding.value.threadId);
    if (thread)
      yield* serverSettings.updateSettings({ pavraAssistantModel: thread.modelSelection });
  }).pipe(serial.withPermits(1), Effect.mapError(toDispatchError));

  const request = Effect.fn("PavraAssistant.request")(
    function* (input: PavraAssistantRequest) {
      const role = input.role ?? "personal";
      if (role === "personal" && network?.role === "member") {
        return yield* failed("Open the personal assistant on the coordinator.");
      }
      const home = assistantHome(config.stateDir, role);
      const binding =
        input.action === "open" && role === "personal"
          ? yield* open(role, input.initialTitle)
          : yield* resolve(role);
      if (role === "supervisor" && input.action === "open") {
        const shell = yield* threads.getThreadShell(binding.threadId);
        if (shell?.archivedAt) {
          yield* threads.dispatch({
            type: "thread.unarchive",
            commandId: CommandId.make(yield* random.uuidV4()),
            threadId: binding.threadId,
          });
        }
      }
      if (input.action === "save" && input.id !== binding.id) {
        return yield* failed("Reopen your Pavra assistant before editing its memory.");
      }
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const nowMs = DateTime.toEpochMillis(now);
      const memory = yield* files(async () => {
        if (role !== "personal") {
          return input.action === "save"
            ? home.saveMemory(binding, input.revision, input.content)
            : home.readMemory(binding);
        }
        // Recover staged pending transactions WITHOUT destructively rewriting externally edited
        // MEMORY.md before optimistic revision validation!
        const memStore = memoryVersionStore(config.stateDir);
        await memStore.recoverPendingOnly(binding);
        const [exclusionsStore, claimsStore, claimMetaEntries] = await Promise.all([
          memStore.readExclusions(binding.id),
          memStore.readAllClaims(binding.id),
          memStore.readClaimMetaEntries(binding.id),
        ]);
        const exclusions = buildExclusionLookup(exclusionsStore, binding.threadId);
        const readProtectedDetail = () =>
          readStandingIdentityFile({
            stateDir: config.stateDir,
            binding,
            fileName: "MEMORY.md",
            exclusions,
            claims: claimsStore.claims,
            claimMetaEntries,
            nowMs,
          });
        if (input.action === "save") {
          const currentDetail = await readProtectedDetail();
          if (
            input.revision !== currentDetail.revision ||
            currentDetail.truncated === true ||
            currentDetail.readOnly === true
          ) {
            return {
              content: currentDetail.content,
              revision: currentDetail.revision,
              conflict: true,
              ...(currentDetail.truncated ? { truncated: true } : {}),
              ...(currentDetail.readOnly ? { readOnly: true } : {}),
            };
          }
          let committed: Awaited<ReturnType<typeof memStore.commitMemoryWrite>>;
          try {
            committed = await memStore.commitMemoryWrite({
              binding,
              baseRevision: input.revision,
              content: input.content,
              actor: "user",
              operator: "owner",
              summary: "Manual MEMORY.md edit",
              nowIso,
              enforceExclusions: true,
            });
          } catch (cause) {
            const refreshed = await readProtectedDetail().catch(() => null);
            if (
              isAssistantFileError(cause) &&
              !(await memStore.hasPendingTx(binding.id)) &&
              refreshed &&
              refreshed.revision !== input.revision &&
              (refreshed.truncated === true || refreshed.readOnly === true)
            ) {
              return {
                content: refreshed.content,
                revision: refreshed.revision,
                conflict: true,
                ...(refreshed.truncated ? { truncated: true } : {}),
                ...(refreshed.readOnly ? { readOnly: true } : {}),
              };
            }
            throw cause;
          }
          if (committed.conflict) {
            const refreshed = await readProtectedDetail();
            return {
              content: refreshed.content,
              revision: refreshed.revision,
              conflict: true,
              ...(refreshed.truncated ? { truncated: true } : {}),
              ...(refreshed.readOnly ? { readOnly: true } : {}),
            };
          }
          const savedDetail = await readProtectedDetail();
          return {
            content: savedDetail.content,
            revision: savedDetail.revision,
            conflict: false,
            ...(savedDetail.truncated ? { truncated: true } : {}),
            ...(savedDetail.readOnly ? { readOnly: true } : {}),
          };
        }
        const detail = await readProtectedDetail();
        return {
          content: detail.content,
          revision: detail.revision,
          conflict: false,
          ...(detail.truncated ? { truncated: true } : {}),
          ...(detail.readOnly ? { readOnly: true } : {}),
        };
      });
      return {
        id: binding.id,
        name: role === "supervisor" ? (network?.name ?? "Supervisor") : "Pavra",
        projectId: binding.projectId,
        threadId: binding.threadId,
        ...memory,
      };
    },
    serial.withPermits(1),
    Effect.mapError(toDispatchError),
  );
  const scheduler = yield* Effect.serviceOption(Scheduler);
  if (network?.role !== "member" && Option.isSome(scheduler))
    yield* scheduler.value.register("pavra.goal-reminders", runDueGoals);
  const displayName = Effect.fn("PavraAssistant.displayName")(function* () {
    if (cachedDisplayName !== null) return cachedDisplayName;
    const binding = yield* Effect.tryPromise({
      try: () => assistantHome(config.stateDir, "personal").readBinding(),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    if (!binding) return "Pavra";
    const stored = yield* Effect.tryPromise({
      try: () => workspaceStore.read(binding),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    const trimmed = stored?.displayName?.trim();
    if (trimmed && trimmed.length > 0) {
      cachedDisplayName = trimmed;
      return trimmed;
    }
    return "Pavra";
  });
  const notifyChatActivity = Effect.fnUntraced(function* (_threadId: ThreadId) {
    if (network?.role === "member") return;
    const binding = yield* resolve("personal").pipe(Effect.option);
    if (Option.isNone(binding)) return;
    const stored = yield* Effect.tryPromise({
      try: () => workspaceStore.read(binding.value),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    if (!stored) return;
    yield* publishWorkspace(binding.value, stored);
  });

  const removeForgottenWorkspaceItems = Effect.fn("PavraAssistant.removeForgottenWorkspaceItems")(
    function* (binding: Binding, request: WorkspaceForgetRequest) {
      const liveWorkspace = yield* files(() => workspaceStore.read(binding));
      if (liveWorkspace.revision !== request.expectedWorkspaceRevision) {
        return yield* failed(
          "Workspace items changed since preview. Refresh the forget preview and try again.",
        );
      }
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const keptSaved = liveWorkspace.saved.filter(
        (item) => !request.savedRefs.has(stableSavedExcerptRef(item.source, item.text)),
      );
      const removedSaved = liveWorkspace.saved.length - keptSaved.length;
      const keptGoals = liveWorkspace.goals
        .filter((g) => !request.goalIds.has(g.id))
        .map((g) => {
          if (!g.parentId || !request.goalIds.has(g.parentId)) return g;
          const { parentId: _detached, ...rest } = g;
          return { ...rest, updatedAt: nowIso };
        });
      const removedGoals = liveWorkspace.goals.length - keptGoals.length;
      const currentResults = liveWorkspace.results ?? [];
      const keptResults = currentResults
        .filter((item) => !(request.resultIdsByThread.get(item.threadId)?.has(item.id) ?? false))
        .map((row) =>
          row.goalId && request.goalIds.has(row.goalId) ? { ...row, goalId: null } : row,
        );
      const removedResults = currentResults.length - keptResults.length;
      let rollback: WorkspaceForgetRollback | undefined;
      if (removedSaved > 0 || removedGoals > 0 || removedResults > 0) {
        const preGoalMeta =
          removedGoals > 0
            ? yield* files(() => goalMeta.read(binding.id, liveWorkspace.revision)).pipe(
                Effect.orElseSucceed(() => null),
              )
            : null;
        const preRoutineLinks =
          removedGoals > 0
            ? yield* files(() => routineGoalLinksStore(config.stateDir).read(binding)).pipe(
                Effect.orElseSucceed(() => null),
              )
            : null;
        rollback = {
          removedSaved: liveWorkspace.saved.filter((item) =>
            request.savedRefs.has(stableSavedExcerptRef(item.source, item.text)),
          ),
          removedGoals: liveWorkspace.goals.filter((g) => request.goalIds.has(g.id)),
          removedResults: currentResults.filter(
            (item) => request.resultIdsByThread.get(item.threadId)?.has(item.id) ?? false,
          ),
          detachedChildParents: liveWorkspace.goals
            .filter(
              (g) => !request.goalIds.has(g.id) && g.parentId && request.goalIds.has(g.parentId),
            )
            .map((g) => ({ id: g.id, parentId: g.parentId!, updatedAt: g.updatedAt })),
          unlinkedResultGoals: currentResults
            .filter(
              (r) =>
                !(request.resultIdsByThread.get(r.threadId)?.has(r.id) ?? false) &&
                r.goalId &&
                request.goalIds.has(r.goalId),
            )
            .map((r) => ({ threadId: r.threadId, id: r.id, goalId: r.goalId! })),
          removedGoalMeta: preGoalMeta
            ? preGoalMeta.entries.filter((e) => request.goalIds.has(e.goalId))
            : [],
          removedRoutineLinks: preRoutineLinks
            ? preRoutineLinks.routines.filter((r) => request.goalIds.has(r.goalId))
            : [],
          removedProposalLinks: preRoutineLinks
            ? preRoutineLinks.proposals.filter((p) => request.goalIds.has(p.goalId))
            : [],
          removedTrackingWatches: (liveWorkspace.tracking?.watches ?? []).filter((w) =>
            request.goalIds.has(w.goalId),
          ),
          removedTrackingChecks: (liveWorkspace.tracking?.checks ?? []).filter((c) =>
            request.goalIds.has(c.goalId),
          ),
        };
        let nextTracking = liveWorkspace.tracking;
        for (const goalId of request.goalIds) {
          nextTracking = pruneTrackingForGoalChange(nextTracking, {
            action: "removeGoal",
            id: goalId,
          });
        }
        const nextWorkspace: StoredWorkspace = {
          ...liveWorkspace,
          revision: liveWorkspace.revision + 1,
          saved: keptSaved,
          goals: keptGoals,
          ...(liveWorkspace.results !== undefined ? { results: keptResults } : {}),
          ...(nextTracking !== undefined ? { tracking: nextTracking } : {}),
        };
        yield* commitWorkspace(binding, nextWorkspace);
        if (removedGoals > 0) {
          const bkStore = goalBookkeepingStore(config.stateDir);
          for (const goalId of request.goalIds) {
            yield* files(() => goalMeta.remove(binding.id, goalId, liveWorkspace.revision)).pipe(
              Effect.ignore,
            );
            yield* files(() => bkStore.removeGoal(binding.id, goalId)).pipe(Effect.ignore);
          }
          yield* files(() =>
            routineGoalLinksStore(config.stateDir).pruneGoalIds(binding, request.goalIds),
          ).pipe(Effect.ignore);
        }
      }
      return { removedSaved, removedGoals, removedResults, ...(rollback ? { rollback } : {}) };
    },
    serial.withPermits(1),
    Effect.mapError(toWorkspaceError),
  );

  const restoreForgottenWorkspaceItems = Effect.fn("PavraAssistant.restoreForgottenWorkspaceItems")(
    function* (binding: Binding, rollback: WorkspaceForgetRollback) {
      const liveWs = yield* files(() => workspaceStore.read(binding));
      const restoredWs = mergeWorkspaceForgetRollback(liveWs, rollback);
      yield* commitWorkspace(binding, restoredWs);
      for (const entry of rollback.removedGoalMeta) {
        yield* files(() =>
          goalMeta.upsert(binding.id, entry.goalId, {
            origin: entry.origin,
            status: entry.status,
            category: entry.category,
            completedAt: entry.completedAt,
            lastEventAt: entry.lastEventAt,
          }),
        );
      }
      if (rollback.removedRoutineLinks.length > 0 || rollback.removedProposalLinks.length > 0) {
        const linksStore = routineGoalLinksStore(config.stateDir);
        const curLinks = yield* files(() => linksStore.read(binding));
        const existingRoutineKeys = new Set(curLinks.routines.map((r) => `${r.threadId}:${r.id}`));
        const existingProposalKeys = new Set(
          curLinks.proposals.map((p) => `${p.threadId}:${p.id}`),
        );
        yield* files(() =>
          linksStore.write(binding, {
            ...curLinks,
            routines: [
              ...rollback.removedRoutineLinks.filter(
                (r) => !existingRoutineKeys.has(`${r.threadId}:${r.id}`),
              ),
              ...curLinks.routines,
            ],
            proposals: [
              ...rollback.removedProposalLinks.filter(
                (p) => !existingProposalKeys.has(`${p.threadId}:${p.id}`),
              ),
              ...curLinks.proposals,
            ],
          }),
        );
      }
    },
    serial.withPermits(1),
    Effect.mapError(toWorkspaceError),
  );

  const createSideChatForHub = Effect.fn("PavraAssistant.createSideChatForHub")(function* (input: {
    readonly callerThreadId: ThreadId;
    readonly requestId: string;
    readonly title: string;
    readonly spaceId: string | null;
    readonly initialPrompt?: string | undefined;
  }) {
    const failMcp = (
      code: "capability_denied" | "invalid_request" | "orchestration_error",
      message: string,
    ) => Effect.fail(new OrchestratorMcpFailure({ code, message }));
    const resolvedRole = yield* resolveRole("personal").pipe(
      Effect.mapError(
        (err) => new OrchestratorMcpFailure({ code: "capability_denied", message: err.message }),
      ),
    );
    const { binding, project, thread } = resolvedRole;
    if (input.callerThreadId !== binding.threadId) {
      return yield* failMcp(
        "capability_denied",
        "Only the main personal assistant chat can create side chats.",
      );
    }
    if (thread.archivedAt !== null || project.archivedAt !== null) {
      return yield* failMcp(
        "capability_denied",
        "Restore the main personal assistant conversation before creating a side chat.",
      );
    }
    const title = input.title.trim();
    const requestId = input.requestId.trim();
    const initialPrompt = input.initialPrompt?.trim() || undefined;
    if (!title || title.length > 120) {
      return yield* failMcp("invalid_request", "Provide a side chat title (1-120 characters).");
    }
    if (!requestId || requestId.length > 150) {
      return yield* failMcp("invalid_request", "Provide a valid requestId (1-150 characters).");
    }
    if (initialPrompt !== undefined && initialPrompt.length > 8000) {
      return yield* failMcp("invalid_request", "initialPrompt must be at most 8,000 characters.");
    }

    const rawStored = yield* files(() => workspaceStore.read(binding)).pipe(
      Effect.mapError(
        (err) => new OrchestratorMcpFailure({ code: "orchestration_error", message: err.message }),
      ),
    );
    const current = yield* recoverInterruptedDeletions(binding, rawStored).pipe(
      Effect.mapError(
        (err) => new OrchestratorMcpFailure({ code: "orchestration_error", message: err.message }),
      ),
    );
    if (input.spaceId !== null && !current.spaces.some((entry) => entry.id === input.spaceId)) {
      return yield* failMcp("invalid_request", "Unknown workspace space.");
    }

    const chatHub = chatHubStore(config.stateDir);
    const paramsJson = yield* encodeHubCreateParams({
      title,
      spaceId: input.spaceId,
      initialPrompt: initialPrompt ?? null,
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("PavraAssistant.createSideChatForHub.encodeHubCreateParams failed", {
          cause,
        }),
      ),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Could not encode side-chat creation parameters.",
          }),
      ),
    );
    const paramsHash = sha256Hex(paramsJson);
    const priorRecord = yield* files(() =>
      chatHub.lookupCreateIdempotency(binding.id, requestId),
    ).pipe(
      Effect.mapError(
        (err) => new OrchestratorMcpFailure({ code: "orchestration_error", message: err.message }),
      ),
    );
    if (priorRecord && priorRecord.paramsHash !== paramsHash) {
      return yield* failMcp(
        "invalid_request",
        "That requestId was already used to create a different side chat.",
      );
    }

    const idHash = sha256Hex(`pavra-chat-create:${binding.id}:${binding.threadId}:${requestId}`);
    const deterministicUuid = `${idHash.slice(0, 8)}-${idHash.slice(8, 12)}-4${idHash.slice(13, 16)}-8${idHash.slice(17, 20)}-${idHash.slice(20, 32)}`;
    const targetThreadId = sideChatThreadId(deterministicUuid);
    const pinState = yield* files(() => pinStore.read(binding.id)).pipe(
      Effect.mapError(
        (err) => new OrchestratorMcpFailure({ code: "orchestration_error", message: err.message }),
      ),
    );
    if (isDeletedSideChat(pinState, targetThreadId)) {
      return yield* failMcp(
        "invalid_request",
        "That side chat was deleted and cannot be recreated with the same requestId.",
      );
    }

    const existingChat = current.chats.find(
      (entry) => entry.threadId.toLowerCase() === targetThreadId.toLowerCase(),
    );
    const projectId = sideChatProjectId(binding, targetThreadId);
    const now = DateTime.formatIso(yield* DateTime.now);
    let created = false;
    let launchedNewThread = false;
    let committedWorkspace = false;
    let recordedIdempotency = false;

    const rollbackBrandNewSideChat = Effect.fnUntraced(function* () {
      if (recordedIdempotency) {
        yield* files(() => chatHub.removeCreateIdempotency(binding.id, requestId)).pipe(
          Effect.ignore,
        );
      }
      if (committedWorkspace) {
        const afterWs = yield* files(() => workspaceStore.read(binding)).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (afterWs && afterWs.chats.some((entry) => entry.threadId === targetThreadId)) {
          yield* commitWorkspace(binding, {
            ...afterWs,
            revision: afterWs.revision + 1,
            chats: afterWs.chats.filter((entry) => entry.threadId !== targetThreadId),
          }).pipe(Effect.ignore);
        }
      }
      if (launchedNewThread) {
        yield* threads
          .dispatch({
            type: "thread.delete",
            commandId: CommandId.make("pavra-rollback-chat-" + deterministicUuid),
            threadId: targetThreadId,
          })
          .pipe(
            Effect.catch(() =>
              threads
                .dispatch({
                  type: "thread.archive",
                  commandId: CommandId.make("pavra-rollback-archive-chat-" + deterministicUuid),
                  threadId: targetThreadId,
                })
                .pipe(Effect.ignore),
            ),
          );
      }
    });

    if (existingChat) {
      const existingShell = yield* threads.getThreadShell(existingChat.threadId).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("PavraAssistant.createSideChatForHub.getThreadShell failed", { cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Could not inspect existing side chat.",
            }),
        ),
      );
      if (
        existingChat.threadId !== targetThreadId ||
        !isValidSideChatShell(binding, existingShell) ||
        existingChat.title !== title ||
        existingChat.spaceId !== input.spaceId ||
        existingChat.archived
      ) {
        return yield* failMcp(
          "invalid_request",
          "That requestId was already used for a different or archived side chat.",
        );
      }
    } else {
      const base =
        current.chats.length > 0
          ? yield* activeGoalState(binding, current, true).pipe(
              Effect.mapError(
                (err) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: err.message,
                  }),
              ),
            )
          : current;
      const outcome = applyWorkspaceChange(
        base,
        { action: "newChat", id: deterministicUuid, title, spaceId: input.spaceId },
        now,
        input.callerThreadId,
      );
      if (!outcome.ok) {
        return yield* failMcp("invalid_request", outcome.message);
      }
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const createCommandId = CommandId.make("pavra-side-chat-" + deterministicUuid);
          const existingShell = yield* threads.getThreadShell(targetThreadId);
          const hasReceipt = yield* threads.hasReceipt(createCommandId);
          if (
            (existingShell || hasReceipt) &&
            !(isValidSideChatShell(binding, existingShell) && hasReceipt)
          ) {
            return yield* failMcp(
              "invalid_request",
              "That side chat ID cannot be reused. Choose a new requestId.",
            );
          }
          const workspaceRoot = yield* files(() =>
            sideChatHome(config.stateDir, binding, targetThreadId, !existingShell),
          );
          const existingProject = yield* projects.getById(projectId, { includeDeleted: true });
          const sideProject = Option.isSome(existingProject)
            ? existingProject.value
            : existingShell
              ? null
              : (yield* projects.bootstrap({
                  projectId,
                  commandId: CommandId.make("pavra-open-" + projectId),
                  title: "Pavra",
                  workspaceRoot,
                })).project;
          if (
            !sideProject ||
            sideProject.id !== projectId ||
            sideProject.workspaceRoot !== workspaceRoot ||
            sideProject.deletedAt !== null ||
            sideProject.archivedAt !== null
          ) {
            return yield* failMcp(
              "orchestration_error",
              "That chat folder is unavailable. Choose a new requestId.",
            );
          }
          if (!existingShell) {
            const modelSelection = yield* resolveHubSideChatModelSelection(
              binding,
              project,
              thread.modelSelection,
            );
            yield* launch
              .launch({
                commandId: createCommandId,
                projectId,
                threadId: targetThreadId,
                title,
                titleRenamed: true,
                modelSelection,
                runtimeMode: "approval-required",
                interactionMode: "default",
                workspaceStrategy: { type: "root" },
                createdBy: "user",
                creationSource: "server",
              })
              .pipe(Effect.provideService(AllowPavraThreadCreate, true));
            launchedNewThread = true;
          }
          const commitRes = yield* Effect.result(commitWorkspace(binding, outcome.next));
          if (Result.isFailure(commitRes)) {
            yield* rollbackBrandNewSideChat();
            return yield* commitRes.failure;
          }
          committedWorkspace = true;
          created = true;
        }),
      ).pipe(
        Effect.mapError((err) =>
          isMcpFailure(err)
            ? err
            : new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: isDispatchFailure(err) ? err.message : "Could not create the side chat.",
              }),
        ),
      );
    }

    const recordIdemRes = yield* Effect.result(
      files(() =>
        chatHub.recordCreateIdempotency(binding.id, {
          requestId,
          threadId: targetThreadId,
          paramsHash,
          createdAt: now,
        }),
      ),
    );
    if (Result.isFailure(recordIdemRes)) {
      if (created) {
        yield* Effect.uninterruptible(rollbackBrandNewSideChat());
      }
      return yield* failMcp(
        "orchestration_error",
        "Could not persist side-chat creation idempotency state.",
      );
    }
    recordedIdempotency = true;

    let dispatched = false;
    if (initialPrompt !== undefined) {
      const initCommandId = CommandId.make("pavra-chat-init-" + deterministicUuid);
      const alreadySent = yield* threads
        .hasReceipt(initCommandId)
        .pipe(Effect.orElseSucceed(() => false));
      if (alreadySent) {
        dispatched = true;
      } else {
        const sendRes = yield* Effect.result(
          threads
            .sendToThread({
              commandId: initCommandId,
              projectId,
              threadId: targetThreadId,
              messageId: MessageId.make("pavra-chat-init-msg-" + deterministicUuid),
              text: initialPrompt,
              attachments: [],
              mode: "queue",
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.provideService(DispatchModeLimit, {
                runtimeMode: "approval-required",
                interactionMode: "default",
              }),
              Effect.tapError((cause) =>
                Effect.logWarning("PavraAssistant.createSideChatForHub.sendToThread failed", {
                  cause,
                }),
              ),
            ),
        );
        if (Result.isFailure(sendRes)) {
          if (created) {
            yield* Effect.uninterruptible(rollbackBrandNewSideChat());
          }
          return yield* failMcp(
            "orchestration_error",
            created
              ? "Could not dispatch the side chat's initial prompt; side-chat creation was rolled back."
              : "Could not dispatch the side chat's initial prompt.",
          );
        }
        dispatched = true;
      }
    }

    return {
      threadId: targetThreadId,
      title,
      spaceId: input.spaceId,
      created,
      dispatched,
    };
  }, serial.withPermits(1));

  return PavraAssistant.of({
    plan,
    request,
    provision,
    network,
    resolve,
    resolvePersonalConversation,
    retiredTaskOrigins,
    activeSideChats,
    subscribeWorkspace,
    updateWorkspace,
    commitPage,
    removeForgottenWorkspaceItems,
    restoreForgottenWorkspaceItems,
    displayName,
    notifyChatActivity,
    createSideChatForHub,
    features: () => ({
      ...(network?.role === "member"
        ? {}
        : {
            pavraAssistant: true as const,
            pavraWorkspace: true as const,
            pavraJournal: true as const,
            pavraMemory: true as const,
            pavraProactive: true as const,
            pavraProactiveOutreach: true as const,
            pavraExecutableIdeas: true as const,
            pavraGoalBookkeeping: true as const,
            pavraInteractiveSpaces: true as const,
            pavraMuse: true as const,
            pavraAssistantModelSettings: { projectId: personalProjectId },
            pavraPersonalProviderSwitch: true as const,
          }),
      ...(network?.role === "coordinator"
        ? {
            pavraTaskApprovals: true as const,
            pavraHost: {
              role: "coordinator" as const,
              id: network.id,
              name: network.name,
              relayOrigin: network.origin,
              taskProgress: true as const,
              sideChatTasks: true as const,
              routines: true as const,
              deliveries: true as const,
              directWorkers: true as const,
              machineNotes: true as const,
              taskApprovals: true as const,
            },
          }
        : network?.role === "member"
          ? {
              pavraNode: {
                role: "member" as const,
                id: network.id,
                name: network.name,
                relayOrigin: network.origin,
                directDeliveries: true as const,
                directWorkers: true as const,
                machineNotes: true as const,
                taskApprovals: true as const,
              },
            }
          : {}),
    }),
  });
});

export const layer = Layer.effect(
  PavraPlanning.PavraPlanning,
  Effect.map(PavraAssistant, (assistant) =>
    PavraPlanning.PavraPlanning.of({ run: assistant.plan }),
  ),
).pipe(
  Layer.provideMerge(Layer.effect(PavraAssistant, make)),
  Layer.provide(CommandReceipts.layer),
);
