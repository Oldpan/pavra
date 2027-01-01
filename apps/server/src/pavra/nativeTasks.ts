// oxlint-disable effecttsgo/node-builtin-import -- Realpath verification against protected Pavra roots.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  CommandId,
  MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2PendingRuntimeRequestSummary,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PAVRA_TASK_DELIVERIES_MAX,
  isPavraInternalProject,
  type PavraTaskDelivery,
  type PavraTaskPendingAttention,
  type PavraTaskPendingQuestion,
  type PavraTaskPendingRequest,
  type PavraTaskPendingRequestKind,
  type PavraTaskRespondAnswers,
  type PavraTaskRespondDecision,
  type PavraWorkerAutonomy,
} from "@t3tools/contracts/pavraAssistant";
import type { Project } from "@t3tools/contracts/project";
import {
  isRuntimeModeAbove,
  type ProviderApprovalDecision,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import { isProviderAvailable } from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isSameOrInsideProjectPath } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ServerConfig } from "../config.ts";
import { quoteSlashCommands } from "../orchestration-v2/ContextHandoffDelivery.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { AllowPavraThreadCreate } from "../orchestration-v2/Orchestrator.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { initialSelection, PavraAssistant } from "./PavraAssistant.ts";
import {
  isAssistantFileError,
  workerHome,
  workerProjectId,
  workerSandboxRoot,
  type AgentRole,
} from "./assistantHome.ts";
import { collectMachineProbe } from "./machineProbe.ts";
import { redactMemorySecrets } from "./memoryRedaction.ts";
import {
  isTaskDeliveryError,
  listWorkerDeliverableFileNames,
  prepareTaskDeliveries,
  readVerifiedDeliveryChunk,
  workerDeliveryGuidance,
  type ResolvedDeliveryWorker,
} from "./taskDelivery.ts";
import {
  taskKey,
  type DeliverySource,
  type DirectWorkerRecord,
  type DirectWorkerRoomTrigger,
  type Worker,
} from "./taskLedger.ts";
import { summarizeTaskTitle } from "./taskProgress.ts";

export const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const badRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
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

const APPROVAL_REQUEST_KINDS: ReadonlySet<string> = new Set([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);

const WORKER_AUTONOMY_ORDER: readonly RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

const WORKER_AUTONOMY_RANK: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

export function clampWorkerAutonomy(
  requested: PavraWorkerAutonomy | undefined,
  maxRuntimeMode: RuntimeMode | undefined,
  supportedRuntimeModes?: ReadonlyArray<RuntimeMode>,
): RuntimeMode | null {
  let effective: RuntimeMode = requested ?? "approval-required";
  if (
    maxRuntimeMode !== undefined &&
    WORKER_AUTONOMY_RANK[effective] > WORKER_AUTONOMY_RANK[maxRuntimeMode]
  ) {
    effective = maxRuntimeMode;
  }
  if (supportedRuntimeModes && supportedRuntimeModes.length > 0) {
    if (supportedRuntimeModes.includes(effective)) return effective;
    const cap = WORKER_AUTONOMY_RANK[effective];
    for (let rank = cap - 1; rank >= 0; rank -= 1) {
      const candidate = WORKER_AUTONOMY_ORDER[rank]!;
      if (supportedRuntimeModes.includes(candidate)) return candidate;
    }
    // Fail closed: never escalate above effective cap when no supported mode fits <= effective.
    return null;
  }
  return effective;
}

const MAX_PENDING_REQUEST_WIRE_BYTES = 8_192;

function truncateUtf8Bytes(text: string, maxUtf8Bytes: number): string {
  if (maxUtf8Bytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxUtf8Bytes) return text;
  const ellipsis = "…";
  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
  const budget = maxUtf8Bytes - ellipsisBytes;
  if (budget <= 0) return "";
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const codePoint = text.codePointAt(end)!;
    const charLen = codePoint > 0xffff ? 2 : 1;
    const charBytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes + charBytes > budget) break;
    bytes += charBytes;
    end += charLen;
  }
  const sliced = text.slice(0, end).trimEnd();
  return sliced ? `${sliced}${ellipsis}` : "";
}

