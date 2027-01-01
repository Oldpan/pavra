import {
  CommandId,
  MessageId,
  type IsoDateTime,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PAVRA_SPACE_APP_LINKED_GOALS_MAX,
  PavraBuildSpaceProposalInput,
  PavraDismissSpaceProposalInput,
  PavraGetSpaceContextInput,
  PavraSpaceAppSnapshot,
  PavraSpaceAppUpdate,
  PavraSpaceHostContext,
  type PavraSpaceHostGoal,
  type PavraSpaceHostTask,
  type PavraSpaceKind,
  type PavraSpaceProposal,
  PavraSpaceProposalsSnapshot,
} from "@t3tools/contracts/pavraSpace";
import {
  sanitizeInteractiveSpaceHtml,
  validateInteractiveSpaceHtml,
} from "@t3tools/shared/pavra/interactiveSpace";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { isAssistantFileError, isMissingFileError, type Binding } from "./assistantHome.ts";
import {
  assistantWorkspaceStore,
  sideChatThreadId,
  type StoredWorkspace,
} from "./assistantWorkspace.ts";
import { chatPinStore, type StoredChatPins } from "./chatPinStore.ts";
import { goalMetaStore } from "./goalMetaStore.ts";
import { completedExchanges } from "./journalDigest.ts";
import {
  editorChat,
  editorId,
  pageFile,
  pageForEditor,
  pageView,
  type Space,
} from "./journalStore.ts";
import {
  fingerprintSourceHandle,
  htmlMatchesSecretOrExclusion,
  redactMemorySecrets,
  sha256Hex,
  textMatchesExclusionLookupChunked,
  type ExclusionLookup,
} from "./memoryRedaction.ts";
import {
  buildExclusionLookup,
  memoryVersionStore,
  mergeExclusionLookups,
  readMemoryPaused,
  type MemoryExclusionsStore,
} from "./memoryVersioning.ts";
import {
  onSideChatRetired,
  onSpaceAppsStoreChanged,
  onSpaceProposalsStoreChanged,
  onSpaceStateStoreChanged,
} from "./memoryWriteCoordinator.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import { PavraBackgroundRunner } from "./PavraBackgroundRunner.ts";
import { PavraJournalService } from "./PavraJournalService.ts";
import { appProposal, spaceAppsStore, type StoredSpaceAppRecord } from "./spaceAppsStore.ts";
import { spaceProposalsStore } from "./spaceProposalsStore.ts";
import { spaceStateStore } from "./spaceStateStore.ts";
import { pruneCoordinatorLocalTasks, taskKey, taskLedger } from "./taskLedger.ts";
import { summarizeTaskTitle } from "./taskProgress.ts";

export interface PavraSpaceMcpInput {
  readonly action: "list" | "propose" | "status";
  readonly requestId?: string | undefined;
  readonly proposalId?: string | undefined;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly kind?: PavraSpaceKind | undefined;
  readonly planPrompt?: string | undefined;
  readonly linkedGoalIds?: readonly string[] | undefined;
}

export class PavraSpaceMcp extends Context.Service<
  PavraSpaceMcp,
  {
    readonly run: (
      callerThreadId: ThreadId,
      input: PavraSpaceMcpInput,
    ) => Effect.Effect<{ readonly message: string }, OrchestratorMcpFailure>;
  }
>()("t3/pavra/PavraSpaceService/PavraSpaceMcp") {}

type Failure = OrchestrationDispatchCommandError;

export class PavraSpaceService extends Context.Service<
  PavraSpaceService,
  {
    readonly subscribeApp: (
      threadId: ThreadId,
      spaceId: string,
    ) => Stream.Stream<PavraSpaceAppSnapshot, Failure>;
    readonly updateApp: (
      input: PavraSpaceAppUpdate,
    ) => Effect.Effect<PavraSpaceAppSnapshot, Failure>;
    readonly getContext: (
      input: PavraGetSpaceContextInput,
    ) => Effect.Effect<PavraSpaceHostContext, Failure>;
    readonly subscribeProposals: (
      threadId: ThreadId,
    ) => Stream.Stream<PavraSpaceProposalsSnapshot, Failure>;
    readonly buildProposal: (
      input: PavraBuildSpaceProposalInput,
      options?: { readonly nowMs?: number; readonly staleBuildingMs?: number },
    ) => Effect.Effect<PavraSpaceProposal, Failure>;
    readonly dismissProposal: (
      input: PavraDismissSpaceProposalInput,
    ) => Effect.Effect<PavraSpaceProposal, Failure>;
    readonly runMcp: (
      callerThreadId: ThreadId,
      input: PavraSpaceMcpInput,
    ) => Effect.Effect<{ readonly message: string }, OrchestratorMcpFailure>;
    readonly notifyChanged: Effect.Effect<void>;
  }
>()("t3/pavra/PavraSpaceService") {}

const failed = (message: string) => new OrchestrationDispatchCommandError({ message });
const conflict = () =>
  new OrchestrationDispatchCommandError({
    message: "The space app changed on another device. Reload and try again.",
  });
const mcpDenied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const mcpBadRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const mcpError = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

const decodeUpdateApp = Schema.decodeUnknownEffect(PavraSpaceAppUpdate);
const decodeGetContext = Schema.decodeUnknownEffect(PavraGetSpaceContextInput);
const decodeBuildProposal = Schema.decodeUnknownEffect(PavraBuildSpaceProposalInput);
const decodeDismissProposal = Schema.decodeUnknownEffect(PavraDismissSpaceProposalInput);
const sameAppSnapshot = Schema.toEquivalence(PavraSpaceAppSnapshot);
const sameProposalsSnapshot = Schema.toEquivalence(PavraSpaceProposalsSnapshot);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const GeneratedSpaceAppSchema = Schema.Struct({
  html: Schema.String.check(Schema.isMinLength(16)),
  summary: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(280))),
});
const decodeGeneratedSpaceApp = Schema.decodeUnknownOption(GeneratedSpaceAppSchema);

function deterministicUuid(seed: string): string {
  const hash = sha256Hex(seed);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function extractExitErrorMessage(exit: Exit.Exit<unknown, unknown>): string {
  if (!Exit.isFailure(exit)) return "Space build failed.";
  for (const reason of exit.cause.reasons) {
    if (reason._tag === "Fail") {
      const err = reason.error;
      if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
        const msg = err.message.trim();
        if (msg) return msg;
      }
    }
  }
  for (const reason of exit.cause.reasons) {
    if (reason._tag === "Interrupt") {
      return "Space build was interrupted.";
    }
  }
  for (const reason of exit.cause.reasons) {
    if (reason._tag === "Die") {
      const defect = reason.defect;
      if (
        defect &&
        typeof defect === "object" &&
        "message" in defect &&
        typeof defect.message === "string"
      ) {
        const msg = defect.message.trim();
        if (msg) return msg;
      }
      return "Space build failed unexpectedly.";
    }
  }
  return "Space build failed.";
}

function isSpaceEditorThreadForAnySpace(
  binding: Binding,
  workspace: StoredWorkspace,
  threadId: ThreadId,
): boolean {
  if (pageForEditor(binding, workspace, threadId) !== undefined) return true;
  for (const space of workspace.spaces) {
    if (sideChatThreadId(editorId(binding, space)).toLowerCase() === threadId.toLowerCase()) {
      return true;
    }
  }
  return false;
}

function inactiveSideChatSet(
  binding: Binding,
  workspace: StoredWorkspace,
  pinState: StoredChatPins,
): ReadonlySet<ThreadId> {
  const inactive = new Set<ThreadId>();
  for (const tid of pinState.deletedThreadIds) {
    if (tid !== binding.threadId) inactive.add(tid);
  }
  for (const chat of workspace.chats) {
    if (chat.archived && chat.threadId !== binding.threadId) {
      inactive.add(chat.threadId);
    }
  }
  return inactive;
}

