import { msg } from "gt-i18n";
import { type MarkedText, markedTextEnglish } from "../errors/translatable.ts";
import { type EnvironmentId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import type { PavraMemorySnapshot } from "@t3tools/contracts/pavraMemory";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  EnvironmentRpcUnavailableError,
  type EnvironmentRpcInput,
  type EnvironmentRpcSuccess,
  request,
  requestGuarded,
} from "../rpc/client.ts";
import type { EnvironmentProject } from "./models.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcStreamCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import { createProject, deleteProject, updateProject } from "../operations/commands.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { createFileMetadataAtoms } from "./fileMetadata.ts";
import { normalizeProjectPathForComparison, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { applyWorkspaceFrame } from "@t3tools/shared/pavra/workspaceFrames";
import {
  isPavraExecutableIdeasSupported,
  isPavraGoalBookkeepingSupported,
  isPavraInteractiveSpacesSupported,
  isPavraProactiveOutreachSupported,
} from "../pavra/capabilities.ts";
import { isPavraTaskApprovalsSupported } from "../pavra/taskProgress.ts";
import { recordObservedMemoryRevision, resetObservedMemoryRevisions } from "../pavra/memory.ts";

export type {
  CreateProjectInput,
  DeleteProjectInput,
  UpdateProjectInput,
} from "../operations/commands.ts";

export type OptimisticProjectFile = {
  readonly data: ProjectReadFileResult;
} & (
  | {
      readonly saved: false;
      /**
       * Revisions of the texts a save may replace: what the person saw before the edit, and what a
       * save that got no answer may have left. Null is the person's decision to replace anything.
       */
      readonly replaces: ReadonlyArray<string> | null;
      /** The file has another text on disk, so only a save that the person decided on goes out. */
      readonly changedOnDisk: boolean;
    }
  | {
      readonly saved: true;
      /** Only this query's next successful answer can replace the saved contents. */
      readonly confirmingQuery: Atom.Atom<unknown>;
    }
);

export interface OptimisticProjectFileTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
}

function optimisticProjectFileKey(target: OptimisticProjectFileTarget): string {
  return JSON.stringify([target.environmentId, target.cwd, target.relativePath]);
}

function writtenFilePaths(
  input: EnvironmentRpcInput<typeof WS_METHODS.projectsWriteFile>,
  result: EnvironmentRpcSuccess<typeof WS_METHODS.projectsWriteFile>,
) {
  return new Set(
    [result.relativePath, input.relativePath].map((path) =>
      resolveWorkspaceFilePath(path, input.cwd),
    ),
  );
}

export class ScratchProjectNotLoadedError extends Schema.TaggedError<ScratchProjectNotLoadedError>()(
  "ScratchProjectNotLoadedError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg("The folder for threads without a project has not reached this device yet. Try again."),
    ];
  }
}

const FILE_CACHE_IDLE_TTL_MS = 5 * 60_000;

// Kept alive so a swept node does not reset the count and fake a refresh. Only directories a
// diff preview has read are ever created.
const fileWriteRevisions = Atom.family((_key: string) => Atom.make(0).pipe(Atom.keepAlive));
export const projectFileWriteRevision = (environmentId: EnvironmentId, cwd: string) =>
  fileWriteRevisions(JSON.stringify([environmentId, normalizeProjectPathForComparison(cwd)]));

