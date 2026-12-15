import {
  CommandId,
  MessageId,
  OrchestratorMcpFailure,
  isPavraAssistantProject,
  type OrchestrationV2Run,
  type PavraTaskDelivery,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ServerConfig } from "../config.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { initialSelection, PavraAssistant } from "./PavraAssistant.ts";
import type { AgentRole } from "./assistantHome.ts";
import {
  isTaskDeliveryError,
  listWorkerDeliverableFileNames,
  prepareTaskDeliveries,
  readVerifiedDeliveryChunk,
  workerDeliveryGuidance,
  type ResolvedDeliveryWorker,
} from "./taskDelivery.ts";
import type { DeliverySource, Worker } from "./taskLedger.ts";
import { summarizeTaskTitle } from "./taskProgress.ts";

export const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const modes = { runtimeMode: "approval-required", interactionMode: "default" } as const;
const isSettled = (run: OrchestrationV2Run) =>
  run.status === "completed" ||
  run.status === "failed" ||
  run.status === "interrupted" ||
  run.status === "cancelled" ||
  run.status === "rolled_back";

function currentRun(runs: readonly OrchestrationV2Run[], messageId: MessageId) {
  let target = runs.find((run) => run.userMessageId === messageId);
  if (!target) return undefined;
  // Never infer ownership from the latest run. The user can start another task in this thread.
  for (const run of runs) {
    if (run.restartContinuationOfRunId === target.id) target = run;
  }
  return target;
}

const command = (key: string) => CommandId.make("pavra-" + key);
const message = (key: string) => MessageId.make("pavra-message-" + key);