function pendingRequestWireBytes(value: PavraTaskPendingRequest): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function sanitizeBoundedText(raw: string, maxUnits: number, multiline = false): string {
  const redacted = redactMemorySecrets(raw).text;
  const cleaned = multiline
    ? redacted.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim()
    : redacted
        .replace(/[\u0000-\u001F\u007F]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
  if (cleaned.length <= maxUnits) return cleaned;
  let end = Math.max(0, maxUnits - 1);
  if (end > 0) {
    const code = cleaned.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return end > 0 ? `${cleaned.slice(0, end).trimEnd()}…` : "";
}

function mapPendingRequestKind(
  kind: OrchestrationV2RuntimeRequest["kind"],
): PavraTaskPendingRequestKind {
  switch (kind) {
    case "command":
      return "command";
    case "file-read":
      return "file-read";
    case "file-change":
      return "file-change";
    case "user_input":
      return "user-input";
    case "mcp-elicitation":
      return "mcp-elicitation";
    default:
      return "other";
  }
}

function extractFilePathsFromApproval(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }> | undefined,
): readonly string[] | undefined {
  if (!item) return undefined;
  const candidates = new Set<string>();
  if (item.pushHooks?.files) {
    for (const file of item.pushHooks.files) {
      const cleaned = sanitizeBoundedText(file, 260);
      if (cleaned) candidates.add(cleaned);
    }
  }
  const source = item.prompt ?? "";
  if (item.requestKind === "file-read" || item.requestKind === "file-change") {
    for (const line of source.split(/\r?\n/)) {
      const trimmed = line.replace(/^[-*•]\s*/, "").trim();
      if (!trimmed || trimmed.length > 260) continue;
      if (/(?:^\/|^\.\/|^\.\.\/|[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+)/.test(trimmed)) {
        const cleaned = sanitizeBoundedText(trimmed, 260);
        if (cleaned) candidates.add(cleaned);
      }
      if (candidates.size >= 16) break;
    }
  }
  return candidates.size > 0 ? [...candidates].slice(0, 16) : undefined;
}

export function sanitizeWorkerPendingRequest(
  request: OrchestrationV2RuntimeRequest,
  turnItem?: OrchestrationV2TurnItem | undefined,
): PavraTaskPendingRequest | undefined {
  const kindStr = request.kind as string;
  const userOnly =
    "userOnly" in request && (request as { readonly userOnly?: unknown }).userOnly === true;
  if (
    request.status !== "pending" ||
    kindStr === "secret_request" ||
    kindStr === "link_request" ||
    userOnly ||
    request.kind === "dynamic_tool_call" ||
    request.kind === "auth_refresh" ||
    request.responseCapability?.type === "not_resumable"
  ) {
    return undefined;
  }
  const kind = mapPendingRequestKind(request.kind);
  const attention: PavraTaskPendingAttention = APPROVAL_REQUEST_KINDS.has(request.kind)
    ? "approval"
    : "input";
  const requestId = sanitizeBoundedText(request.id, 160);
  if (!requestId) return undefined;

  let title =
    kind === "command"
      ? "Run command"
      : kind === "file-read"
        ? "Read files"
        : kind === "file-change"
          ? "Edit files"
          : kind === "mcp-elicitation"
            ? "MCP input"
            : kind === "user-input"
              ? "Input needed"
              : "Approval needed";
  let summary = "";
  let commandText: string | undefined;
  let filePaths: readonly string[] | undefined;
  let questions: readonly PavraTaskPendingQuestion[] | undefined;
  let inlineSubmitSupported: boolean | undefined;

  if (turnItem?.type === "approval_request") {
    if (turnItem.appName?.trim()) {
      const app = sanitizeBoundedText(turnItem.appName, 80);
      if (app) title = sanitizeBoundedText(`${title} · ${app}`, 160) || title;
    }
    const prompt = turnItem.prompt ? sanitizeBoundedText(turnItem.prompt, 1_200, true) : "";
    const reason = turnItem.reason ? sanitizeBoundedText(turnItem.reason, 1_500, true) : "";
    if (kind === "command") {
      if (prompt) commandText = prompt;
      else if (turnItem.pushHooks?.commands.length) {
        commandText = sanitizeBoundedText(
          turnItem.pushHooks.commands.map((c) => c.command).join("\n"),
          1_200,
          true,
        );
      }
      summary =
        reason ||
        (commandText
          ? sanitizeBoundedText(commandText, 400)
          : "Command execution requires approval.");
    } else {
      filePaths = extractFilePathsFromApproval(turnItem);
      summary = reason || prompt || "Worker requested approval to continue.";
    }
  } else if (turnItem?.type === "user_input_request") {
    let questionsIncomplete = turnItem.questions.length === 0 || turnItem.questions.length > 8;
    const mappedQuestions: PavraTaskPendingQuestion[] = [];
    for (const q of turnItem.questions.slice(0, 8)) {
      const rawId = q.id.trim();
      const id = sanitizeBoundedText(q.id, 120);
      const question = sanitizeBoundedText(q.question, 600, true);
      if (!id || !question || id !== rawId) {
        questionsIncomplete = true;
        continue;
      }
      const header = q.header ? sanitizeBoundedText(q.header, 120) : undefined;
      if (q.options && q.options.length > 12) {
        questionsIncomplete = true;
      }
      const options = q.options
        ?.slice(0, 12)
        .map((opt) => {
          const rawLabel = opt.label.trim();
          const label = sanitizeBoundedText(opt.label, 120);
          if (!label || label !== rawLabel) {
            questionsIncomplete = true;
          }
          const description = opt.description
            ? sanitizeBoundedText(opt.description, 240)
            : undefined;
          return label
            ? {
                label,
                ...(description ? { description } : {}),
              }
            : null;
        })
        .filter((opt): opt is NonNullable<typeof opt> => opt !== null);
      mappedQuestions.push({
        id,
        ...(header ? { header } : {}),
        question,
        ...(options && options.length > 0 ? { options } : {}),
        ...(q.multiSelect === true ? { multiSelect: true } : {}),
      });
    }
    if (!questionsIncomplete && mappedQuestions.length > 0) {
      questions = mappedQuestions;
      const first = mappedQuestions[0]!;
      if (first.header) title = first.header;
      summary = sanitizeBoundedText(first.question, 600, true);
    } else {
      inlineSubmitSupported = false;
      const firstQuestion = mappedQuestions[0];
      if (firstQuestion?.header) title = firstQuestion.header;
      summary = firstQuestion
        ? sanitizeBoundedText(firstQuestion.question, 600, true)
        : "Worker is waiting for your input.";
    }
  } else {
    if (attention === "input") {
      inlineSubmitSupported = false;
    }
    summary =
      attention === "approval"
        ? "Worker requested approval to continue."
        : "Worker is waiting for your input.";
  }

  let built: PavraTaskPendingRequest = {
    requestId,
    attention,
    kind,
    title: title || "Approval needed",
    summary: sanitizeBoundedText(summary, 1_500, true),
    ...(commandText ? { command: commandText } : {}),
    ...(filePaths && filePaths.length > 0 ? { filePaths } : {}),
    ...(questions && questions.length > 0 ? { questions } : {}),
    ...(inlineSubmitSupported === false ? { inlineSubmitSupported: false } : {}),
  };

  // Enforce a guaranteed hard <= 8,192 UTF-8 byte cap so peer Noise frames stay safely under 64 KiB.
  if (pendingRequestWireBytes(built) > MAX_PENDING_REQUEST_WIRE_BYTES) {
    // 1. Drop option descriptions first (never mutates option labels or drops question IDs).
    if (built.questions) {
      built = {
        ...built,
        questions: built.questions.map((q) => ({
          ...q,
          ...(q.options ? { options: q.options.map((opt) => ({ label: opt.label })) } : {}),
        })),
      };
    }
  }
  if (pendingRequestWireBytes(built) > MAX_PENDING_REQUEST_WIRE_BYTES) {
    // 2. Shrink command, filePaths, and summary progressively using UTF-8 byte budgets.
    const { command: curCommand, filePaths: curFiles, ...rest } = built;
    const shrunkCommand = curCommand ? truncateUtf8Bytes(curCommand, 600) : undefined;
    const shrunkFiles = curFiles
      ?.slice(0, 6)
      .map((path) => truncateUtf8Bytes(path, 160))
      .filter(Boolean);
    built = {
      ...rest,
      summary: truncateUtf8Bytes(rest.summary, 600),
      ...(shrunkCommand ? { command: shrunkCommand } : {}),
      ...(shrunkFiles && shrunkFiles.length > 0 ? { filePaths: shrunkFiles } : {}),
    };
  }
  if (pendingRequestWireBytes(built) > MAX_PENDING_REQUEST_WIRE_BYTES && built.questions) {
    // 3. Shrink question headers/prompts while keeping every question ID and option label intact.
    built = {
      ...built,
      summary: truncateUtf8Bytes(built.summary, 240),
      questions: built.questions.map((q) => ({
        id: q.id,
        question: truncateUtf8Bytes(q.question, 160),
        ...(q.options ? { options: q.options.map((opt) => ({ label: opt.label })) } : {}),
        ...(q.multiSelect ? { multiSelect: true } : {}),
      })),
    };
  }
  if (pendingRequestWireBytes(built) > MAX_PENDING_REQUEST_WIRE_BYTES && built.questions) {
    // 4. If all required questions still cannot fit within 8 KiB, omit inline questions cleanly
    // rather than truncating required question IDs into an unsubmittable form.
    const { questions: _droppedQuestions, ...withoutQuestions } = built;
    built = {
      ...withoutQuestions,
      inlineSubmitSupported: false,
    };
  }
  // 5. Final guaranteed UTF-8 convergence loop (handles worst-case multibyte/escaped payloads).
  let fieldBudget = 320;
  while (pendingRequestWireBytes(built) > MAX_PENDING_REQUEST_WIRE_BYTES && fieldBudget >= 16) {
    const { command: curCmd, filePaths: curFiles, ...rest } = built;
    const nextCmd =
      curCmd && fieldBudget >= 64 ? truncateUtf8Bytes(curCmd, fieldBudget) : undefined;
    const nextFiles =
      curFiles && fieldBudget >= 128
        ? curFiles
            .slice(0, 3)
            .map((path) => truncateUtf8Bytes(path, Math.min(fieldBudget, 120)))
            .filter(Boolean)
        : undefined;
    built = {
      ...rest,
      title: truncateUtf8Bytes(rest.title, Math.min(fieldBudget, 120)) || "Approval",
      summary: truncateUtf8Bytes(rest.summary, fieldBudget),
      ...(nextCmd ? { command: nextCmd } : {}),
      ...(nextFiles && nextFiles.length > 0 ? { filePaths: nextFiles } : {}),
    };
    fieldBudget = Math.floor(fieldBudget / 2);
  }
  if (pendingRequestWireBytes(built) > MAX_PENDING_REQUEST_WIRE_BYTES) {
    built = {
      requestId: built.requestId,
      attention: built.attention,
      kind: built.kind,
      title: built.attention === "input" ? "Input needed" : "Approval needed",
      summary: "",
      ...(built.attention === "input" ? { inlineSubmitSupported: false } : {}),
    };
  }
  return built;
}

function blockingUserRuntimeRequest(
  request: OrchestrationV2PendingRuntimeRequestSummary | null,
): OrchestrationV2PendingRuntimeRequestSummary | null {
  if (request === null) return null;
  if (request.blocking === false) return null;
  if (request.kind === "dynamic_tool_call") return null;
  return request;
}

export function formatDirectWorkerPrompt(input: {
  readonly taskId: string;
  readonly text: string;
  readonly verbatimUserExcerpt?: string | undefined;
  readonly constraints?: readonly string[] | undefined;
  readonly acceptance?: readonly string[] | undefined;
}): string {
  const sections: string[] = [input.text.trim()];
  if (input.verbatimUserExcerpt?.trim()) {
    sections.push(`## Verbatim User Request\n${input.verbatimUserExcerpt.replace(/\s+$/, "")}`);
  }
  if (input.constraints && input.constraints.length > 0) {
    sections.push(
      `## Constraints\n${input.constraints.map((item) => `- ${item.replace(/\s+$/, "")}`).join("\n")}`,
    );
  }
  if (input.acceptance && input.acceptance.length > 0) {
    sections.push(
      `## Acceptance Criteria\n${input.acceptance.map((item) => `- ${item.replace(/\s+$/, "")}`).join("\n")}`,
    );
  }
  sections.push(workerDeliveryGuidance(input.taskId));
  return sections.join("\n\n");
}

async function isInsideProtectedRoots(
  workspaceRoot: string,
  protectedRoots: readonly string[],
): Promise<boolean> {
  if (!workspaceRoot.trim()) return true;
  const resolvedCandidate = NodePath.resolve(workspaceRoot);
  const realCandidate = await NodeFSP.realpath(resolvedCandidate).catch(() => resolvedCandidate);
  for (const root of protectedRoots) {
    const resolvedRoot = NodePath.resolve(root);
    const realRoot = await NodeFSP.realpath(resolvedRoot).catch(() => resolvedRoot);
    if (
      isSameOrInsideProjectPath(resolvedRoot, resolvedCandidate) ||
      isSameOrInsideProjectPath(realRoot, realCandidate)
    ) {
      return true;
    }
  }
  return false;
}

export const makeNativeTasks = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const assistant = yield* PavraAssistant;
  const network = assistant.network;
  const threads = yield* ThreadManagementService;
  const projects = yield* ProjectService;
  const launch = yield* ThreadLaunchService;
  const providers = yield* ProviderRegistry;
  const settings = yield* ServerSettingsService;
  const protectedRoots = [
    config.stateDir,
    config.secretsDir,
    NodePath.join(config.stateDir, "pavra"),
    workerSandboxRoot(config.baseDir),
  ] as const;

  const toDeliveryFailure = (cause: unknown) =>
    isTaskDeliveryError(cause)
      ? new OrchestratorMcpFailure({ code: cause.code, message: cause.message })
      : new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Pavra could not access the requested delivery file.",
        });

  function allowed(projectId: ProjectId) {
    return (
      !isPavraInternalProject(projectId) &&
      network !== null &&
      (network.role === "member" || network.role === "coordinator") &&
      (network.projects.includes("*") || network.projects.includes(projectId))
    );
  }

  const listAuthorizedProjectsWithRoots = Effect.fn("Pavra.listAuthorizedProjects")(function* () {
    if (!network) return [];
    const rows = yield* projects.listShells();
    const result: Array<{
      readonly projectId: ProjectId;
      readonly title: string;
      readonly workspaceRoot: string;
    }> = [];
    for (const row of rows) {
      if (!allowed(row.id) || row.archivedAt !== null) continue;
      const inProtected = yield* Effect.promise(() =>
        isInsideProtectedRoots(row.workspaceRoot, protectedRoots),
      );
      if (inProtected) continue;
      result.push({ projectId: row.id, title: row.title, workspaceRoot: row.workspaceRoot });
    }
    return result;
  });

  const list = Effect.map(listAuthorizedProjectsWithRoots(), (rows) =>
    rows.map(({ projectId, title }) => ({ projectId, title })),
  );

  const probe = Effect.fn("Pavra.probeHost")(function* () {
    if (!network) {
      return yield* denied("Bind this machine to a Pavra network first.");
    }
    const authorizedProjects = yield* listAuthorizedProjectsWithRoots();
    const liveProviders = yield* providers.getProviders;
    const os = yield* HostProcess.Platform;
    const arch = yield* HostProcess.Architecture;
    return yield* Effect.tryPromise({
      try: () =>
        collectMachineProbe({
          machineId: network.id,
          machineName: network.name,
          role: network.role,
          os,
          arch,
          authorizedProjects,
          providers: liveProviders,
        }),
      catch: () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Could not collect host probe facts.",
        }),
    });
  });

  const requireProject = Effect.fn("Pavra.requireProject")(function* (projectId: ProjectId) {
    if (!allowed(projectId)) {
      return yield* denied("That project is not authorized for Pavra tasks on this machine.");
    }
    const project = yield* projects.getById(projectId);
    if (
      Option.isNone(project) ||
      project.value.deletedAt !== null ||
      project.value.archivedAt !== null
    ) {
      return yield* denied("Use an active local project.");
    }
    const inProtected = yield* Effect.promise(() =>
      isInsideProtectedRoots(project.value.workspaceRoot, protectedRoots),
    );
    if (inProtected) {
      return yield* denied("Protected Pavra directories cannot be used as task projects.");
    }
    return project.value;
  });

  const resolveDirectModelSelection = Effect.fn("Pavra.resolveDirectModelSelection")(function* (
    projectId: ProjectId,
    project: Project | undefined,
    kind: "project" | "sandbox",
    requestedProviderInstanceId: string | undefined,
    requestedModel: string | undefined,
  ): Effect.fn.Return<ModelSelection, OrchestratorMcpFailure> {
    const serverSettings = yield* settings.getSettings.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Could not read target machine settings", { cause }),
      ),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Could not read target machine settings.",
          }),
      ),
    );
    const projectSettings = resolveProjectSettings(serverSettings, projectId, project).settings;
    const liveProviders = yield* providers.getProviders;

    if (requestedProviderInstanceId === undefined && requestedModel === undefined) {
      return initialSelection(
        { projectId },
        projectSettings,
        liveProviders,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
    }

    const isUsable = (entry: (typeof liveProviders)[number]) =>
      entry.enabled &&
      entry.installed &&
      entry.auth.status !== "unauthenticated" &&
      isProviderAvailable(entry) &&
      (kind === "sandbox" ||
        resolveProjectProviderInstanceEnabled(projectSettings, projectId, entry.instanceId));

    const usable = liveProviders.filter(isUsable);

    if (requestedProviderInstanceId !== undefined) {
      const target = liveProviders.find(
        (entry) => entry.instanceId === requestedProviderInstanceId,
      );
      if (!target || !isUsable(target)) {
        return yield* badRequest(
          `Requested provider "${requestedProviderInstanceId}" is not available on this machine. Never substituting another account.`,
        );
      }
      if (requestedModel !== undefined) {
        const matched = target.models.find((entry) => entry.slug === requestedModel);
        if (!matched) {
          return yield* badRequest(
            `Requested model "${requestedModel}" is not available on provider "${requestedProviderInstanceId}" on this machine.`,
          );
        }
        return { instanceId: target.instanceId, model: matched.slug };
      }
      const defaultSlug =
        target.models.find((entry) => entry.isDefault && !entry.isCustom)?.slug ??
        target.models[0]?.slug ??
        DEFAULT_MODEL_BY_PROVIDER[target.driver];
      if (!defaultSlug) {
        return yield* badRequest(
          `Requested provider "${requestedProviderInstanceId}" has no available models on this machine.`,
        );
      }
      return { instanceId: target.instanceId, model: defaultSlug };
    }

    // requestedModel !== undefined && requestedProviderInstanceId === undefined
    const matchingProviders = usable.filter((entry) =>
      entry.models.some((model) => model.slug === requestedModel),
    );
    if (matchingProviders.length === 0) {
      return yield* badRequest(
        `Requested model "${requestedModel}" is not available on any enabled provider on this machine.`,
      );
    }
    if (matchingProviders.length === 1) {
      const only = matchingProviders[0]!;
      return { instanceId: only.instanceId, model: requestedModel! };
    }
    const preferredInstance = projectSettings.defaultModelSelection?.instanceId;
    const preferredMatch =
      preferredInstance !== undefined
        ? matchingProviders.find((entry) => entry.instanceId === preferredInstance)
        : undefined;
    if (preferredMatch) {
      return { instanceId: preferredMatch.instanceId, model: requestedModel! };
    }
    return yield* badRequest(
      `Requested model "${requestedModel}" matches multiple providers (${matchingProviders.map((entry) => entry.instanceId).join(", ")}). Specify providerInstanceId explicitly.`,
    );
  });

  const prepareSandboxProject = Effect.fn("Pavra.prepareSandboxProject")(function* (
    workerId: string,
  ) {
    const projectId = workerProjectId(workerId);
    const existingBefore = yield* projects.getById(projectId, { includeDeleted: true });
    const createdProject = Option.isNone(existingBefore);
    const workspaceRoot = yield* Effect.tryPromise({
      try: () => workerHome(config.baseDir, workerId, true),
      catch: (cause) =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: isAssistantFileError(cause)
            ? cause.message
            : "Could not initialize isolated worker directory.",
        }),
    });
    const project = Option.isSome(existingBefore)
      ? existingBefore.value
      : (yield* projects
          .bootstrap({
            projectId,
            commandId: CommandId.make("pavra-worker-open-" + workerId),
            title: "Pavra worker",
            workspaceRoot,
          })
          .pipe(
            Effect.onError(() =>
              Effect.tryPromise({
                try: () => NodeFSP.rm(workspaceRoot, { recursive: true, force: true }),
                catch: () => undefined,
              }).pipe(Effect.ignore),
            ),
          )).project;
    if (
      project.id !== projectId ||
      project.workspaceRoot !== workspaceRoot ||
      project.deletedAt !== null ||
      project.archivedAt !== null
    ) {
      return yield* denied("Isolated worker sandbox directory is unavailable.");
    }
    return { project, workspaceRoot, createdSandbox: createdProject };
  });

  const cleanupSandboxWorker = Effect.fn("Pavra.cleanupSandboxWorker")(function* (
    workerId: string,
  ) {
    const projectId = workerProjectId(workerId);
    yield* projects
      .delete({
        commandId: CommandId.make("pavra-worker-prune-" + workerId),
        projectId,
        force: true,
        allowReservedPavraWorkerDelete: true,
      })
      .pipe(Effect.ignore);
    yield* Effect.tryPromise({
      try: async () => {
        const dir = await workerHome(config.baseDir, workerId, false);
        await NodeFSP.rm(dir, { recursive: true, force: true });
      },
      catch: () => undefined,
    }).pipe(Effect.ignore);
  });

  const tell = Effect.fn("Pavra.deliver")(function* (
    role: AgentRole,
    threadId: ThreadId,
    key: string,
    text: string,
    options?: { readonly verifyOriginThreadId?: ThreadId },
  ) {
    let projectId: ProjectId;
    let resolvedBinding: { readonly id: string; readonly threadId: ThreadId } | null = null;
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
      resolvedBinding = conversation.value.binding;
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
    if (options?.verifyOriginThreadId && resolvedBinding) {
      const origin = yield* assistant
        .resolvePersonalConversation(options.verifyOriginThreadId)
        .pipe(Effect.option);
      if (
        Option.isNone(origin) ||
        origin.value.archived ||
        origin.value.binding.id !== resolvedBinding.id ||
        origin.value.binding.threadId !== resolvedBinding.threadId
      ) {
        return yield* denied("Originating side chat is no longer active.");
      }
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

  const resolveWorkerRuntimeMode = Effect.fn("Pavra.resolveWorkerRuntimeMode")(function* (
    requested: PavraWorkerAutonomy | undefined,
    providerInstanceId?: string,
  ) {
    const liveProviders = yield* providers.getProviders;
    const provider =
      providerInstanceId !== undefined
        ? liveProviders.find((entry) => entry.instanceId === providerInstanceId)
        : undefined;
    const clamped = clampWorkerAutonomy(
      requested,
      settings.managedPolicy?.limits?.maxRuntimeMode,
      provider?.supportedRuntimeModes,
    );
    if (clamped === null) {
      return yield* denied(
        "The selected provider does not support a runtime mode allowed by this machine's policy.",
      );
    }
    return clamped;
  });

  const validateDirectDispatch = Effect.fn("Pavra.validateDirectDispatch")(function* (input: {
    readonly id: string;
    readonly kind: "project" | "sandbox";
    readonly projectId?: ProjectId | undefined;
    readonly requestedProviderInstanceId?: string | undefined;
    readonly requestedModel?: string | undefined;
    readonly autonomy?: PavraWorkerAutonomy | undefined;
  }) {
    if (!network) return yield* denied("Bind this machine to a Pavra network first.");
    if (input.kind === "project") {
      const project = yield* requireProject(input.projectId!);
      const modelSelection = yield* resolveDirectModelSelection(
        project.id,
        project,
        "project",
        input.requestedProviderInstanceId,
        input.requestedModel,
      );
      const runtimeMode = yield* resolveWorkerRuntimeMode(
        input.autonomy,
        modelSelection.instanceId,
      );
      return { project, modelSelection, runtimeMode, createdSandbox: false };
    }
    // Validate explicit provider/model and runtime mode policy BEFORE creating the sandbox dir or project row.
    const sandboxProjectId = workerProjectId(input.id);
    const modelSelection = yield* resolveDirectModelSelection(
      sandboxProjectId,
      undefined,
      "sandbox",
      input.requestedProviderInstanceId,
      input.requestedModel,
    );
    const runtimeMode = yield* resolveWorkerRuntimeMode(input.autonomy, modelSelection.instanceId);
    const { project, createdSandbox } = yield* prepareSandboxProject(input.id);
    return { project, modelSelection, runtimeMode, createdSandbox };
  });

  const startDirectWorker = Effect.fn("Pavra.startDirectWorker")(function* (
    record: DirectWorkerRecord,
    preValidated?: {
      readonly project: Project;
      readonly modelSelection: ModelSelection;
      readonly runtimeMode: RuntimeMode;
    },
  ) {
    if (!network) return yield* denied("Bind this machine to a Pavra network first.");
    const { project, modelSelection, runtimeMode } =
      preValidated ??
      (yield* validateDirectDispatch({
        id: record.id,
        kind: record.kind,
        ...(record.kind === "project" ? { projectId: record.projectId } : {}),
        ...(record.requestedProviderInstanceId !== undefined
          ? { requestedProviderInstanceId: record.requestedProviderInstanceId }
          : {}),
        ...(record.requestedModel !== undefined ? { requestedModel: record.requestedModel } : {}),
        ...(record.autonomy !== undefined ? { autonomy: record.autonomy } : {}),
      }));
    const commandId = command(record.activeRequestKey);
    const existing = yield* threads.getThreadShell(record.threadId);
    if (existing || (yield* threads.hasReceipt(commandId))) {
      if (
        existing?.projectId === project.id &&
        existing.worktreePath === null &&
        (yield* threads.hasReceipt(commandId))
      ) {
        const { runs } = yield* threads.getThreadRecords(record.threadId, ["runs"]);
        if (currentRun(runs, message(record.activeRequestKey))) {
          return { runtimeMode: existing.runtimeMode };
        }
      }
      return yield* denied("An earlier worker launch needs review. No second worker was started.");
    }
    const brief = formatDirectWorkerPrompt({
      taskId: record.id,
      text: record.text,
      verbatimUserExcerpt: record.verbatimUserExcerpt,
      constraints: record.constraints,
      acceptance: record.acceptance,
    });
    const titlePrefix = `@${record.workerName}`;
    const summary = summarizeTaskTitle(record.text);
    const title = `${titlePrefix} · ${summary}`.slice(0, 120);
    yield* launch
      .launch({
        threadId: record.threadId,
        commandId,
        projectId: project.id,
        title,
        titleRenamed: true,
        modelSelection,
        runtimeMode,
        interactionMode: modes.interactionMode,
        workspaceStrategy: { type: "root" },
        createdBy: "agent",
        creationSource: "server",
        pavraWorker: {
          workerName: record.workerName,
          taskId: record.id,
          machineId: network.id,
          kind: record.kind,
        },
        initialMessage: {
          messageId: message(record.activeRequestKey),
          text: brief,
          attachments: [],
        },
      })
      .pipe(Effect.provideService(AllowPavraThreadCreate, true));
    return { runtimeMode };
  });

  const sendDirectFollowUp = Effect.fn("Pavra.sendDirectFollowUp")(function* (
    record: DirectWorkerRecord,
    requestKey: string,
    text: string,
    options?: {
      readonly roomTrigger?: DirectWorkerRoomTrigger | undefined;
      readonly requireNonTerminal?: boolean | undefined;
    },
  ) {
    if (!network) return yield* denied("Bind this machine to a Pavra network first.");
    const shell = yield* threads.getThreadShell(record.threadId);
    if (
      !shell ||
      shell.deletedAt !== null ||
      shell.projectId !== record.projectId ||
      shell.worktreePath !== null
    ) {
      return yield* denied("Worker thread is no longer available.");
    }
    if (record.kind === "project") {
      yield* requireProject(record.projectId);
    } else {
      const sandboxDir = yield* Effect.tryPromise({
        try: () => workerHome(config.baseDir, record.id, false),
        catch: () => denied("Isolated worker directory is unavailable."),
      });
      const project = yield* projects.getById(record.projectId);
      if (
        Option.isNone(project) ||
        project.value.deletedAt !== null ||
        project.value.archivedAt !== null ||
        project.value.workspaceRoot !== sandboxDir
      ) {
        return yield* denied("Isolated worker directory is unavailable.");
      }
    }
    const isTerminalRun = (status: OrchestrationV2Run["status"] | undefined): boolean =>
      status === "completed" ||
      status === "failed" ||
      status === "interrupted" ||
      status === "cancelled" ||
      status === "rolled_back";
    const { runs: liveRuns } = yield* threads.getThreadRecords(record.threadId, ["runs"]);
    const activeRun = currentRun(liveRuns, message(record.activeRequestKey));
    const blockingPendingReq = blockingUserRuntimeRequest(shell.pendingRuntimeRequest);
    if (blockingPendingReq !== null || activeRun?.status === "waiting") {
      return yield* badRequest(
        "This worker is waiting for approval or input. Respond in the worker thread or cancel it before sending a follow-up.",
      );
    }
    if (options?.requireNonTerminal === true && isTerminalRun(activeRun?.status)) {
      return { settledBeforeSend: true as const };
    }
    if (shell.archivedAt !== null) {
      yield* threads.dispatch({
        type: "thread.unarchive",
        commandId: command("unarchive-" + requestKey),
        threadId: record.threadId,
      });
    }
    const commandId = command(requestKey);
    if (yield* threads.hasReceipt(commandId)) {
      const { runs } = yield* threads.getThreadRecords(record.threadId, ["runs"]);
      if (currentRun(runs, message(requestKey))) {
        return { settledBeforeSend: false as const, runtimeMode: shell.runtimeMode };
      }
      return yield* denied("The previous follow-up delivery cannot be confirmed.");
    }
    if (options?.requireNonTerminal === true) {
      const { runs: postReceiptRuns } = yield* threads.getThreadRecords(record.threadId, ["runs"]);
      const postActiveRun = currentRun(postReceiptRuns, message(record.activeRequestKey));
      if (postActiveRun?.status === "waiting") {
        return yield* badRequest(
          "This worker is waiting for approval or input. Respond in the worker thread or cancel it before sending a follow-up.",
        );
      }
      if (isTerminalRun(postActiveRun?.status)) {
        return { settledBeforeSend: true as const };
      }
    }
    const deliveredText = (() => {
      if (options?.roomTrigger?.authorKind !== "member") return text;
      const safeTitle = quoteSlashCommands(
        options.roomTrigger.roomTitle.replace(/[\r\n]+/g, " ").trim(),
      );
      const prefix = `[Family member request in ${JSON.stringify(safeTitle)}]`;
      return text.startsWith(prefix) ? text : `${prefix}\n\n${text}`;
    })();
    const effectiveMode = yield* resolveWorkerRuntimeMode(
      record.autonomy ?? shell.runtimeMode,
      shell.providerInstanceId,
    );
    if (isRuntimeModeAbove(shell.runtimeMode, effectiveMode)) {
      // Policy tightened or autonomy lowered: clamp shell.runtimeMode downward and fail closed if it fails.
      yield* threads
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: command("autonomy-clamp-" + requestKey),
          threadId: record.threadId,
          runtimeMode: effectiveMode,
        })
        .pipe(
          Effect.mapError(() =>
            denied("Could not lower worker runtime mode to match this machine's policy."),
          ),
        );
    } else if (isRuntimeModeAbove(effectiveMode, shell.runtimeMode)) {
      yield* threads
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: command("autonomy-sync-" + requestKey),
          threadId: record.threadId,
          runtimeMode: effectiveMode,
        })
        .pipe(Effect.ignore);
    }
    const followUpModeLimit = {
      runtimeMode: effectiveMode,
      interactionMode: modes.interactionMode,
    } as const;
    yield* threads
      .sendToThread({
        commandId,
        projectId: record.projectId,
        threadId: record.threadId,
        messageId: message(requestKey),
        text: deliveredText,
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(Effect.provideService(DispatchModeLimit, followUpModeLimit));
    return { settledBeforeSend: false as const, runtimeMode: effectiveMode };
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
    yield* launch
      .launch({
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
      })
      .pipe(Effect.provideService(AllowPavraThreadCreate, true));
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

  // Untraced: shared helper for direct 2-tier worker deliveries (both project and sandbox).
  const resolveDirectDeliveryWorker = Effect.fnUntraced(function* (
    record: DirectWorkerRecord,
  ): Effect.fn.Return<ResolvedDeliveryWorker | null> {
    if (!record.started) return null;
    let allowedSandboxRoot: string | undefined;
    if (record.kind === "project") {
      if (!allowed(record.projectId)) return null;
    } else {
      const sandboxDir = yield* Effect.tryPromise({
        try: () => workerHome(config.baseDir, record.id, false),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null));
      if (!sandboxDir) return null;
      allowedSandboxRoot = sandboxDir;
    }
    const project = yield* projects.getById(record.projectId).pipe(Effect.option);
    if (
      Option.isNone(project) ||
      Option.isNone(project.value) ||
      project.value.value.deletedAt !== null ||
      project.value.value.archivedAt !== null
    ) {
      return null;
    }
    if (
      allowedSandboxRoot !== undefined &&
      project.value.value.workspaceRoot !== allowedSandboxRoot
    ) {
      return null;
    }
    const shell = yield* threads.getThreadShell(record.threadId).pipe(Effect.option);
    if (
      Option.isNone(shell) ||
      !shell.value ||
      shell.value.deletedAt !== null ||
      shell.value.projectId !== record.projectId ||
      shell.value.worktreePath !== null
    ) {
      return null;
    }
    const projection = yield* threads.getThreadProjection(record.threadId).pipe(Effect.option);
    if (Option.isNone(projection)) return null;
    const run = currentRun(projection.value.runs, message(record.activeRequestKey));
    if (!run || !isSettled(run) || run.status === "cancelled" || run.status === "rolled_back") {
      return null;
    }
    const attachments = projection.value.messages.flatMap((m) =>
      m.runId === run.id && m.role === "assistant" && !m.streaming ? m.attachments : [],
    );
    return {
      request: record.activeRequestKey,
      threadId: record.threadId,
      projectId: record.projectId,
      workspaceRoot: project.value.value.workspaceRoot,
      attachments,
      ...(allowedSandboxRoot !== undefined ? { allowedSandboxRoot } : {}),
    };
  });

  const inspectDirectWorker = Effect.fn("Pavra.inspectDirectWorker")(function* (
    record: DirectWorkerRecord,
  ) {
    const shell = yield* threads.getThreadShell(record.threadId);
    if (!shell || shell.deletedAt !== null || shell.projectId !== record.projectId) {
      return {
        state: "unavailable" as const,
        done: true,
        summary: "Worker thread unavailable.",
        pendingAttention: undefined as PavraTaskPendingAttention | undefined,
        pendingRequest: undefined as PavraTaskPendingRequest | undefined,
        deliverableFiles: [] as readonly string[],
      };
    }
    const projection = yield* threads.getThreadProjection(record.threadId);
    const run = currentRun(projection.runs, message(record.activeRequestKey));
    if (!run) {
      return {
        state: "unconfirmed" as const,
        done: true,
        summary: "The worker run could not be confirmed.",
        pendingAttention: undefined as PavraTaskPendingAttention | undefined,
        pendingRequest: undefined as PavraTaskPendingRequest | undefined,
        deliverableFiles: [] as readonly string[],
      };
    }
    const reply = projection.messages.findLast(
      (m) => m.runId === run.id && m.role === "assistant" && !m.streaming,
    );
    const done = isSettled(run);
    const pendingReq = blockingUserRuntimeRequest(shell.pendingRuntimeRequest);
    let pendingAttention: PavraTaskPendingAttention | undefined;
    let pendingRequest: PavraTaskPendingRequest | undefined;
    if (!done) {
      if (pendingReq !== null) {
        pendingAttention = APPROVAL_REQUEST_KINDS.has(pendingReq.kind) ? "approval" : "input";
        // Never relay userOnly secret/link cards into approval banners; those stay on the worker thread.
        if (pendingReq.userOnly !== true) {
          const liveReq = (projection.runtimeRequests ?? []).find(
            (candidate) => candidate.id === pendingReq.id && candidate.status === "pending",
          );
          if (liveReq) {
            const turnItem = (projection.turnItems ?? []).findLast(
              (item) =>
                (item.type === "approval_request" || item.type === "user_input_request") &&
                item.requestId === liveReq.id,
            );
            pendingRequest = sanitizeWorkerPendingRequest(liveReq, turnItem);
          }
        }
      } else if (run.status === "waiting") {
        pendingAttention = "input";
      }
    }
    const effectiveState =
      !done && (run.status === "waiting" || pendingReq !== null)
        ? ("waiting" as const)
        : run.status;
    let deliverableFiles: readonly string[] = [];
    if (done && run.status === "completed" && shell.worktreePath === null) {
      const resolved = yield* resolveDirectDeliveryWorker(record);
      if (resolved) {
        deliverableFiles = yield* Effect.tryPromise({
          try: () =>
            listWorkerDeliverableFileNames({
              taskId: record.id,
              worker: resolved,
              attachmentsDir: config.attachmentsDir,
              protectedRoots,
            }),
          catch: () => [] as readonly string[],
        }).pipe(
          Effect.map((files) => files.slice(0, PAVRA_TASK_DELIVERIES_MAX)),
          Effect.orElseSucceed(() => [] as readonly string[]),
        );
      }
    }
    const summaryText =
      reply?.text.trim().slice(0, 8000) ||
      (run.status === "completed"
        ? "Completed."
        : run.status === "cancelled" || run.status === "interrupted"
          ? "Cancelled."
          : shell.lastError?.trim().slice(0, 1000) || "Worker run failed.");
    return {
      state: effectiveState,
      done,
      summary: summaryText,
      pendingAttention,
      pendingRequest,
      deliverableFiles,
    };
  });

  const respondDirectWorker = Effect.fn("Pavra.respondDirectWorker")(function* (
    record: DirectWorkerRecord,
    input: {
      readonly requestId: string;
      readonly decision?: PavraTaskRespondDecision | undefined;
      readonly answers?: PavraTaskRespondAnswers | undefined;
    },
  ) {
    if (!network) return yield* denied("Bind this machine to a Pavra network first.");
    const shell = yield* threads.getThreadShell(record.threadId);
    if (
      !shell ||
      shell.deletedAt !== null ||
      shell.projectId !== record.projectId ||
      shell.worktreePath !== null
    ) {
      return yield* denied("Worker thread is no longer available.");
    }
    if (record.kind === "project") {
      yield* requireProject(record.projectId);
    } else {
      const sandboxDir = yield* Effect.tryPromise({
        try: () => workerHome(config.baseDir, record.id, false),
        catch: () => denied("Isolated worker directory is unavailable."),
      });
      const project = yield* projects.getById(record.projectId);
      if (
        Option.isNone(project) ||
        project.value.deletedAt !== null ||
        project.value.archivedAt !== null ||
        project.value.workspaceRoot !== sandboxDir
      ) {
        return yield* denied("Isolated worker directory is unavailable.");
      }
    }
    if (
      shell.pendingRuntimeRequest?.id === input.requestId &&
      shell.pendingRuntimeRequest.userOnly === true
    ) {
      return yield* denied("This request must be answered directly inside the worker thread.");
    }
    const projection = yield* threads.getThreadProjection(record.threadId);
    const activeRun = currentRun(projection.runs, message(record.activeRequestKey));
    if (!activeRun || isSettled(activeRun)) {
      return yield* badRequest("This worker turn is no longer active.");
    }
    const liveReq = projection.runtimeRequests.find(
      (candidate) => candidate.id === input.requestId && candidate.status === "pending",
    );
    const liveReqKindStr = liveReq ? (liveReq.kind as string) : "";
    const liveReqUserOnly =
      liveReq !== undefined &&
      "userOnly" in liveReq &&
      (liveReq as { readonly userOnly?: unknown }).userOnly === true;
    if (
      liveReqUserOnly ||
      liveReqKindStr === "secret_request" ||
      liveReqKindStr === "link_request"
    ) {
      return yield* denied("This request must be answered directly inside the worker thread.");
    }
    if (
      !liveReq ||
      (shell.pendingRuntimeRequest !== null && shell.pendingRuntimeRequest.id !== liveReq.id) ||
      (activeRun.rootNodeId !== null &&
        typeof liveReq.nodeId === "string" &&
        liveReq.nodeId !== activeRun.rootNodeId) ||
      liveReq.kind === "dynamic_tool_call" ||
      liveReq.kind === "auth_refresh" ||
      liveReq.responseCapability.type === "not_resumable"
    ) {
      return yield* badRequest("This worker request is no longer pending or does not match.");
    }

    const turnItem = projection.turnItems.findLast(
      (item) =>
        (item.type === "approval_request" || item.type === "user_input_request") &&
        item.requestId === liveReq.id,
    );
    if (
      turnItem !== undefined &&
      typeof turnItem.runId === "string" &&
      turnItem.runId !== activeRun.id
    ) {
      return yield* badRequest("This worker request does not belong to the active turn.");
    }

    const liveProviders = yield* providers.getProviders;
    const provider = liveProviders.find((entry) => entry.instanceId === shell.providerInstanceId);
    const maxRuntimeMode = settings.managedPolicy?.limits?.maxRuntimeMode;
    const clampedCurrent = clampWorkerAutonomy(
      record.autonomy ?? shell.runtimeMode,
      maxRuntimeMode,
      provider?.supportedRuntimeModes,
    );

    if (liveReq.kind === "user_input") {
      if (input.answers !== undefined) {
        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: command(taskKey("respond", record.id, input.requestId)),
          threadId: record.threadId,
          requestId: liveReq.id,
          answers: input.answers,
          createdBy: "user",
          creationSource: "server",
        });
        return {
          autonomy: clampedCurrent ?? ("approval-required" as const),
        };
      }
      if (input.decision === "deny") {
        if (liveReq.responseCapability.type === "message") {
          yield* threads.dispatch({
            type: "thread.user-input.dismiss",
            commandId: command(taskKey("dismiss", record.id, input.requestId)),
            threadId: record.threadId,
            requestId: liveReq.id,
          });
        } else {
          yield* threads.dispatch({
            type: "runtime-request.respond",
            commandId: command(taskKey("respond", record.id, input.requestId)),
            threadId: record.threadId,
            requestId: liveReq.id,
            decision: "cancel",
            createdBy: "user",
            creationSource: "server",
          });
        }
        return {
          autonomy: clampedCurrent ?? ("approval-required" as const),
        };
      }
      return yield* badRequest("Provide answers for this worker input request.");
    }

    if (input.decision === undefined) {
      return yield* badRequest("Provide an approval decision for this worker request.");
    }
    const availableDecisions =
      turnItem?.type === "approval_request" && turnItem.options?.length
        ? new Set(turnItem.options.map((opt) => opt.decision))
        : null;

    // Compute policy-clamped targetMode FIRST so approve_for_task NEVER sends acceptForSession
    // when managedPolicy or provider capabilities restrict the worker to approval-required (or clamping fails).
    const clampedAuto =
      input.decision === "approve_for_task"
        ? clampWorkerAutonomy("auto", maxRuntimeMode, provider?.supportedRuntimeModes)
        : null;
    const allowSessionApproval =
      input.decision === "approve_for_task" &&
      clampedAuto !== null &&
      clampedAuto !== "approval-required";
    const targetMode: RuntimeMode = allowSessionApproval
      ? clampedCurrent !== null && isRuntimeModeAbove(clampedCurrent, clampedAuto)
        ? clampedCurrent
        : clampedAuto
      : (clampedCurrent ?? "approval-required");

    const mappedDecision: ProviderApprovalDecision =
      input.decision === "deny"
        ? "decline"
        : allowSessionApproval
          ? availableDecisions === null || availableDecisions.has("acceptForSession")
            ? "acceptForSession"
            : "accept"
          : "accept";

    yield* threads.dispatch({
      type: "runtime-request.respond",
      commandId: command(taskKey("respond", record.id, input.requestId)),
      threadId: record.threadId,
      requestId: liveReq.id,
      decision: mappedDecision,
      createdBy: "user",
      creationSource: "server",
    });

    if (input.decision === "approve_for_task") {
      if (isRuntimeModeAbove(shell.runtimeMode, targetMode)) {
        yield* threads
          .dispatch({
            type: "thread.runtime-mode.set",
            commandId: command(taskKey("autonomy-clamp", record.id, input.requestId)),
            threadId: record.threadId,
            runtimeMode: targetMode,
          })
          .pipe(Effect.ignore);
      } else if (isRuntimeModeAbove(targetMode, shell.runtimeMode)) {
        // Apply immediately when the provider supports in-session runtime mode switches;
        // otherwise keep the grant on DirectWorkerRecord so follow-ups inherit it.
        yield* threads
          .dispatch({
            type: "thread.runtime-mode.set",
            commandId: command(taskKey("autonomy", record.id, input.requestId)),
            threadId: record.threadId,
            runtimeMode: targetMode,
          })
          .pipe(Effect.ignore);
      }
    }
    return { autonomy: targetMode };
  });

  const archiveSettledDirectWorker = Effect.fn("Pavra.archiveSettledDirectWorker")(function* (
    threadId: ThreadId,
    archiveKey: string,
  ) {
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    if (
      !shell ||
      shell.deletedAt !== null ||
      shell.archivedAt !== null ||
      shell.activeRunId !== null
    ) {
      return;
    }
    yield* threads
      .dispatch({
        type: "thread.archive",
        commandId: command("archive-" + archiveKey),
        threadId,
      })
      .pipe(Effect.ignore);
  });

  const prepareDirectDeliveries = Effect.fn("Pavra.prepareDirectDeliveries")(function* (
    record: DirectWorkerRecord,
    fileNames: readonly string[],
  ) {
    if (!network) return yield* denied("Bind this machine to a Pavra network first.");
    const resolved = yield* resolveDirectDeliveryWorker(record);
    if (!resolved) {
      return {
        deliveries: [] as readonly PavraTaskDelivery[],
        deliverySources: [] as readonly DeliverySource[],
      };
    }
    return yield* Effect.tryPromise({
      try: () =>
        prepareTaskDeliveries({
          taskId: record.id,
          fileNames: fileNames.slice(0, PAVRA_TASK_DELIVERIES_MAX),
          workers: [resolved],
          attachmentsDir: config.attachmentsDir,
          protectedRoots,
        }),
      catch: toDeliveryFailure,
    });
  });

  const readDirectDeliveryChunk = Effect.fn("Pavra.readDirectDeliveryChunk")(function* (input: {
    readonly record: DirectWorkerRecord;
    readonly delivery: PavraTaskDelivery;
    readonly source: DeliverySource;
    readonly offset: number;
  }) {
    if (!network) return yield* denied("Bind this machine to a Pavra network first.");
    const resolved = yield* resolveDirectDeliveryWorker(input.record);
    if (!resolved) {
      return yield* denied("Delivery worker or project is no longer authorized.");
    }
    return yield* Effect.tryPromise({
      try: () =>
        readVerifiedDeliveryChunk({
          taskId: input.record.id,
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

  const interruptDirectWorker = Effect.fn("Pavra.interruptDirectWorker")(function* (
    record: DirectWorkerRecord,
  ) {
    const keys = new Set<string>([
      taskKey("direct-start", record.id),
      record.activeRequestKey,
      ...(record.followUps ?? []).map((entry) => entry.key),
    ]);
    let allSettled = true;
    for (const key of keys) {
      const done = yield* interrupt(record.threadId, key);
      if (!done) allSettled = false;
    }
    return allSettled;
  });

  const hasThreadShell = Effect.fn("Pavra.hasThreadShell")(function* (threadId: ThreadId) {
    return (
      (yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null))) !== null
    );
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
    probe,
    requireProject,
    tell,
    validateDirectDispatch,
    startDirectWorker,
    sendDirectFollowUp,
    inspectDirectWorker,
    respondDirectWorker,
    archiveSettledDirectWorker,
    cleanupSandboxWorker,
    hasThreadShell,
    interruptDirectWorker,
    prepareDirectDeliveries,
    readDirectDeliveryChunk,
    start,
    inspect,
    prepareDeliveries,
    readDeliveryChunk,
    interrupt,
    notificationRuns,
    workerLinks,
  };
});
