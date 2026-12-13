import {
  CommandId,
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  type ModelSelection,
  OrchestrationDispatchCommandError,
  type PavraAssistantRequest,
  type PavraAssistantSnapshot,
  ProviderInstanceId,
  type ThreadId,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings,
  type ServerConfig as ClientServerConfig,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { ServerConfig } from "../config.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  isAssistantFileError,
  assistantHome,
  type AgentRole,
  type Binding,
  newBinding,
} from "./assistantHome.ts";

import { readNetwork, type PavraNetwork } from "./network.ts";

export class PavraAssistant extends Context.Service<
  PavraAssistant,
  {
    readonly network: PavraNetwork | null;
    readonly provision: Effect.Effect<void, OrchestrationDispatchCommandError>;
    readonly features: () => Pick<ClientServerConfig, "pavraMachine" | "pavraAssistant">;
    readonly resolve: (
      role: AgentRole,
    ) => Effect.Effect<Binding, OrchestrationDispatchCommandError>;
    readonly request: (
      input: PavraAssistantRequest,
    ) => Effect.Effect<PavraAssistantSnapshot, OrchestrationDispatchCommandError>;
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

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const projects = yield* ProjectService;
  const threads = yield* ThreadManagementService;
  const launch = yield* ThreadLaunchService;
  const providers = yield* ProviderRegistry;
  const serverSettings = yield* ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const network = yield* Effect.promise(() => readNetwork(config.stateDir));
  let supervisor: Binding | null = null;
  // One permit for the server, shared by every socket and device.
  const serial = yield* Semaphore.make(1);

  const open = Effect.fn("PavraAssistant.open")(function* (
    role: AgentRole,
    initialTitle: string | undefined,
  ) {
    const home = assistantHome(config.stateDir, role);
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
      const settings = resolveProjectSettings(
        yield* serverSettings.getSettings,
        project.id,
        project,
      ).settings;
      yield* launch.launch({
        commandId: createCommandId(binding.threadId),
        projectId: project.id,
        threadId: binding.threadId,
        title: initialTitle?.trim() || (role === "personal" ? "Personal assistant" : "Supervisor"),
        titleRenamed: true,
        modelSelection: initialSelection(
          binding,
          settings,
          yield* providers.getProviders,
          DateTime.toEpochMillis(yield* DateTime.now),
        ),
        runtimeMode: "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: "server",
      });
    } else if (thread.archivedAt !== null) {
      yield* threads.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make(yield* random.uuidV4()),
        threadId: thread.id,
      });
    }
    return binding.launched
      ? binding
      : yield* files(() => home.storeBinding({ ...binding, launched: true }));
  });

  const toDispatchError = (error: unknown) =>
    isDispatchFailure(error)
      ? error
      : failed(
          "Pavra could not open this assistant. Check the project and model settings and try again.",
        );

  // Provisioning runs during binding/startup. An RPC or an agent can only address a supervisor
  // that is already present on this machine.
  const provision = Effect.gen(function* () {
    if (!network) return;
    supervisor = yield* open("supervisor", network.name + " · Supervisor");
  }).pipe(serial.withPermits(1), Effect.mapError(toDispatchError));

  const resolve = Effect.fn("PavraAssistant.resolve")(function* (role: AgentRole) {
    if (role === "personal" && network?.role === "member") {
      return yield* failed("Open the personal assistant on the coordinator.");
    }
    const home = assistantHome(config.stateDir, role);
    const binding = yield* files(home.readBinding);
    if (
      !binding?.launched ||
      (role === "supervisor" && supervisor?.threadId !== binding.threadId)
    ) {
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
    return binding;
  }, Effect.mapError(toDispatchError));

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
      const memory = yield* files(() =>
        input.action === "save"
          ? home.saveMemory(binding, input.revision, input.content)
          : home.readMemory(binding),
      );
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
  return PavraAssistant.of({
    request,
    provision,
    network,
    resolve,
    features: () => ({
      ...(network?.role === "member" ? {} : { pavraAssistant: true as const }),
      ...(network && supervisor
        ? {
            pavraMachine: {
              role: network.role,
              name: network.name,
              supervisorThreadId: supervisor.threadId,
              relayOrigin: network.origin,
            },
          }
        : {}),
    }),
  });
});

export const layer = Layer.effect(PavraAssistant, make);