export function createProjectEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | SecureRandom.SecureRandom | R, E>,
  options: {
    readonly projectAtom: (ref: ScopedProjectRef) => Atom.Atom<EnvironmentProject | null>;
    readonly serverConfigValueAtom?: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<ServerConfig | null>;
  },
) {
  const requireCapability = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    check: (config: ServerConfig) => boolean,
    reason: string,
  ): Effect.Effect<void, EnvironmentRpcUnavailableError> => {
    if (!options.serverConfigValueAtom) return Effect.void;
    const liveConfig = registry.get(options.serverConfigValueAtom(environmentId));
    if (liveConfig !== null && !check(liveConfig)) {
      return Effect.fail(
        new EnvironmentRpcUnavailableError({
          environmentId,
          message: reason,
        }),
      );
    }
    return Effect.void;
  };
  const MUSE_JOURNAL_ACTIONS = new Set([
    "visitFeed",
    "feedReaction",
    "deleteFeedItem",
    "reorderFeed",
    "ideaFeedback",
    "activateIdea",
    "resetIdeas",
  ]);
  const MUSE_WORKSPACE_ACTIONS = new Set([
    "pinChat",
    "reorderPinnedChats",
    "deleteChat",
    "setGoalMeta",
  ]);
  const MUSE_MEMORY_ACTIONS = new Set([
    "listIdentityFiles",
    "readIdentityFile",
    "saveIdentityFile",
    "listLibraryFiles",
    "readLibraryFile",
    "writeLibraryFile",
    "mkdirLibrary",
    "renameLibraryFile",
    "deleteLibraryFile",
    "reindexMemory",
    "searchChats",
    "exportSpaceHtml",
  ]);
  const fileMetadata = createFileMetadataAtoms(runtime);
  const projectScheduler = createAtomCommandScheduler();
  const pavraWorkspace = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:pavra:workspace",
    tag: WS_METHODS.pavraSubscribeWorkspace,
    idleTtlMs: 0,
    transform: (stream) =>
      stream.pipe(
        Stream.mapAccumEffect(
          (): PavraWorkspace | null => null,
          (previous, frame) => {
            const next = applyWorkspaceFrame(previous, frame);
            return next
              ? Effect.succeed([next, [next]] as const)
              : Effect.fail(
                  new OrchestrationDispatchCommandError({
                    message: "Personal workspace updates are out of sync. Reopen the conversation.",
                  }),
                );
          },
        ),
      ),
  });
  const pavraRoutines = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:pavra:routines",
    tag: WS_METHODS.pavraSubscribeRoutines,
    idleTtlMs: 0,
  });
  const pavraJournal = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:pavra:journal",
    tag: WS_METHODS.pavraSubscribeJournal,
    idleTtlMs: 0,
  });
  const pavraGoalBookkeeping = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:pavra:goal-bookkeeping",
    tag: WS_METHODS.pavraSubscribeGoalBookkeeping,
    idleTtlMs: 0,
  });
  const pavraMemory = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:pavra:memory",
    tag: WS_METHODS.pavraSubscribeMemory,
    idleTtlMs: 0,
    // Clear cached memory snapshots immediately when transport disconnects or switches sessions
    // so private overlays (Explain, Version Preview, Forget Preview) and Restore never linger.
    transform: (stream) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const trackMemoryStream = <E, R>(source: Stream.Stream<PavraMemorySnapshot, E, R>) =>
            Stream.suspend(() => {
              let activeScope: string | null = null;
              return Stream.map(source, (snapshot): PavraMemorySnapshot | null => {
                const scopeKey = `${snapshot.threadId}\0${snapshot.bindingId}`;
                if (activeScope !== scopeKey) {
                  activeScope = scopeKey;
                  resetObservedMemoryRevisions(snapshot.threadId, snapshot.bindingId);
                }
                recordObservedMemoryRevision(
                  snapshot.threadId,
                  snapshot.bindingId,
                  snapshot.revision,
                );
                return snapshot;
              });
            });
          return SubscriptionRef.changes(supervisor.session).pipe(
            Stream.changesWith(
              (previous, next) => Option.getOrNull(previous) === Option.getOrNull(next),
            ),
            Stream.zipWithIndex,
            Stream.switchMap(([sessionOption, index]) =>
              Option.match(sessionOption, {
                onNone: () => Stream.make(null as PavraMemorySnapshot | null),
                onSome: () =>
                  index === 0
                    ? trackMemoryStream(stream)
                    : Stream.concat(
                        Stream.make(null as PavraMemorySnapshot | null),
                        trackMemoryStream(stream),
                      ),
              }),
            ),
          );
        }),
      ),
  });
  const pavraSpacePage = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:pavra:space-page",
    tag: WS_METHODS.pavraSubscribeSpacePage,
    idleTtlMs: 0,
  });
  const pavraSpaceApp = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:pavra:space-app",
    tag: WS_METHODS.pavraSubscribeSpaceApp,
    idleTtlMs: 0,
  });
  const pavraSpaceProposals = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:pavra:space-proposals",
    tag: WS_METHODS.pavraSubscribeSpaceProposals,
    idleTtlMs: 0,
  });
  const pavraTasks = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:pavra:tasks",
    tag: WS_METHODS.pavraSubscribeTasks,
    idleTtlMs: 0,
  });
  const pavraTaskDetails = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:pavra:task-details",
    tag: WS_METHODS.pavraTaskDetails,
  });
  const pavraWorkOverview = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:pavra:work-overview",
    tag: WS_METHODS.pavraWorkOverview,
  });
  const workOverview = Atom.family((key: string) => {
    const [environmentId, threadId, beforeTaskId] = JSON.parse(key) as [
      EnvironmentId,
      ThreadId,
      string | null,
    ];
    return Atom.make((get) =>
      pavraWorkOverview
        .run(get.registry, {
          environmentId,
          input: { threadId, ...(beforeTaskId && { beforeTaskId }) },
        })
        .pipe(
          Effect.filterOrFail(
            (value) => value.threadId === threadId,
            () =>
              new OrchestrationDispatchCommandError({
                message: "The active conversation changed.",
              }),
          ),
        ),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel("environment-data:pavra:machine-reports"));
  });
  const closedTask = Atom.make(AsyncResult.initial<never, never>());
  const taskDetails = Atom.family((key: string) => {
    const [environmentId, threadId, taskId] = JSON.parse(key) as [
      EnvironmentId,
      ThreadId,
      string,
      string,
      string | null,
    ];
    return Atom.make((get) =>
      pavraTaskDetails
        .run(get.registry, { environmentId, input: { threadId, taskId } })
        .pipe(Effect.map((value) => (value.id === taskId ? value : null))),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel("environment-data:pavra:open-task"));
  });
  const fileScheduler = createAtomCommandScheduler();
  const optimisticFileFamily = Atom.family((key: string) =>
    Atom.make<OptimisticProjectFile | null>(null).pipe(
      // A saved overlay outlives a closed preview as long as the stale read it covers.
      Atom.setIdleTTL(FILE_CACHE_IDLE_TTL_MS),
      Atom.withLabel(`environment-data:projects:optimistic-file:${key}`),
    ),
  );
  const readFile = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:projects:read-file",
    tag: WS_METHODS.projectsReadFile,
    // A file can change outside this client, so reopening it reads it again. The idle TTL only
    // keeps the last contents on screen while that read runs.
    staleTimeMs: 0,
    idleTtlMs: FILE_CACHE_IDLE_TTL_MS,
    onAnswer: (target, _value, registry): Effect.Effect<void> =>
      Effect.sync(() => {
        const atom = optimisticFileFamily(
          optimisticProjectFileKey({ environmentId: target.environmentId, ...target.input }),
        );
        const overlay = registry.get(atom);
        if (overlay?.saved && overlay.confirmingQuery === readFile(target))
          registry.set(atom, null);
      }),
    execute: (input) =>
      fileMetadata.seedAfterRead(request(WS_METHODS.projectsReadFile, input), (result, isCurrent) =>
        result.exists === false
          ? Effect.void
          : fileMetadata.rememberFile(input.cwd, result, isCurrent),
      ),
  });
  const projectConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId, input }: { environmentId: string; input: { projectId: string } }) =>
      JSON.stringify([environmentId, input.projectId]),
  };
  return {
    fileMetadata: fileMetadata.metadata,
    fileMetadataThread: fileMetadata.retainThread,
    invalidateFileMetadata: createEnvironmentCommand(runtime, {
      label: "environment-data:filesystem:invalidate-metadata",
      execute: (input: { paths: ReadonlyArray<string> }, registry, environmentId) =>
        Effect.forEach([...new Set(input.paths)], (path) =>
          fileMetadata
            .invalidate(path)
            .pipe(
              Effect.tap(() =>
                Effect.sync(() => fileMetadata.refreshPath(environmentId, path, registry)),
              ),
            ),
        ),
    }),
    searchEntries: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:projects:search-entries",
      tag: WS_METHODS.projectsSearchEntries,
      staleTimeMs: 15_000,
      execute: (input) =>
        fileMetadata.seedAfterRead(
          request(WS_METHODS.projectsSearchEntries, input),
          (result, isCurrent) => fileMetadata.rememberEntries(input.cwd, result.entries, isCurrent),
        ),
    }),
    listEntries: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:projects:list-entries",
      tag: WS_METHODS.projectsListEntries,
      staleTimeMs: 30_000,
      idleTtlMs: 5 * 60_000,
      execute: (input) =>
        fileMetadata.seedAfterRead(
          request(WS_METHODS.projectsListEntries, input),
          (result, isCurrent) => fileMetadata.rememberEntries(input.cwd, result.entries, isCurrent),
        ),
    }),
    listIgnoredFiles: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:projects:list-ignored-files",
      tag: WS_METHODS.projectsListIgnoredFiles,
      staleTimeMs: 15_000,
    }),
    readFile,
    optimisticFile: (target: OptimisticProjectFileTarget) =>
      optimisticFileFamily(optimisticProjectFileKey(target)),
    create: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:project:create",
      execute: createProject,
      scheduler: projectScheduler,
      concurrency: projectConcurrency,
    }),
    update: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:project:update",
      execute: updateProject,
      scheduler: projectScheduler,
      concurrency: projectConcurrency,
    }),
    delete: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:project:delete",
      execute: deleteProject,
      scheduler: projectScheduler,
      concurrency: projectConcurrency,
    }),
    // Finds or creates the environment's Scratch project and resolves once the
    // project is in the client store, since drafts key off its stored path.
    openScratch: createEnvironmentCommand(runtime, {
      label: "environment-data:projects:open-scratch",
      execute: (
        input: EnvironmentRpcInput<typeof WS_METHODS.projectsEnsureScratch>,
        registry,
        environmentId,
      ) =>
        request(WS_METHODS.projectsEnsureScratch, input).pipe(
          Effect.flatMap(({ projectId }) =>
            AtomRegistry.toStream(registry, options.projectAtom({ environmentId, projectId })).pipe(
              Stream.filter(Predicate.isNotNull),
              Stream.runHead,
              Effect.timeoutOption("10 seconds"),
              Effect.map(Option.flatten),
              Effect.flatMap(
                Option.match({
                  onSome: Effect.succeed,
                  onNone: () => Effect.fail(new ScratchProjectNotLoadedError({ projectId })),
                }),
              ),
            ),
          ),
        ),
      scheduler: projectScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    pavraAssistant: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:assistant",
      tag: WS_METHODS.pavraAssistant,
      scheduler: projectScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    pavraWorkspaceAtom: ({ environmentId, threadId }: ScopedThreadRef) =>
      pavraWorkspace({ environmentId, input: { threadId, incremental: true } }),
    pavraUpdateWorkspace: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:update-workspace",
      tag: WS_METHODS.pavraUpdateWorkspace,
      scheduler: projectScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          input.change.action === "markChatSeen" ? `${environmentId}:pavra-seen` : environmentId,
      },
      execute: (input, registry, environmentId) =>
        (MUSE_WORKSPACE_ACTIONS.has(input.change.action)
          ? requireCapability(
              registry,
              environmentId,
              (config) => config.pavraMuse === true,
              "Muse workspace capability is unavailable.",
            )
          : Effect.void
        ).pipe(Effect.andThen(() => requestGuarded(WS_METHODS.pavraUpdateWorkspace, input))),
    }),
    pavraRoutinesAtom: ({ environmentId, threadId }: ScopedThreadRef) =>
      pavraRoutines({ environmentId, input: { threadId } }),
    pavraUpdateRoutine: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:update-routine",
      tag: WS_METHODS.pavraUpdateRoutine,
    }),
    pavraDispatchTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:dispatch-task",
      tag: WS_METHODS.pavraDispatchTask,
    }),
    pavraAuthorizeDelivery: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:authorize-delivery",
      tag: WS_METHODS.pavraAuthorizeDelivery,
    }),
    pavraReadMemberDelivery: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:read-member-delivery",
      tag: WS_METHODS.pavraReadMemberDelivery,
    }),
    pavraFetchDelivery: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:fetch-delivery",
      tag: WS_METHODS.pavraFetchDelivery,
    }),
    pavraGoalBookkeepingAtom: ({ environmentId, threadId }: ScopedThreadRef) =>
      pavraGoalBookkeeping({ environmentId, input: { threadId } }),
    pavraStudyGoalNow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:study-goal-now",
      tag: WS_METHODS.pavraStudyGoalNow,
      scheduler: projectScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => `${environmentId}:pavra-study:${input.goalId}`,
      },
      execute: (input, registry, environmentId) =>
        requireCapability(
          registry,
          environmentId,
          (config) => isPavraGoalBookkeepingSupported(config),
          "Goal bookkeeping capability is unavailable.",
        ).pipe(Effect.andThen(() => requestGuarded(WS_METHODS.pavraStudyGoalNow, input))),
    }),
    pavraDecideGoalSuggestion: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:decide-goal-suggestion",
      tag: WS_METHODS.pavraDecideGoalSuggestion,
      scheduler: projectScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => `${environmentId}:pavra-sugg:${input.suggestionId}`,
      },
      execute: (input, registry, environmentId) =>
        requireCapability(
          registry,
          environmentId,
          (config) => isPavraGoalBookkeepingSupported(config),
          "Goal bookkeeping capability is unavailable.",
        ).pipe(Effect.andThen(() => requestGuarded(WS_METHODS.pavraDecideGoalSuggestion, input))),
    }),
    pavraJournalAtom: ({ environmentId, threadId }: ScopedThreadRef) =>
      pavraJournal({ environmentId, input: { threadId } }),
    pavraUpdateJournal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:update-journal",
      tag: WS_METHODS.pavraUpdateJournal,
      scheduler: projectScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          input.change.action === "executeIdea"
            ? `${environmentId}:pavra-exec:${input.change.itemId}`
            : input.change.action === "activateIdea"
              ? `${environmentId}:pavra-activate`
              : input.change.action === "visitFeed"
                ? `${environmentId}:pavra-visit`
                : environmentId,
      },
      execute: (input, registry, environmentId) =>
        (input.change.action === "executeIdea"
          ? requireCapability(
              registry,
              environmentId,
              (config) => isPavraExecutableIdeasSupported(config) && config.pavraJournal === true,
              "Executable ideas capability is unavailable.",
            )
          : input.change.action === "checkHeartbeatNow"
            ? requireCapability(
                registry,
                environmentId,
                (config) =>
                  isPavraProactiveOutreachSupported(config) && config.pavraJournal === true,
                "Proactive heartbeat capability is unavailable.",
              )
            : MUSE_JOURNAL_ACTIONS.has(input.change.action)
              ? requireCapability(
                  registry,
                  environmentId,
                  (config) => config.pavraMuse === true && config.pavraJournal === true,
                  "Muse journal capability is unavailable.",
                )
              : requireCapability(
                  registry,
                  environmentId,
                  (config) => config.pavraJournal === true,
                  "Journal capability is unavailable.",
                )
        ).pipe(Effect.andThen(() => requestGuarded(WS_METHODS.pavraUpdateJournal, input))),
    }),
    pavraMemoryAtom: ({ environmentId, threadId }: ScopedThreadRef) =>
      pavraMemory({ environmentId, input: { threadId } }),
    pavraMemoryCommand: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:memory-command",
      tag: WS_METHODS.pavraMemoryCommand,
      scheduler: projectScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          input.action === "setPaused"
            ? `${environmentId}:pause`
            : input.action === "testRetrievalAdapter"
              ? `${environmentId}:retrieval-test`
              : environmentId,
      },
      execute: (input, registry, environmentId) =>
        (MUSE_MEMORY_ACTIONS.has(input.action)
          ? requireCapability(
              registry,
              environmentId,
              (config) => config.pavraMuse === true && config.pavraMemory === true,
              "Muse memory capability is unavailable.",
            )
          : requireCapability(
              registry,
              environmentId,
              (config) => config.pavraMemory === true,
              "Memory capability is unavailable.",
            )
        ).pipe(Effect.andThen(() => requestGuarded(WS_METHODS.pavraMemoryCommand, input))),
    }),
    pavraSpacePageAtom: ({ environmentId, threadId }: ScopedThreadRef, spaceId: string) =>
      pavraSpacePage({ environmentId, input: { threadId, spaceId } }),
    pavraUpdateSpacePage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:update-space-page",
      tag: WS_METHODS.pavraUpdateSpacePage,
      scheduler: projectScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    pavraSpaceAppAtom: ({ environmentId, threadId }: ScopedThreadRef, spaceId: string) =>
      pavraSpaceApp({ environmentId, input: { threadId, spaceId } }),
    pavraUpdateSpaceApp: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:update-space-app",
      tag: WS_METHODS.pavraUpdateSpaceApp,
      scheduler: projectScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => `${environmentId}:pavra-space-app:${input.spaceId}`,
      },
      execute: (input, registry, environmentId) =>
        requireCapability(
          registry,
          environmentId,
          (config) => isPavraInteractiveSpacesSupported(config),
          "Interactive Spaces capability is unavailable.",
        ).pipe(Effect.andThen(() => requestGuarded(WS_METHODS.pavraUpdateSpaceApp, input))),
    }),
    pavraGetSpaceContext: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:get-space-context",
      tag: WS_METHODS.pavraGetSpaceContext,
      execute: (input, registry, environmentId) =>
        requireCapability(
          registry,
          environmentId,
          (config) => isPavraInteractiveSpacesSupported(config),
          "Interactive Spaces capability is unavailable.",
        ).pipe(Effect.andThen(() => requestGuarded(WS_METHODS.pavraGetSpaceContext, input))),
    }),
    pavraSpaceProposalsAtom: ({ environmentId, threadId }: ScopedThreadRef) =>
      pavraSpaceProposals({ environmentId, input: { threadId } }),
    pavraBuildSpaceProposal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:build-space-proposal",
      tag: WS_METHODS.pavraBuildSpaceProposal,
      scheduler: projectScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          `${environmentId}:pavra-space-proposal:${input.proposalId}`,
      },
      execute: (input, registry, environmentId) =>
        requireCapability(
          registry,
          environmentId,
          (config) => isPavraInteractiveSpacesSupported(config),
          "Interactive Spaces capability is unavailable.",
        ).pipe(Effect.andThen(() => requestGuarded(WS_METHODS.pavraBuildSpaceProposal, input))),
    }),
    pavraDismissSpaceProposal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:dismiss-space-proposal",
      tag: WS_METHODS.pavraDismissSpaceProposal,
      scheduler: projectScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          `${environmentId}:pavra-space-proposal:${input.proposalId}`,
      },
      execute: (input, registry, environmentId) =>
        requireCapability(
          registry,
          environmentId,
          (config) => isPavraInteractiveSpacesSupported(config),
          "Interactive Spaces capability is unavailable.",
        ).pipe(Effect.andThen(() => requestGuarded(WS_METHODS.pavraDismissSpaceProposal, input))),
    }),
    pavraTasksAtom: ({ environmentId, threadId }: ScopedThreadRef) =>
      pavraTasks({ environmentId, input: { threadId } }),
    pavraTaskDetails,
    pavraWorkOverview,
    pavraMachineNotes: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:machine-notes",
      tag: WS_METHODS.pavraMachineNotes,
      scheduler: projectScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.machineId]),
      },
    }),
    pavraWorkOverviewAtom: ({ environmentId, threadId }: ScopedThreadRef, beforeTaskId?: string) =>
      workOverview(JSON.stringify([environmentId, threadId, beforeTaskId ?? null])),
    // A new status must not reuse an earlier report, even during a slow read on another device.
    pavraTaskDetailsAtom: (
      { environmentId, threadId }: ScopedThreadRef,
      task: Pick<PavraTaskSummary, "id" | "status" | "updatedAt"> | string | null,
    ) =>
      task === null
        ? closedTask
        : taskDetails(
            JSON.stringify(
              typeof task === "string"
                ? [environmentId, threadId, task, "source", null]
                : [environmentId, threadId, task.id, task.status, task.updatedAt],
            ),
          ),
    pavraCancelTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:cancel-task",
      tag: WS_METHODS.pavraCancelTask,
      scheduler: projectScheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.taskId]),
      },
    }),
    pavraRespondTaskRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:respond-task-request",
      tag: WS_METHODS.pavraRespondTaskRequest,
      scheduler: projectScheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.taskId, input.requestId]),
      },
      execute: (input, registry, environmentId) =>
        requireCapability(
          registry,
          environmentId,
          (config) => isPavraTaskApprovalsSupported(config),
          "Task approvals capability is unavailable.",
        ).pipe(Effect.andThen(() => requestGuarded(WS_METHODS.pavraRespondTaskRequest, input))),
    }),
    pavraFamilyAdmin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:family-admin",
      tag: WS_METHODS.pavraFamilyAdmin,
      scheduler: projectScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => `pavra-family:${environmentId}` },
    }),
    pavraFamilyChatCommand: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:family-chat-command",
      tag: WS_METHODS.pavraFamilyChatCommand,
    }),
    pavraFamilyChatSubscribe: createEnvironmentRpcStreamCommand(runtime, {
      label: "environment-data:pavra:family-chat-subscribe",
      tag: WS_METHODS.pavraFamilyChatSubscribe,
    }),
    pavraFamilyGatewayAdmin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:family-gateway-admin",
      tag: WS_METHODS.pavraFamilyGatewayAdmin,
      scheduler: projectScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId }) => `pavra-family-gateway:${environmentId}`,
      },
    }),
    pavraFamilyGatewayLocal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pavra:family-gateway-local",
      tag: WS_METHODS.pavraFamilyGatewayLocal,
      scheduler: projectScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId }) => `pavra-family-gateway-local:${environmentId}`,
      },
    }),
    createNew: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:create-new",
      tag: WS_METHODS.projectsCreateNew,
      scheduler: projectScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    moveThreadWorkspace: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:threads:move-workspace",
      tag: WS_METHODS.threadsMoveWorkspace,
      scheduler: projectScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => `${environmentId}:${input.threadId}`,
      },
    }),
    createFromThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:create-from-thread",
      tag: WS_METHODS.projectsCreateFromThread,
      scheduler: projectScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    writeFile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:write-file",
      tag: WS_METHODS.projectsWriteFile,
      scheduler: fileScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.cwd, input.relativePath]),
      },
      execute: (input) =>
        requestGuarded(WS_METHODS.projectsWriteFile, input).pipe(
          Effect.tap((result) =>
            Effect.forEach(writtenFilePaths(input, result), fileMetadata.invalidate),
          ),
        ),
      onSuccess: ({ environmentId, input }, registry, result) =>
        Effect.sync(() => {
          // A diff can be rooted at a nested repository inside the editor's workspace.
          let directory = input.cwd;
          for (const segment of result.relativePath.split("/")) {
            const revision = projectFileWriteRevision(environmentId, directory);
            if (registry.getNodes().has(revision)) registry.update(revision, (count) => count + 1);
            directory = resolveWorkspaceFilePath(segment, directory);
          }
          for (const path of writtenFilePaths(input, result))
            fileMetadata.refreshPath(environmentId, path, registry);
        }),
    }),
  };
}