export const makeNativeTasks = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const assistant = yield* PavraAssistant;
  const network = assistant.network;
  const threads = yield* ThreadManagementService;
  const projects = yield* ProjectService;
  const launch = yield* ThreadLaunchService;
  const providers = yield* ProviderRegistry;
  const settings = yield* ServerSettingsService;
  const protectedRoots = [config.stateDir, config.secretsDir] as const;

  const toDeliveryFailure = (cause: unknown) =>
    isTaskDeliveryError(cause)
      ? new OrchestratorMcpFailure({ code: cause.code, message: cause.message })
      : new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Pavra could not access the requested delivery file.",
        });

  function allowed(projectId: ProjectId) {
    return (
      !isPavraAssistantProject(projectId) &&
      network?.role === "member" &&
      (network.projects.includes("*") || network.projects.includes(projectId))
    );
  }
  const list = Effect.gen(function* () {
    if (network?.role !== "member") return [];
    const rows = yield* projects.listShells();
    return rows
      .filter((row) => allowed(row.id) && !row.archivedAt)
      .map((row) => ({ projectId: row.id, title: row.title }));
  });
  const requireProject = Effect.fn("Pavra.requireProject")(function* (projectId: ProjectId) {
    if (!allowed(projectId))
      return yield* denied("The project is not enabled for this supervisor.");
    const project = yield* projects.getById(projectId);
    if (
      Option.isNone(project) ||
      project.value.deletedAt !== null ||
      project.value.archivedAt !== null
    )
      return yield* denied("Use an active local project.");
    return project.value;
  });

  const tell = Effect.fn("Pavra.deliver")(function* (
    role: AgentRole,
    threadId: ThreadId,
    key: string,
    text: string,
  ) {
    let projectId: ProjectId;
    if (role === "personal") {
      if (network?.role !== "coordinator")
        return yield* denied("Only the coordinator can deliver personal task updates.");
      const conversation = yield* assistant
        .resolvePersonalConversation(threadId)
        .pipe(Effect.option);
      if (Option.isNone(conversation))
        return yield* denied("This task belongs to a previous or unavailable conversation.");
      if (conversation.value.archived) return yield* denied("This conversation is archived.");
      projectId = conversation.value.projectId;
    } else {
      if (network?.role !== "member")
        return yield* denied("Only a member machine can deliver supervisor task updates.");
      const bound = yield* assistant.resolve(role);
      if (bound.threadId !== threadId)
        return yield* denied("This task belongs to a previous conversation.");
      projectId = bound.projectId;
    }
    const commandId = command(key);
    if (yield* threads.hasReceipt(commandId)) {
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
      if (currentRun(runs, message(key))) return;
      return yield* denied("The previous delivery cannot be confirmed.");
    }
    yield* threads
      .sendToThread({
        commandId,
        projectId,
        threadId,
        messageId: message(key),
        text,
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(Effect.provideService(DispatchModeLimit, modes));
  });

  const start = Effect.fn("Pavra.startWorker")(function* (
    taskId: string,
    worker: Worker,
    supervisor: ThreadId,
  ) {
    if (network?.role !== "member") {
      return yield* denied("Only a member supervisor can start workers.");
    }
    const { projectId, threadId, request, text } = worker;
    const project = yield* requireProject(projectId);
    const commandId = command(request);
    const existing = yield* threads.getThreadShell(threadId);
    if (existing || (yield* threads.hasReceipt(commandId))) {
      if (
        existing?.projectId === projectId &&
        existing.worktreePath === null &&
        (yield* threads.hasReceipt(commandId))
      ) {
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
        if (currentRun(runs, message(request))) return;
      }
      return yield* denied("An earlier worker launch needs review. No second worker was started.");
    }
    const projectSettings = resolveProjectSettings(
      yield* settings.getSettings,
      projectId,
      project,
    ).settings;
    const modelSelection = initialSelection(
      { projectId },
      projectSettings,
      yield* providers.getProviders,
      DateTime.toEpochMillis(yield* DateTime.now),
    );
    yield* launch.launch({
      threadId,
      commandId,
      projectId,
      title: text.trim().split(/\r?\n/)[0]?.slice(0, 96) || "Pavra",
      modelSelection,
      ...modes,
      workspaceStrategy: { type: "root" },
      createdBy: "agent",
      creationSource: "mcp",
      initialMessage: {
        messageId: message(request),
        senderThreadId: supervisor,
        text: `${text}\n\n${workerDeliveryGuidance(taskId)}`,
        attachments: [],
      },
    });
  });

  // Untraced: shared helper within inspect, prepareDeliveries, and readDeliveryChunk.
  const resolveDeliveryWorker = Effect.fnUntraced(function* (
    worker: Worker,
  ): Effect.fn.Return<ResolvedDeliveryWorker | null> {
    if (!worker.started || !allowed(worker.projectId)) return null;
    const project = yield* projects.getById(worker.projectId).pipe(Effect.option);
    if (
      Option.isNone(project) ||
      Option.isNone(project.value) ||
      project.value.value.deletedAt !== null ||
      project.value.value.archivedAt !== null
    ) {
      return null;
    }
    const shell = yield* threads.getThreadShell(worker.threadId).pipe(Effect.option);
    if (
      Option.isNone(shell) ||
      !shell.value ||
      shell.value.deletedAt !== null ||
      shell.value.projectId !== worker.projectId ||
      shell.value.worktreePath !== null
    ) {
      return null;
    }
    const projection = yield* threads.getThreadProjection(worker.threadId).pipe(Effect.option);
    if (Option.isNone(projection)) return null;
    const run = currentRun(projection.value.runs, message(worker.request));
    if (!run || !isSettled(run) || run.status === "cancelled" || run.status === "rolled_back") {
      return null;
    }
    const attachments = projection.value.messages.flatMap((m) =>
      m.runId === run.id && m.role === "assistant" && !m.streaming ? m.attachments : [],
    );
    return {
      request: worker.request,
      threadId: worker.threadId,
      projectId: worker.projectId,
      workspaceRoot: project.value.value.workspaceRoot,
      attachments,
    };
  });

  const inspect = Effect.fn("Pavra.inspectWorker")(function* (taskId: string, worker: Worker) {
    const shell = yield* threads.getThreadShell(worker.threadId);
    if (!shell || shell.deletedAt !== null || shell.projectId !== worker.projectId)
      return { state: "unavailable", done: true, summary: "Worker thread unavailable." } as const;
    const projection = yield* threads.getThreadProjection(worker.threadId);
    const run = currentRun(projection.runs, message(worker.request));
    if (!run)
      return {
        state: "unconfirmed",
        done: true,
        summary: "The original worker run is unavailable.",
      } as const;
    const reply = projection.messages.findLast(
      (m) => m.runId === run.id && m.role === "assistant" && !m.streaming,
    );
    const done = isSettled(run);
    let deliverableFiles: readonly string[] = [];
    if (
      done &&
      run.status !== "cancelled" &&
      run.status !== "rolled_back" &&
      shell.worktreePath === null &&
      allowed(worker.projectId)
    ) {
      const project = yield* projects.getById(worker.projectId);
      if (
        Option.isSome(project) &&
        project.value.deletedAt === null &&
        project.value.archivedAt === null
      ) {
        const attachments = projection.messages.flatMap((m) =>
          m.runId === run.id && m.role === "assistant" && !m.streaming ? m.attachments : [],
        );
        deliverableFiles = yield* Effect.tryPromise({
          try: () =>
            listWorkerDeliverableFileNames({
              taskId,
              worker: {
                request: worker.request,
                threadId: worker.threadId,
                projectId: worker.projectId,
                workspaceRoot: project.value.workspaceRoot,
                attachments,
              },
              attachmentsDir: config.attachmentsDir,
              protectedRoots,
            }),
          catch: () => [] as readonly string[],
        }).pipe(Effect.orElseSucceed(() => [] as readonly string[]));
      }
    }
    return {
      state: run.status,
      done,
      summary: reply?.text.slice(0, 3500) ?? "",
      ...(deliverableFiles.length > 0 ? { deliverableFiles } : {}),
    };
  });

  const prepareDeliveries = Effect.fn("Pavra.prepareDeliveries")(function* (
    taskId: string,
    supervisor: ThreadId,
    workers: readonly Worker[],
    fileNames: readonly string[],
  ) {
    if (network?.role !== "member") {
      return yield* denied("Only a member supervisor can prepare task deliveries.");
    }
    const bound = yield* assistant.resolve("supervisor").pipe(Effect.option);
    if (Option.isNone(bound) || bound.value.threadId !== supervisor) {
      return yield* denied("This task belongs to a previous conversation.");
    }
    const resolved: ResolvedDeliveryWorker[] = [];
    for (const worker of workers) {
      if (!worker.started || !worker.returned) continue;
      const candidate = yield* resolveDeliveryWorker(worker);
      if (candidate) resolved.push(candidate);
    }
    return yield* Effect.tryPromise({
      try: () =>
        prepareTaskDeliveries({
          taskId,
          fileNames,
          workers: resolved,
          attachmentsDir: config.attachmentsDir,
          protectedRoots,
        }),
      catch: toDeliveryFailure,
    });
  });

  const readDeliveryChunk = Effect.fn("Pavra.readDeliveryChunk")(function* (input: {
    readonly taskId: string;
    readonly supervisor: ThreadId;
    readonly workers: readonly Worker[];
    readonly delivery: PavraTaskDelivery;
    readonly source: DeliverySource;
    readonly offset: number;
  }) {
    if (network?.role !== "member") {
      return yield* denied("Only a member supervisor can read local task deliveries.");
    }
    const bound = yield* assistant.resolve("supervisor").pipe(Effect.option);
    if (Option.isNone(bound) || bound.value.threadId !== input.supervisor) {
      return yield* denied("This task belongs to a previous conversation.");
    }
    const worker = input.workers.find(
      (candidate) =>
        candidate.request === input.source.workerRequest && candidate.started && candidate.returned,
    );
    if (!worker) {
      return yield* denied("Delivery worker is unavailable.");
    }
    const resolved = yield* resolveDeliveryWorker(worker);
    if (!resolved) {
      return yield* denied("Delivery worker or project is no longer authorized.");
    }
    return yield* Effect.tryPromise({
      try: () =>
        readVerifiedDeliveryChunk({
          taskId: input.taskId,
          delivery: input.delivery,
          source: input.source,
          worker: resolved,
          offset: input.offset,
          attachmentsDir: config.attachmentsDir,
          protectedRoots,
        }),
      catch: toDeliveryFailure,
    });
  });

  const interrupt = Effect.fn("Pavra.interrupt")(function* (threadId: ThreadId, key: string) {
    const shell = yield* threads.getThreadShell(threadId);
    if (!shell) return true;
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
    const run = currentRun(runs, message(key));
    if (!run || isSettled(run)) return true;
    yield* threads.interruptThread({
      commandId: command("cancel-" + key + "-" + run.id),
      projectId: shell.projectId,
      threadId,
      runId: run.id,
      followRestart: run.status !== "queued",
      reason: "Pavra task cancelled.",
    });
    return false;
  });

  const notificationRuns = Effect.fn("Pavra.notificationRuns")(function* (
    threadId: ThreadId,
    keys: readonly string[],
  ) {
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
    return keys.flatMap((key) => {
      const run = currentRun(runs, message(key));
      return run ? [run] : [];
    });
  });

  const workerLinks = Effect.fn("Pavra.workerLinks")(function* (workers: readonly Worker[]) {
    const links: Array<{ readonly threadId: ThreadId; readonly title: string }> = [];
    for (const worker of workers) {
      if (!worker.started || !allowed(worker.projectId)) continue;
      const project = yield* projects.getById(worker.projectId);
      if (
        Option.isNone(project) ||
        project.value.deletedAt !== null ||
        project.value.archivedAt !== null
      )
        continue;
      const shell = yield* threads.getThreadShell(worker.threadId);
      if (
        !shell ||
        shell.deletedAt !== null ||
        shell.projectId !== worker.projectId ||
        shell.worktreePath !== null
      )
        continue;
      links.push({
        threadId: worker.threadId,
        title: summarizeTaskTitle(shell.title.trim() ? shell.title : worker.text),
      });
    }
    return links;
  });

  return {
    list,
    requireProject,
    tell,
    start,
    inspect,
    prepareDeliveries,
    readDeliveryChunk,
    interrupt,
    notificationRuns,
    workerLinks,
  };
});
