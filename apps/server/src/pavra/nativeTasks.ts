import {
  CommandId,
  MessageId,
  OrchestratorMcpFailure,
  isPavraAssistantProject,
  type OrchestrationV2Run,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { initialSelection, PavraAssistant } from "./PavraAssistant.ts";
import type { AgentRole } from "./assistantHome.ts";
import type { Worker } from "./taskLedger.ts";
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
  const assistant = yield* PavraAssistant;
  const network = assistant.network;
  const threads = yield* ThreadManagementService;
  const projects = yield* ProjectService;
  const launch = yield* ThreadLaunchService;
  const providers = yield* ProviderRegistry;
  const settings = yield* ServerSettingsService;

  function allowed(projectId: ProjectId) {
    return (
      !isPavraAssistantProject(projectId) &&
      network &&
      (network.projects.includes("*") || network.projects.includes(projectId))
    );
  }
  const list = Effect.gen(function* () {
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

  const start = Effect.fn("Pavra.startWorker")(function* (worker: Worker, supervisor: ThreadId) {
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
        text,
        attachments: [],
      },
    });
  });

  const inspect = Effect.fn("Pavra.inspectWorker")(function* (worker: Worker) {
    const shell = yield* threads.getThreadShell(worker.threadId);
    if (!shell || shell.projectId !== worker.projectId)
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
    return { state: run.status, done: isSettled(run), summary: reply?.text.slice(0, 3500) ?? "" };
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

  return { list, requireProject, tell, start, inspect, interrupt, notificationRuns, workerLinks };
});