function isOriginThreadActive(
  binding: Binding,
  workspace: StoredWorkspace,
  pinState: StoredChatPins,
  originThreadId: ThreadId,
): boolean {
  if (originThreadId === binding.threadId) return true;
  if (pinState.deletedThreadIds.includes(originThreadId)) return false;
  const chat = workspace.chats.find((c) => c.threadId === originThreadId);
  return chat !== undefined && !chat.archived;
}

function isProposalExcluded(
  proposal: Pick<
    PavraSpaceProposal,
    | "proposalId"
    | "originThreadId"
    | "title"
    | "description"
    | "planPrompt"
    | "linkedGoalIds"
    | "error"
  >,
  binding: Binding,
  exclusionsStore: MemoryExclusionsStore,
): boolean {
  let lookup = buildExclusionLookup(exclusionsStore, binding.threadId);
  if (proposal.originThreadId !== binding.threadId) {
    lookup = mergeExclusionLookups(
      lookup,
      buildExclusionLookup(exclusionsStore, proposal.originThreadId),
    );
  }
  const handles = [
    `space_proposal:${proposal.proposalId}`,
    ...(proposal.linkedGoalIds ?? []).map((gid) => `goal:${gid}`),
  ];
  if (handles.some((h) => lookup.sourceHandleHashes.has(fingerprintSourceHandle(h)))) {
    return true;
  }
  const texts = [proposal.title, proposal.description, proposal.planPrompt, proposal.error];
  for (const raw of texts) {
    if (!raw) continue;
    if (textMatchesExclusionLookupChunked(raw, lookup)) return true;
    const redacted = redactMemorySecrets(raw).text;
    if (redacted && textMatchesExclusionLookupChunked(redacted, lookup)) return true;
  }
  return false;
}

const make = Effect.gen(function* () {
  const { stateDir, secretsDir } = yield* ServerConfig;
  const assistant = yield* PavraAssistant;
  const threads = yield* ThreadManagementService;
  const journalOpt = yield* Effect.serviceOption(PavraJournalService);
  const runnerOpt = yield* Effect.serviceOption(PavraBackgroundRunner);

  const wsStore = assistantWorkspaceStore(stateDir);
  const pinStore = chatPinStore(stateDir);
  const metaStore = goalMetaStore(stateDir);
  const memStore = memoryVersionStore(stateDir);
  const appsStore = spaceAppsStore(stateDir);
  const stateStore = spaceStateStore(stateDir);
  const proposalsStore = spaceProposalsStore(stateDir);

  const changed = yield* PubSub.sliding<void>(16);
  const notifyChanged = PubSub.publish(changed, undefined).pipe(Effect.asVoid);

  const makeStoreSignalStream = (register: (cb: () => void) => () => void): Stream.Stream<void> =>
    Stream.callback<void>(
      (queue) =>
        Effect.acquireRelease(
          Effect.sync(() =>
            register(() => {
              Queue.offerUnsafe(queue, undefined);
            }),
          ),
          (unsubscribe) => Effect.sync(unsubscribe),
        ),
      { bufferSize: 1, strategy: "sliding" },
    );

  const externalAppsChanges = makeStoreSignalStream((cb) => onSpaceAppsStoreChanged(stateDir, cb));
  const externalStateChanges = makeStoreSignalStream((cb) =>
    onSpaceStateStoreChanged(stateDir, cb),
  );
  const externalProposalsChanges = makeStoreSignalStream((cb) =>
    onSpaceProposalsStoreChanged(stateDir, cb),
  );
  const externalRetiredChanges = makeStoreSignalStream((cb) =>
    onSideChatRetired(stateDir, () => cb()),
  );

  const wake = Stream.unwrap(
    Effect.gen(function* () {
      const sub = yield* PubSub.subscribe(changed);
      const streams: Stream.Stream<void>[] = [
        Stream.fromSubscription(sub),
        externalAppsChanges,
        externalStateChanges,
        externalProposalsChanges,
        externalRetiredChanges,
      ];
      return Stream.concat(
        Stream.make(undefined),
        Stream.mergeAll(streams, { concurrency: streams.length }),
      );
    }),
  );

  const tryFiles = <A>(load: () => Promise<A>) =>
    Effect.tryPromise({
      try: load,
      catch: (cause) =>
        failed(
          isAssistantFileError(cause)
            ? cause.message
            : "Pavra could not access interactive space data.",
        ),
    });

  const requireCoordinatorPersonal = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (assistant.network?.role === "member") {
      return yield* failed("Interactive spaces are only available on the coordinator.");
    }
    return yield* assistant.resolvePersonalConversation(threadId);
  });

  const requireActiveNonEditorConversation = Effect.fnUntraced(function* (
    threadId: ThreadId,
    actionLabel: string,
  ) {
    const caller = yield* requireCoordinatorPersonal(threadId);
    const { binding } = caller;
    const [workspace, pinState] = yield* tryFiles(() =>
      Promise.all([wsStore.read(binding), pinStore.read(binding.id)]),
    );
    if (caller.archived) {
      return yield* failed(`Restore this conversation before ${actionLabel}.`);
    }
    if (threadId !== binding.threadId && pinState.deletedThreadIds.includes(threadId)) {
      return yield* failed(`Deleted conversations cannot ${actionLabel}.`);
    }
    if (
      threadId !== binding.threadId &&
      !isOriginThreadActive(binding, workspace, pinState, threadId)
    ) {
      return yield* failed(`Only active conversations can ${actionLabel}.`);
    }
    if (isSpaceEditorThreadForAnySpace(binding, workspace, threadId)) {
      return yield* failed(
        `Space editor conversations cannot directly ${actionLabel}. Open the Space from the main or side chat instead.`,
      );
    }
    return { caller, binding, workspace, pinState };
  });

  const buildHostContext = Effect.fnUntraced(function* (input: {
    readonly binding: Binding;
    readonly callerThreadId: ThreadId;
    readonly workspace: StoredWorkspace;
    readonly space?: Space;
    readonly appRecord?: StoredSpaceAppRecord;
    readonly spaceOverride?: {
      readonly id: string;
      readonly title: string;
      readonly kind: PavraSpaceKind;
      readonly version: number;
      readonly linkedGoalIds: readonly string[];
    };
  }): Effect.fn.Return<PavraSpaceHostContext, Failure> {
    const { binding, callerThreadId, workspace, space, appRecord, spaceOverride } = input;
    // Fail closed if exclusions, pin state, or memoryPaused are unreadable so forgotten
    // facts or archived/deleted side-chat goals/tasks can NEVER leak into Space host context.
    const [memoryPaused, exclusionsStore, pinState, goalMeta, pageData] = yield* tryFiles(() =>
      Promise.all([
        readMemoryPaused(stateDir, binding.id),
        memStore.readExclusions(binding.id),
        pinStore.read(binding.id),
        metaStore.read(binding.id, workspace.revision),
        space ? pageFile(stateDir, binding, space).read() : Promise.resolve(null),
      ]),
    );

    const spaceId = spaceOverride?.id ?? space?.id ?? "";
    const rawSpaceTitle = spaceOverride?.title ?? space?.title ?? "Space";
    const kind: PavraSpaceKind =
      spaceOverride?.kind ?? ((appRecord?.versions.length ?? 0) > 0 ? "interactive" : "markdown");
    const version =
      spaceOverride?.version ??
      (kind === "interactive"
        ? (appRecord?.versions[0]?.version ?? 0)
        : (pageData?.versions[0]?.version ?? 0));
    const safeSpaceTitle = redactMemorySecrets(rawSpaceTitle).text.trim().slice(0, 120) || "Space";
    const spaceInfo = {
      id: spaceId,
      title: safeSpaceTitle,
      kind,
      version,
    };

    if (memoryPaused) {
      return { space: spaceInfo, goals: [], tasks: [] };
    }

    const inactiveSideChats = inactiveSideChatSet(binding, workspace, pinState);
    const lookupCache = new Map<string, ExclusionLookup>();
    const lookupFor = (tid: ThreadId): ExclusionLookup => {
      let cached = lookupCache.get(tid);
      if (!cached) {
        cached = buildExclusionLookup(exclusionsStore, tid);
        lookupCache.set(tid, cached);
      }
      return cached;
    };
    const baseLookup =
      callerThreadId === binding.threadId
        ? lookupFor(binding.threadId)
        : mergeExclusionLookups(lookupFor(binding.threadId), lookupFor(callerThreadId));

    const metaByGoalId = new Map(
      (goalMeta?.entries ?? []).map((entry) => [entry.goalId, entry] as const),
    );
    const linkedSet = new Set(spaceOverride?.linkedGoalIds ?? appRecord?.linkedGoalIds ?? []);
    const checksByGoal = new Map<string, "onTrack" | "atRisk" | "behind">();
    for (const check of workspace.tracking?.checks ?? []) {
      if (!isOriginThreadActive(binding, workspace, pinState, check.threadId)) continue;
      if (!checksByGoal.has(check.goalId)) {
        checksByGoal.set(check.goalId, check.progress);
      }
    }

    const candidateGoals: Array<{ readonly priority: number; readonly goal: PavraSpaceHostGoal }> =
      [];
    for (const goal of workspace.goals) {
      if (goal.completed) continue;
      const metaStatus = metaByGoalId.get(goal.id)?.status;
      if (metaStatus === "paused" || metaStatus === "archived" || metaStatus === "completed") {
        continue;
      }
      if (
        goal.source?.kind === "message" &&
        !isOriginThreadActive(binding, workspace, pinState, goal.source.threadId)
      ) {
        continue;
      }
      if (
        goal.followUp &&
        !isOriginThreadActive(binding, workspace, pinState, goal.followUp.threadId)
      ) {
        continue;
      }

      let goalLookup = baseLookup;
      const handles = [`goal:${goal.id}`];
      if (goal.source?.kind === "message") {
        goalLookup = mergeExclusionLookups(goalLookup, lookupFor(goal.source.threadId));
        handles.push(
          `message:${goal.source.threadId}:${goal.source.messageId}`,
          `chat:${goal.source.threadId}:${goal.source.messageId}`,
        );
      } else if (goal.source?.kind === "task") {
        handles.push(`task:${goal.source.taskId}`);
      }
      if (goal.followUp) {
        goalLookup = mergeExclusionLookups(goalLookup, lookupFor(goal.followUp.threadId));
      }
      if (handles.some((h) => goalLookup.sourceHandleHashes.has(fingerprintSourceHandle(h)))) {
        continue;
      }
      if (
        textMatchesExclusionLookupChunked(goal.title, goalLookup) ||
        textMatchesExclusionLookupChunked(goal.detail, goalLookup)
      ) {
        continue;
      }
      const redactedTitle = redactMemorySecrets(goal.title).text.trim().slice(0, 120);
      if (!redactedTitle || textMatchesExclusionLookupChunked(redactedTitle, goalLookup)) continue;

      const latestProgress = checksByGoal.get(goal.id);
      const reminderDue =
        goal.followUp?.state === "due" && !inactiveSideChats.has(goal.followUp.threadId);
      const priority = linkedSet.has(goal.id) ? 0 : goal.spaceId === spaceId ? 1 : 2;
      candidateGoals.push({
        priority,
        goal: {
          id: goal.id,
          title: redactedTitle,
          completed: false,
          ...(latestProgress ? { progress: latestProgress } : {}),
          ...(reminderDue ? { reminderDue: true } : {}),
        },
      });
    }
    candidateGoals.sort((a, b) => a.priority - b.priority);
    const goals = candidateGoals.slice(0, 12).map((row) => row.goal);
    const selectedGoalIds = new Set(goals.map((g) => g.id));

    const tasks: PavraSpaceHostTask[] = [];
    if (assistant.network?.role === "coordinator") {
      const ledgerRes = yield* Effect.tryPromise({
        try: () => taskLedger(secretsDir, assistant.network!.id).read(),
        catch: (cause): "missing" | "failed" => (isMissingFileError(cause) ? "missing" : "failed"),
      }).pipe(Effect.result);
      if (Result.isSuccess(ledgerRes)) {
        const outbox = pruneCoordinatorLocalTasks(ledgerRes.success).outbox;
        const machineNames = new Map<string, string>([
          [assistant.network.id, assistant.network.name],
          ...assistant.network.members.map((m) => [m.id, m.name] as const),
        ]);
        const linkedTaskIds = new Set(
          (workspace.planning?.links ?? [])
            .filter(
              (link) =>
                selectedGoalIds.has(link.goalId) &&
                isOriginThreadActive(binding, workspace, pinState, link.threadId),
            )
            .map((link) => link.taskId),
        );
        const scoredTasks: Array<{ readonly priority: number; readonly task: PavraSpaceHostTask }> =
          [];
        for (const row of outbox) {
          // Reject archived, deleted, AND unlisted/orphaned retired threads.
          if (!isOriginThreadActive(binding, workspace, pinState, row.assistant)) continue;
          const isLinkedToSelectedGoal = linkedTaskIds.has(row.id);
          if (callerThreadId !== binding.threadId) {
            // Side Chat caller: strictly scoped to that Side Chat's own tasks.
            if (row.assistant !== callerThreadId) continue;
          } else {
            // Main Chat caller: only Main Chat tasks, or active side-chat tasks explicitly
            // linked to an active goal already included in `goals`.
            if (row.assistant !== binding.threadId && !isLinkedToSelectedGoal) continue;
          }
          const originLookup = mergeExclusionLookups(baseLookup, lookupFor(row.assistant));
          if (originLookup.sourceHandleHashes.has(fingerprintSourceHandle(`task:${row.id}`))) {
            continue;
          }
          if (
            textMatchesExclusionLookupChunked(row.text, originLookup) ||
            textMatchesExclusionLookupChunked(row.workerName, originLookup)
          ) {
            continue;
          }
          const safeTitle = summarizeTaskTitle(redactMemorySecrets(row.text).text)
            .trim()
            .slice(0, 120);
          if (!safeTitle || textMatchesExclusionLookupChunked(safeTitle, originLookup)) continue;
          const safeWorkerName =
            row.workerName && !textMatchesExclusionLookupChunked(row.workerName, originLookup)
              ? redactMemorySecrets(row.workerName).text.trim().slice(0, 64)
              : undefined;
          const machine = (machineNames.get(row.machineId) ?? row.machineId).slice(0, 120);
          scoredTasks.push({
            priority: isLinkedToSelectedGoal ? 0 : 1,
            task: {
              id: row.id,
              title: safeTitle,
              status: row.status.slice(0, 32),
              machine,
              ...(safeWorkerName ? { workerName: safeWorkerName } : {}),
              updatedAt: (row.updatedAt ?? null) as IsoDateTime | null,
            },
          });
        }
        scoredTasks.sort((a, b) => a.priority - b.priority);
        for (const entry of scoredTasks.slice(0, 12)) {
          tasks.push(entry.task);
        }
      }
    }

    return { space: spaceInfo, goals, tasks };
  });

  const buildAppSnapshot = Effect.fnUntraced(function* (
    threadId: ThreadId,
    spaceId: string,
    options?: { readonly scanEditor?: boolean },
  ): Effect.fn.Return<PavraSpaceAppSnapshot, Failure> {
    const { binding, workspace } = yield* requireActiveNonEditorConversation(
      threadId,
      "access this Space",
    );
    const space = workspace.spaces.find((row) => row.id === spaceId);
    if (!space) return yield* failed("Space not found.");
    const generation = space.generation ?? 0;
    let editor = editorChat(binding, workspace, space);
    if (editor) {
      const owner = yield* assistant
        .resolvePersonalConversation(editor.threadId)
        .pipe(Effect.option);
      if (Option.isNone(owner) || owner.value.binding.id !== binding.id) {
        editor = undefined;
      }
    }

    let appRecord = yield* tryFiles(() => appsStore.getSpace(binding.id, space.id, generation));
    let exclusionsStore: MemoryExclusionsStore | null = null;
    if (options?.scanEditor && editor && !editor.archived) {
      exclusionsStore = yield* tryFiles(() => memStore.readExclusions(binding.id));
      // Scope shared `space-apps` disk writes strictly to Main Chat + Space Editor exclusions so
      // a viewing Side Chat's private Forget exclusions can NEVER poison shared `lastResponse`!
      const sharedEditorLookup = mergeExclusionLookups(
        buildExclusionLookup(exclusionsStore, binding.threadId),
        buildExclusionLookup(exclusionsStore, editor.threadId),
      );
      const pageRes = yield* threads
        .getTimelinePage(editor.threadId, {
          view: "messages",
          limit: 32,
          beforePosition: Number.POSITIVE_INFINITY,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (pageRes) {
        const exchanges = completedExchanges(editor.threadId, pageRes.items, {
          allowSpaceProposalSeeds: true,
        });
        const latestAppReply = exchanges.findLast(
          ({ answer }) => appProposal(answer) !== null,
        )?.answer;
        if (latestAppReply) {
          const proposed = yield* tryFiles(() =>
            appsStore.proposeApp(binding.id, space.id, generation, latestAppReply, {
              exclusions: sharedEditorLookup,
            }),
          ).pipe(Effect.orElseSucceed(() => ({ changed: false, record: appRecord })));
          appRecord = proposed.record;
        }
      }
    }

    const stateEnvelope = yield* tryFiles(() => stateStore.readState(binding.id, space.id));
    const context = yield* buildHostContext({
      binding,
      callerThreadId: threadId,
      workspace,
      space,
      appRecord,
    });

    let visibleProposal =
      editor &&
      appRecord.proposal &&
      appRecord.lastResponse === taskKey(editor.threadId, appRecord.proposal.messageId)
        ? appRecord.proposal
        : null;
    // Project out proposals matching a viewing Side Chat's private Forget exclusions at read time
    // without mutating or poisoning the shared Space Editor proposal on disk.
    if (visibleProposal && threadId !== binding.threadId && threadId !== editor?.threadId) {
      const viewerExclusionsStore =
        exclusionsStore ?? (yield* tryFiles(() => memStore.readExclusions(binding.id)));
      const viewerLookup = buildExclusionLookup(viewerExclusionsStore, threadId);
      if (
        htmlMatchesSecretOrExclusion(visibleProposal.html, viewerLookup).matched ||
        textMatchesExclusionLookupChunked(visibleProposal.summary, viewerLookup)
      ) {
        visibleProposal = null;
      }
    }

    const revision = taskKey(
      "space-app",
      editorId(binding, space),
      String(appRecord.sequence),
      String(stateEnvelope.sequence),
      editor ? String(editor.archived) : "absent",
    );

    return {
      spaceId: space.id,
      revision,
      mode: appRecord.versions.length > 0 ? "interactive" : "markdown",
      editorThreadId: editor?.threadId ?? null,
      editorArchived: editor?.archived ?? false,
      proposal: visibleProposal,
      versions: appRecord.versions,
      linkedGoalIds: appRecord.linkedGoalIds,
      state: stateEnvelope.state,
      context,
    };
  });

  const subscribeApp = (threadId: ThreadId, spaceId: string) =>
    Stream.zipLatest(wake, assistant.subscribeWorkspace(threadId)).pipe(
      Stream.mapEffect(() => buildAppSnapshot(threadId, spaceId, { scanEditor: true })),
      Stream.changesWith(sameAppSnapshot),
    );

  const getContext = Effect.fn("PavraSpaceService.getContext")(function* (
    rawInput: PavraGetSpaceContextInput,
  ) {
    const input = yield* decodeGetContext(rawInput).pipe(
      Effect.mapError(() => failed("Invalid space context request.")),
    );
    const { binding, workspace } = yield* requireActiveNonEditorConversation(
      input.threadId,
      "read Space context",
    );
    const space = workspace.spaces.find((row) => row.id === input.spaceId);
    if (!space) return yield* failed("Space not found.");
    const appRecord = yield* tryFiles(() =>
      appsStore.getSpace(binding.id, space.id, space.generation ?? 0),
    );
    return yield* buildHostContext({
      binding,
      callerThreadId: input.threadId,
      workspace,
      space,
      appRecord,
    });
  });

  const updateApp = Effect.fn("PavraSpaceService.updateApp")(function* (
    rawInput: PavraSpaceAppUpdate,
  ) {
    const input = yield* decodeUpdateApp(rawInput).pipe(
      Effect.mapError(() => failed("Invalid interactive space update.")),
    );
    const { binding, workspace } = yield* requireActiveNonEditorConversation(
      input.threadId,
      "edit this Space",
    );
    const space = workspace.spaces.find((row) => row.id === input.spaceId);
    if (!space) return yield* failed("Space not found.");
    const generation = space.generation ?? 0;

    if (input.change.action !== "setState" && input.change.action !== "patchState") {
      if (input.revision !== undefined) {
        const current = yield* buildAppSnapshot(input.threadId, input.spaceId);
        if (current.revision !== input.revision) return yield* conflict();
      }
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;

    switch (input.change.action) {
      case "publishApp": {
        const checked = validateInteractiveSpaceHtml(input.change.html);
        if (!checked.ok) return yield* failed(checked.reason);
        const sanitizedHtml = sanitizeInteractiveSpaceHtml(checked.html);
        const checkedAfter = validateInteractiveSpaceHtml(sanitizedHtml);
        if (!checkedAfter.ok) return yield* failed(checkedAfter.reason);
        const exclusionsStore = yield* tryFiles(() => memStore.readExclusions(binding.id));
        let lookup = buildExclusionLookup(exclusionsStore, binding.threadId);
        if (input.threadId !== binding.threadId) {
          lookup = mergeExclusionLookups(
            lookup,
            buildExclusionLookup(exclusionsStore, input.threadId),
          );
        }
        const editor = editorChat(binding, workspace, space);
        if (editor) {
          lookup = mergeExclusionLookups(
            lookup,
            buildExclusionLookup(exclusionsStore, editor.threadId),
          );
        }
        const rawCheck = htmlMatchesSecretOrExclusion(checked.html, lookup);
        const cleanCheck = htmlMatchesSecretOrExclusion(checkedAfter.html, lookup);
        const failedCheck = rawCheck.matched ? rawCheck : cleanCheck.matched ? cleanCheck : null;
        if (failedCheck) {
          return yield* failed(
            failedCheck.reason === "secret"
              ? "Interactive space HTML cannot contain secrets, tokens, or private keys."
              : "Interactive space HTML matches a forgotten topic and cannot be published.",
          );
        }
        let summary: string | undefined;
        if (input.change.summary !== undefined) {
          const trimmedSummary = input.change.summary.trim().slice(0, 280);
          if (trimmedSummary) {
            if (redactMemorySecrets(trimmedSummary).redactedCount > 0) {
              return yield* failed(
                "Interactive space summary cannot contain secrets, tokens, or private keys.",
              );
            }
            if (textMatchesExclusionLookupChunked(trimmedSummary, lookup)) {
              return yield* failed(
                "Interactive space summary matches a forgotten topic and cannot be published.",
              );
            }
            summary = trimmedSummary;
          }
        }
        yield* tryFiles(() =>
          appsStore.publishApp(binding.id, space.id, generation, {
            html: checkedAfter.html,
            ...(summary ? { summary } : {}),
            updatedAt: nowIso,
          }),
        );
        break;
      }
      case "restoreApp": {
        const version = input.change.version;
        const restored = yield* tryFiles(() =>
          appsStore.restoreApp(binding.id, space.id, generation, {
            version,
            updatedAt: nowIso,
          }),
        );
        if (!restored) return yield* failed("Requested app version was not found.");
        break;
      }
      case "dismissAppProposal": {
        yield* tryFiles(() => appsStore.dismissAppProposal(binding.id, space.id, generation));
        break;
      }
      case "clearApp": {
        yield* tryFiles(() => appsStore.clearApp(binding.id, space.id, generation));
        break;
      }
      case "setLinkedGoals": {
        const validGoalIds = input.change.goalIds
          .filter((gid) => workspace.goals.some((g) => g.id === gid))
          .slice(0, PAVRA_SPACE_APP_LINKED_GOALS_MAX);
        yield* tryFiles(() =>
          appsStore.setLinkedGoals(binding.id, space.id, generation, validGoalIds),
        );
        break;
      }
      case "setState": {
        const nextState = input.change.state;
        const exclusionsStore = yield* tryFiles(() => memStore.readExclusions(binding.id));
        const lookup =
          input.threadId === binding.threadId
            ? buildExclusionLookup(exclusionsStore, binding.threadId)
            : mergeExclusionLookups(
                buildExclusionLookup(exclusionsStore, binding.threadId),
                buildExclusionLookup(exclusionsStore, input.threadId),
              );
        yield* tryFiles(() => stateStore.setState(binding.id, space.id, nextState, nowIso, lookup));
        break;
      }
      case "patchState": {
        const patch = input.change.patch;
        const exclusionsStore = yield* tryFiles(() => memStore.readExclusions(binding.id));
        const lookup =
          input.threadId === binding.threadId
            ? buildExclusionLookup(exclusionsStore, binding.threadId)
            : mergeExclusionLookups(
                buildExclusionLookup(exclusionsStore, binding.threadId),
                buildExclusionLookup(exclusionsStore, input.threadId),
              );
        yield* tryFiles(() => stateStore.patchState(binding.id, space.id, patch, nowIso, lookup));
        break;
      }
    }

    yield* notifyChanged;
    return yield* buildAppSnapshot(input.threadId, input.spaceId);
  });

  const buildProposalsSnapshot = Effect.fnUntraced(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<PavraSpaceProposalsSnapshot, Failure> {
    const { binding } = yield* requireCoordinatorPersonal(threadId);
    const [stored, workspace, pinState, exclusionsStore] = yield* tryFiles(() =>
      Promise.all([
        proposalsStore.read(binding.id),
        wsStore.read(binding),
        pinStore.read(binding.id),
        memStore.readExclusions(binding.id),
      ]),
    );
    const visible = stored.proposals.filter((proposal) => {
      if (proposal.originThreadId !== threadId) return false;
      if (!isOriginThreadActive(binding, workspace, pinState, proposal.originThreadId)) {
        return false;
      }
      if (isProposalExcluded(proposal, binding, exclusionsStore)) return false;
      return true;
    });
    const revision = taskKey(
      "space-proposals",
      binding.id,
      threadId,
      String(stored.sequence),
      visible.map((p) => `${p.proposalId}:${p.status}:${p.updatedAt}`).join(","),
    );
    return { threadId, revision, proposals: visible };
  });

  const subscribeProposals = (threadId: ThreadId) =>
    Stream.zipLatest(wake, assistant.subscribeWorkspace(threadId)).pipe(
      Stream.mapEffect(() => buildProposalsSnapshot(threadId)),
      Stream.changesWith(sameProposalsSnapshot),
    );

  const dismissProposal = Effect.fn("PavraSpaceService.dismissProposal")(function* (
    rawInput: PavraDismissSpaceProposalInput,
  ) {
    const input = yield* decodeDismissProposal(rawInput).pipe(
      Effect.mapError(() => failed("Invalid Space proposal dismiss request.")),
    );
    const { binding } = yield* requireActiveNonEditorConversation(
      input.threadId,
      "dismissing a Space proposal",
    );
    const stored = yield* tryFiles(() => proposalsStore.read(binding.id));
    const existing = stored.proposals.find((p) => p.proposalId === input.proposalId);
    if (!existing) return yield* failed("Space proposal not found.");
    if (existing.originThreadId !== input.threadId) {
      return yield* failed("You can only dismiss Space proposals created in this chat.");
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    const outcome = yield* tryFiles(() =>
      proposalsStore.dismiss(binding.id, input.proposalId, nowIso),
    );
    if (outcome.status === "not_found") return yield* failed("Space proposal not found.");
    if (outcome.status === "building") {
      return yield* failed("Wait for the Space build to finish before dismissing it.");
    }
    if (outcome.status === "ready") {
      return yield* failed("This Space is already built and cannot be dismissed.");
    }
    yield* notifyChanged;
    return outcome.proposal;
  });

  const buildProposal = Effect.fn("PavraSpaceService.buildProposal")(function* (
    rawInput: PavraBuildSpaceProposalInput,
    options?: { readonly nowMs?: number; readonly staleBuildingMs?: number },
  ) {
    const input = yield* decodeBuildProposal(rawInput).pipe(
      Effect.mapError(() => failed("Invalid Space build request.")),
    );
    const { binding, workspace, pinState } = yield* requireActiveNonEditorConversation(
      input.threadId,
      "building a Space",
    );
    const nowUtc = yield* DateTime.now;
    const nowIso = DateTime.formatIso(nowUtc) as IsoDateTime;
    const nowMs = options?.nowMs ?? DateTime.toEpochMillis(nowUtc);

    const [stored, exclusionsStore] = yield* tryFiles(() =>
      Promise.all([proposalsStore.read(binding.id), memStore.readExclusions(binding.id)]),
    );
    const target = stored.proposals.find((p) => p.proposalId === input.proposalId);
    if (!target) return yield* failed("Space proposal not found.");
    if (target.originThreadId !== input.threadId) {
      return yield* failed("You can only build Space proposals created in this chat.");
    }
    if (!isOriginThreadActive(binding, workspace, pinState, target.originThreadId)) {
      return yield* failed(
        "The conversation that proposed this Space is archived or deleted and cannot be built.",
      );
    }
    if (isProposalExcluded(target, binding, exclusionsStore)) {
      return yield* failed("This Space proposal matches a forgotten topic and cannot be built.");
    }

    const begin = yield* tryFiles(() =>
      proposalsStore.tryBeginBuild(binding.id, input.proposalId, {
        nowIso,
        nowMs,
        ...(options?.staleBuildingMs !== undefined
          ? { staleBuildingMs: options.staleBuildingMs }
          : {}),
      }),
    );
    if (begin.status === "not_found") return yield* failed("Space proposal not found.");
    if (begin.status === "dismissed") {
      return yield* failed("This Space proposal was dismissed.");
    }
    if (begin.status === "already_ready" || begin.status === "already_building") {
      return begin.proposal;
    }
    const buildAttemptId = begin.buildAttemptId;
    yield* notifyChanged;

    const assertProposalStillAllowed = Effect.fnUntraced(function* () {
      const [liveProp, liveWs, livePins, liveExcl] = yield* tryFiles(() =>
        Promise.all([
          proposalsStore.getActiveBuildProposal(binding.id, input.proposalId, buildAttemptId),
          wsStore.read(binding),
          pinStore.read(binding.id),
          memStore.readExclusions(binding.id),
        ]),
      );
      if (!liveProp) {
        return yield* failed("Space proposal was removed, dismissed, or superseded during build.");
      }
      if (!isOriginThreadActive(binding, liveWs, livePins, liveProp.originThreadId)) {
        return yield* failed("Origin chat was archived or deleted during Space build.");
      }
      if (isProposalExcluded(liveProp, binding, liveExcl)) {
        return yield* failed("Space proposal was forgotten during build.");
      }
      return { liveProp, liveWs, livePins, liveExcl };
    });

    let createdNewSpaceId: string | null = null;
    let hadEditorBefore = false;
    let createdEditorThreadId: ThreadId | null = null;

    const rollbackCreatedSpace = Effect.uninterruptible(
      Effect.gen(function* () {
        if (createdNewSpaceId === null) return;
        const targetSpaceId = createdNewSpaceId;
        const liveWsBefore = yield* tryFiles(() => wsStore.read(binding)).pipe(
          Effect.orElseSucceed(() => null),
        );
        const liveSpaceBefore = liveWsBefore?.spaces.find((s) => s.id === targetSpaceId);
        const discoveredEditor =
          createdEditorThreadId ??
          (!hadEditorBefore && liveWsBefore && liveSpaceBefore
            ? (editorChat(binding, liveWsBefore, liveSpaceBefore)?.threadId ?? null)
            : null);

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const ws = yield* tryFiles(() => wsStore.read(binding)).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (!ws || !ws.spaces.some((s) => s.id === targetSpaceId)) break;
          const res = yield* Effect.result(
            assistant.updateWorkspace({
              threadId: binding.threadId,
              revision: ws.revision,
              change: { action: "removeSpace", id: targetSpaceId },
            }),
          );
          if (Result.isSuccess(res)) break;
        }
        yield* tryFiles(() => appsStore.removeSpace(binding.id, targetSpaceId)).pipe(Effect.ignore);
        yield* tryFiles(() => stateStore.removeSpaceState(binding.id, targetSpaceId)).pipe(
          Effect.ignore,
        );
        if (discoveredEditor) {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const ws = yield* tryFiles(() => wsStore.read(binding)).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (!ws || !ws.chats.some((c) => c.threadId === discoveredEditor)) break;
            const res = yield* Effect.result(
              assistant.updateWorkspace({
                threadId: binding.threadId,
                revision: ws.revision,
                change: { action: "deleteChat", targetThreadId: discoveredEditor },
              }),
            );
            if (Result.isSuccess(res)) break;
          }
        }
      }),
    );

    const buildBody = Effect.gen(function* (): Effect.fn.Return<PavraSpaceProposal, Failure> {
      const { liveProp, liveWs } = yield* assertProposalStillAllowed();
      const spaceId = deterministicUuid(
        `space-proposal-space:${binding.id}:${liveProp.proposalId}`,
      );

      // Run async background generation and re-verify live Forget/archive exclusions BEFORE
      // creating the Space or opening the Space Editor so an aborted build leaves zero orphans!
      let preparedInitialApp: { readonly html: string; readonly summary?: string } | null = null;
      if (liveProp.kind === "interactive" && Option.isSome(runnerOpt)) {
        const memoryPaused = yield* tryFiles(() => readMemoryPaused(stateDir, binding.id)).pipe(
          Effect.orElseSucceed(() => true),
        );
        if (!memoryPaused) {
          const validLinkedPreview = (liveProp.linkedGoalIds ?? []).filter((gid) =>
            liveWs.goals.some((g) => g.id === gid && !g.completed),
          );
          const hostCtx = yield* buildHostContext({
            binding,
            callerThreadId: input.threadId,
            workspace: liveWs,
            spaceOverride: {
              id: spaceId,
              title: liveProp.title,
              kind: "interactive",
              version: 0,
              linkedGoalIds: validLinkedPreview,
            },
          });
          const buildPrompt = [
            "Generate a self-contained Interactive Live Space web app as JSON:",
            '{"html":"<!doctype html>...","summary":"Short 1-sentence description"}',
            "Strict requirements:",
            "- Single self-contained HTML/CSS/JS document (UTF-8 <= 128 KiB, zero external URLs/CDNs/scripts/images/fetch calls; CSP sets connect-src 'none').",
            "- Do NOT include <base>, <meta http-equiv='refresh'>, or <meta http-equiv='content-security-policy'> tags.",
            "- Never include secrets, tokens, or API keys.",
            "- Use window.pavraSpace SDK for persistence and live context: await window.pavraSpace.getState(), setState(next), patchState(patch), getContext(), onContextUpdate(cb), requestEdit(hint, details).",
            "- Style cleanly with CSS variables var(--background), var(--foreground), var(--card), var(--muted), var(--border), var(--primary), responsive for desktop and mobile widths.",
            `Space title: ${liveProp.title}`,
            `Description: ${liveProp.description}`,
            `Plan: ${liveProp.planPrompt}`,
            `Read-only host context JSON: ${encodeJson(hostCtx)}`,
          ].join("\n");

          const generated = yield* runnerOpt.value.runStructuredJson({
            bindingId: binding.id,
            projectId: binding.projectId,
            mainThreadId: binding.threadId,
            objective: "space_build",
            prompt: buildPrompt,
            decodeOutput: decodeGeneratedSpaceApp,
            manual: true,
          });

          // Re-verify live Forget/origin exclusions & attempt fencing AFTER the async model call!
          const { liveExcl } = yield* assertProposalStillAllowed();
          if (generated.ok) {
            const rawHtml = generated.value.html;
            const validated = validateInteractiveSpaceHtml(rawHtml);
            const combinedLookup = mergeExclusionLookups(
              buildExclusionLookup(liveExcl, binding.threadId),
              buildExclusionLookup(liveExcl, liveProp.originThreadId),
            );
            if (validated.ok) {
              const sanitized = sanitizeInteractiveSpaceHtml(validated.html);
              const rechecked = validateInteractiveSpaceHtml(sanitized);
              const rawHtmlCheck = htmlMatchesSecretOrExclusion(validated.html, combinedLookup);
              const cleanHtmlCheck = rechecked.ok
                ? htmlMatchesSecretOrExclusion(rechecked.html, combinedLookup)
                : ({ matched: true, reason: "excluded" } as const);
              const rawSummary = generated.value.summary?.trim().slice(0, 280);
              const summaryHasSecret = rawSummary
                ? redactMemorySecrets(rawSummary).redactedCount > 0
                : false;
              const summaryExcluded = rawSummary
                ? textMatchesExclusionLookupChunked(rawSummary, combinedLookup)
                : false;
              if (
                rechecked.ok &&
                !rawHtmlCheck.matched &&
                !cleanHtmlCheck.matched &&
                !summaryHasSecret &&
                !summaryExcluded
              ) {
                preparedInitialApp = {
                  html: rechecked.html,
                  ...(rawSummary ? { summary: rawSummary } : {}),
                };
              }
            }
          }
        }
      }

      // Re-verify right before creating any workspace Space or Editor chat!
      yield* assertProposalStillAllowed();
      const wsBeforeCreate = yield* tryFiles(() => wsStore.read(binding));
      const existedBefore = wsBeforeCreate.spaces.some((s) => s.id === spaceId);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const ws = yield* tryFiles(() => wsStore.read(binding));
        if (ws.spaces.some((s) => s.id === spaceId)) break;
        const res = yield* Effect.result(
          assistant.updateWorkspace({
            threadId: input.threadId,
            revision: ws.revision,
            change: {
              action: "space",
              id: spaceId,
              title: liveProp.title,
              projectId: null,
            },
          }),
        );
        if (Result.isSuccess(res)) {
          if (!existedBefore) createdNewSpaceId = spaceId;
          break;
        }
        if (attempt === 1) return yield* res.failure;
      }

      const wsForPage = yield* tryFiles(() => wsStore.read(binding));
      const space = wsForPage.spaces.find((s) => s.id === spaceId);
      if (!space) return yield* failed("Could not locate the created Space.");

      if (liveProp.linkedGoalIds && liveProp.linkedGoalIds.length > 0) {
        const validLinked = liveProp.linkedGoalIds.filter((gid) =>
          wsForPage.goals.some((g) => g.id === gid && !g.completed),
        );
        if (validLinked.length > 0) {
          yield* tryFiles(() =>
            appsStore.setLinkedGoals(binding.id, spaceId, space.generation ?? 0, validLinked),
          );
        }
      }

      if (Option.isNone(journalOpt)) {
        return yield* failed("Space editor service is unavailable on this host.");
      }
      hadEditorBefore = editorChat(binding, wsForPage, space) !== undefined;
      const currentPage = yield* tryFiles(() => pageFile(stateDir, binding, space).read());
      const view = pageView(binding, wsForPage, space, currentPage);
      const opened = yield* journalOpt.value.updatePage({
        threadId: input.threadId,
        spaceId,
        revision: view.revision,
        change: { action: "openEditor" },
      });
      const editorThreadId = opened.editorThreadId ?? undefined;
      if (!editorThreadId) {
        return yield* failed("Could not open the Space editor conversation.");
      }
      if (!hadEditorBefore) {
        createdEditorThreadId = editorThreadId;
      }

      let publishedInitialApp = false;
      if (preparedInitialApp !== null) {
        yield* assertProposalStillAllowed();
        const publishedAt = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
        yield* tryFiles(() =>
          appsStore.publishApp(binding.id, spaceId, space.generation ?? 0, {
            html: preparedInitialApp.html,
            ...(preparedInitialApp.summary ? { summary: preparedInitialApp.summary } : {}),
            updatedAt: publishedAt,
          }),
        );
        publishedInitialApp = true;
      }

      // If Markdown OR if interactive offline/fallback (no v1 published), seed the Space Editor
      // conversation deterministically so the Space Editor chat builds/refines it cleanly.
      if (!publishedInitialApp) {
        yield* assertProposalStillAllowed();
        const seedCommandId = CommandId.make(`pavra-space-proposal-seed-${liveProp.proposalId}`);
        const alreadySent = yield* threads.hasReceipt(seedCommandId).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationDispatchCommandError({
                message: "Could not verify Space editor seed status.",
                cause,
              }),
          ),
        );
        if (!alreadySent) {
          const editorConv = yield* assistant.resolvePersonalConversation(editorThreadId);
          const seedText =
            liveProp.kind === "interactive"
              ? `Build this Interactive Live Space and propose it in one fenced \`\`\`pavra-app block (self-contained HTML/CSS/JS using window.pavraSpace, no external network calls, <= 128 KiB):\n\nTitle: ${liveProp.title}\nDescription: ${liveProp.description}\nPlan: ${liveProp.planPrompt}`
              : `Build this Markdown Space page and propose it in one fenced \`\`\`pavra-page block:\n\nTitle: ${liveProp.title}\nDescription: ${liveProp.description}\nPlan: ${liveProp.planPrompt}`;
          yield* threads
            .sendToThread({
              commandId: seedCommandId,
              projectId: editorConv.projectId,
              threadId: editorThreadId,
              messageId: MessageId.make(`pavra-space-proposal-msg-${liveProp.proposalId}`),
              text: seedText,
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
              Effect.mapError((err) =>
                failed(
                  err &&
                    typeof err === "object" &&
                    "message" in err &&
                    typeof err.message === "string" &&
                    err.message
                    ? err.message
                    : "Could not seed the Space editor chat.",
                ),
              ),
            );
        }
      }

      // Final live check before marking ready so mid-flight Forget/archive/supersede ALWAYS aborts cleanly!
      yield* assertProposalStillAllowed();
      const finishedAt = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
      const completed = yield* tryFiles(() =>
        proposalsStore.completeBuild(binding.id, input.proposalId, {
          buildAttemptId,
          spaceId,
          editorThreadId,
          nowIso: finishedAt,
        }),
      );
      if (!completed) {
        return yield* failed(
          "Space proposal was removed, dismissed, or superseded before completion.",
        );
      }
      return completed;
    });

    let settled = false;
    return yield* buildBody.pipe(
      Effect.tap(() =>
        Effect.gen(function* () {
          settled = true;
          yield* notifyChanged;
        }),
      ),
      Effect.onExit((exit) => {
        if (settled || Exit.isSuccess(exit)) return Effect.void;
        return Effect.uninterruptible(
          Effect.gen(function* () {
            const finishedAt = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
            if (createdNewSpaceId !== null) {
              const targetSpaceId = createdNewSpaceId;
              const allowedToRollback = yield* tryFiles(() =>
                proposalsStore.canRollbackBuildAttempt(
                  binding.id,
                  input.proposalId,
                  buildAttemptId,
                  targetSpaceId,
                  finishedAt,
                ),
              ).pipe(Effect.orElseSucceed(() => false));
              if (allowedToRollback) {
                yield* rollbackCreatedSpace;
              }
            }
            const errMessage = extractExitErrorMessage(exit);
            yield* tryFiles(() =>
              proposalsStore.failBuild(binding.id, input.proposalId, {
                buildAttemptId,
                error: errMessage,
                nowIso: finishedAt,
              }),
            ).pipe(Effect.ignore);
            yield* notifyChanged;
          }),
        );
      }),
    );
  });

  const runMcp = Effect.fn("PavraSpaceService.runMcp")(function* (
    callerThreadId: ThreadId,
    input: PavraSpaceMcpInput,
  ): Effect.fn.Return<{ readonly message: string }, OrchestratorMcpFailure> {
    if (assistant.network?.role === "member") {
      return yield* mcpDenied("pavra_space is only available on the coordinator.");
    }
    const caller = yield* assistant
      .resolvePersonalConversation(callerThreadId)
      .pipe(Effect.mapError((err) => mcpDenied(err.message)));
    if (caller.archived) {
      return yield* mcpDenied("Archived conversations cannot use pavra_space.");
    }
    const { binding } = caller;
    const [workspace, pinState, exclusionsStore] = yield* Effect.tryPromise({
      try: () =>
        Promise.all([
          wsStore.read(binding),
          pinStore.read(binding.id),
          memStore.readExclusions(binding.id),
        ]),
      catch: () => mcpError("Could not load Space state."),
    });
    if (callerThreadId !== binding.threadId && pinState.deletedThreadIds.includes(callerThreadId)) {
      return yield* mcpDenied("Deleted conversations cannot use pavra_space.");
    }
    if (isSpaceEditorThreadForAnySpace(binding, workspace, callerThreadId)) {
      return yield* mcpDenied(
        "pavra_space is not available inside a Space editor chat. Propose edits directly using a fenced ```pavra-page or ```pavra-app block.",
      );
    }

    if (input.action === "list") {
      const [appsState, proposalsState] = yield* Effect.tryPromise({
        try: () => Promise.all([appsStore.read(binding.id), proposalsStore.read(binding.id)]),
        catch: () => mcpError("Could not read Spaces."),
      });
      const appBySpaceId = new Map(appsState.spaces.map((row) => [row.spaceId, row] as const));
      const spaces = yield* Effect.forEach(workspace.spaces, (space) =>
        Effect.gen(function* () {
          const appRec = appBySpaceId.get(space.id);
          const hasApp =
            appRec !== undefined &&
            appRec.generation === (space.generation ?? 0) &&
            appRec.versions.length > 0;
          const version = hasApp
            ? (appRec.versions[0]?.version ?? 0)
            : ((yield* Effect.tryPromise({
                try: () => pageFile(stateDir, binding, space).read(),
                catch: () => null,
              }).pipe(Effect.orElseSucceed(() => null)))?.versions[0]?.version ?? 0);
          return {
            id: space.id,
            title: redactMemorySecrets(space.title).text,
            kind: hasApp ? ("interactive" as const) : ("markdown" as const),
            version,
          };
        }),
      );
      const proposals = proposalsState.proposals
        .filter((p) => {
          if (p.status === "dismissed") return false;
          if (p.originThreadId !== callerThreadId) return false;
          if (!isOriginThreadActive(binding, workspace, pinState, p.originThreadId)) return false;
          if (isProposalExcluded(p, binding, exclusionsStore)) return false;
          return true;
        })
        .map((p) => ({
          proposalId: p.proposalId,
          requestId: p.requestId,
          title: p.title,
          kind: p.kind,
          status: p.status,
          ...(p.spaceId ? { spaceId: p.spaceId } : {}),
        }));
      return { message: encodeJson({ spaces, proposals }) };
    }

    if (input.action === "status") {
      const proposalsState = yield* Effect.tryPromise({
        try: () => proposalsStore.read(binding.id),
        catch: () => mcpError("Could not read Space proposals."),
      });
      const visible = proposalsState.proposals.filter((p) => {
        if (p.originThreadId !== callerThreadId) return false;
        if (!isOriginThreadActive(binding, workspace, pinState, p.originThreadId)) return false;
        if (isProposalExcluded(p, binding, exclusionsStore)) return false;
        return true;
      });
      if (input.proposalId || input.requestId) {
        const found = visible.find(
          (p) =>
            (input.proposalId && p.proposalId === input.proposalId) ||
            (input.requestId && p.requestId === input.requestId),
        );
        if (!found) {
          return yield* mcpBadRequest("Space proposal not found.");
        }
        return {
          message: encodeJson({
            proposalId: found.proposalId,
            requestId: found.requestId,
            title: found.title,
            kind: found.kind,
            status: found.status,
            ...(found.spaceId ? { spaceId: found.spaceId } : {}),
            ...(found.editorThreadId ? { editorThreadId: found.editorThreadId } : {}),
            ...(found.error ? { error: found.error } : {}),
            updatedAt: found.updatedAt,
          }),
        };
      }
      return {
        message: encodeJson({
          proposals: visible.slice(0, 12).map((p) => ({
            proposalId: p.proposalId,
            requestId: p.requestId,
            title: p.title,
            kind: p.kind,
            status: p.status,
            ...(p.spaceId ? { spaceId: p.spaceId } : {}),
            updatedAt: p.updatedAt,
          })),
        }),
      };
    }

    // action === "propose"
    const requestId = input.requestId?.trim();
    const title = input.title?.trim();
    const description = input.description?.trim();
    const planPrompt = input.planPrompt?.trim();
    const kind: PavraSpaceKind | undefined = input.kind;
    if (!requestId || requestId.length > 256) {
      return yield* mcpBadRequest(
        "Provide a stable `requestId` (<= 256 chars) to propose a Space.",
      );
    }
    if (!title || title.length > 120) {
      return yield* mcpBadRequest(
        "Provide a non-empty `title` (<= 120 chars) for the Space proposal.",
      );
    }
    if (!description || description.length > 500) {
      return yield* mcpBadRequest(
        "Provide a concise `description` (<= 500 chars) for the Space proposal.",
      );
    }
    if (!planPrompt || planPrompt.length > 4000) {
      return yield* mcpBadRequest(
        "Provide a `planPrompt` (<= 4000 chars) describing what the Space should build.",
      );
    }
    if (kind !== "markdown" && kind !== "interactive") {
      return yield* mcpBadRequest("Set `kind` to either `'markdown'` or `'interactive'`.");
    }
    const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));
    if (input.linkedGoalIds !== undefined) {
      if (input.linkedGoalIds.length > PAVRA_SPACE_APP_LINKED_GOALS_MAX) {
        return yield* mcpBadRequest(
          `At most ${PAVRA_SPACE_APP_LINKED_GOALS_MAX} linkedGoalIds are allowed.`,
        );
      }
      if (input.linkedGoalIds.some((gid) => !isUuid(gid))) {
        return yield* mcpBadRequest("Every linkedGoalId must be a valid UUID.");
      }
    }

    const combinedLookup =
      callerThreadId === binding.threadId
        ? buildExclusionLookup(exclusionsStore, binding.threadId)
        : mergeExclusionLookups(
            buildExclusionLookup(exclusionsStore, binding.threadId),
            buildExclusionLookup(exclusionsStore, callerThreadId),
          );

    const safeTitle = redactMemorySecrets(title).text.trim().slice(0, 120);
    const safeDescription = redactMemorySecrets(description).text.trim().slice(0, 500);
    const safePlanPrompt = redactMemorySecrets(planPrompt).text.trim().slice(0, 4000);
    if (!safeTitle || !safeDescription || !safePlanPrompt) {
      return yield* mcpBadRequest("Space proposal fields cannot be empty after redaction.");
    }

    for (const rawOrSafe of [
      title,
      description,
      planPrompt,
      safeTitle,
      safeDescription,
      safePlanPrompt,
    ]) {
      if (textMatchesExclusionLookupChunked(rawOrSafe, combinedLookup)) {
        return yield* mcpDenied(
          "This Space proposal references a forgotten topic and cannot be created.",
        );
      }
    }

    const linkedGoalIds: string[] = [];
    if (input.linkedGoalIds && input.linkedGoalIds.length > 0) {
      for (const gid of input.linkedGoalIds) {
        if (linkedGoalIds.length >= PAVRA_SPACE_APP_LINKED_GOALS_MAX) break;
        if (combinedLookup.sourceHandleHashes.has(fingerprintSourceHandle(`goal:${gid}`))) {
          return yield* mcpDenied("A linked goal matches a forgotten item and cannot be attached.");
        }
        const goal = workspace.goals.find((g) => g.id === gid && !g.completed);
        if (!goal) continue;
        if (
          textMatchesExclusionLookupChunked(goal.title, combinedLookup) ||
          textMatchesExclusionLookupChunked(goal.detail, combinedLookup)
        ) {
          return yield* mcpDenied("A linked goal matches a forgotten item and cannot be attached.");
        }
        if (!linkedGoalIds.includes(gid)) linkedGoalIds.push(gid);
      }
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    const outcome = yield* Effect.tryPromise({
      try: () =>
        proposalsStore.propose(binding.id, {
          requestId,
          originThreadId: callerThreadId,
          title: safeTitle,
          description: safeDescription,
          kind,
          planPrompt: safePlanPrompt,
          ...(linkedGoalIds.length > 0 ? { linkedGoalIds } : {}),
          nowIso,
        }),
      catch: (cause) =>
        mcpBadRequest(
          isAssistantFileError(cause) ? cause.message : "Could not create Space proposal.",
        ),
    });
    if (outcome.created) {
      yield* notifyChanged;
    }
    return {
      message: encodeJson({
        proposalId: outcome.proposal.proposalId,
        requestId: outcome.proposal.requestId,
        title: outcome.proposal.title,
        kind: outcome.proposal.kind,
        status: outcome.proposal.status,
        note: "Space proposal created and awaiting user confirmation to build. Never claim it is built until the user clicks Build Space.",
      }),
    };
  });

  return PavraSpaceService.of({
    subscribeApp,
    updateApp,
    getContext,
    subscribeProposals,
    buildProposal,
    dismissProposal,
    runMcp,
    notifyChanged,
  });
});

export const layer = Layer.effect(
  PavraSpaceMcp,
  Effect.map(PavraSpaceService, (service) => PavraSpaceMcp.of({ run: service.runMcp })),
).pipe(Layer.provideMerge(Layer.effect(PavraSpaceService, make)));
