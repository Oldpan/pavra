import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import type { AssistantDigest } from "@t3tools/provider-core/server/textGeneration";
import { resolveAssistantModel } from "@t3tools/shared/pavra/assistantModel";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";

export class JournalWriter extends Context.Service<
  JournalWriter,
  {
    readonly write: (
      projectId: ProjectId,
      prompt: string,
      mainThreadId?: ThreadId,
    ) => Effect.Effect<readonly AssistantDigest[] | null>;
  }
>()("t3/pavra/JournalWriter") {}

// Use only the selected assistant account (honoring Phase 1A Main Chat live provider/model
// switches when configured, falling back to settings.pavraAssistantModel). The generic text
// generator can fall back to an unrelated account and is therefore unsuitable for private journals.
const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const registry = yield* ProviderInstanceRegistry;
  const providers = yield* ProviderRegistry;
  const settingsService = yield* ServerSettingsService;
  const installations = yield* ProviderInstallationGate.ProviderInstallationGate;
  const threadsOpt = yield* Effect.serviceOption(ThreadManagementService);

  const selected = Effect.fnUntraced(function* (projectId: ProjectId, mainThreadId?: ThreadId) {
    const settings = yield* settingsService.getSettings;
    // Require an explicit configured assistant model so fresh unconfigured installs never
    // silently pick a model.
    if (settings.pavraAssistantModel === null) return null;
    const configuredAssistantModel = settings.pavraAssistantModel;
    const { managedPolicy } = settingsService;
    const providerList = yield* providers.getProviders;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const configSlice = {
      settings,
      providers: providerList,
      ...(managedPolicy ? { managedPolicy } : {}),
    };

    const candidates: ModelSelection[] = [];
    if (mainThreadId !== undefined && Option.isSome(threadsOpt)) {
      const shell = yield* threadsOpt.value
        .getThreadShell(mainThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell && shell.deletedAt === null && shell.archivedAt === null && shell.modelSelection) {
        candidates.push(shell.modelSelection);
      }
    }
    if (!candidates.some((entry) => modelSelectionsEqual(entry, configuredAssistantModel))) {
      candidates.push(configuredAssistantModel);
    }

    for (const candidate of candidates) {
      const resolved = resolveAssistantModel(configSlice, candidate, projectId);
      if (!resolved) continue;
      if (
        !isProviderTextGenerationCapable(resolved.provider) ||
        resolved.model.supportsTextGeneration === false ||
        exhaustedUsageWindow(resolved.provider, nowMs, resolved.model.slug)
      ) {
        continue;
      }
      const instance = yield* registry.getInstance(resolved.selection.instanceId);
      if (
        !instance?.enabled ||
        instance.instanceId !== resolved.selection.instanceId ||
        instance.driverKind !== resolved.provider.driver
      ) {
        continue;
      }
      if (!instance.textGeneration.generateAssistantDigest) continue;
      return { resolved, instance } as const;
    }
    return null;
  });

  const write = Effect.fn("PavraJournal.write")(
    function* (projectId: ProjectId, prompt: string, mainThreadId?: ThreadId) {
      const chosen = yield* selected(projectId, mainThreadId);
      if (!chosen) return null;
      return yield* installations.execute(
        chosen.resolved.selection.instanceId,
        Effect.gen(function* () {
          const current = yield* selected(projectId, mainThreadId);
          if (
            !current ||
            current.resolved.provider.driver !== chosen.resolved.provider.driver ||
            !modelSelectionsEqual(current.resolved.selection, chosen.resolved.selection) ||
            current.instance !== chosen.instance
          )
            return null;
          const generate = current.instance.textGeneration.generateAssistantDigest;
          if (!generate) return null;
          const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-digest-" });
          const digest = yield* generate({
            modelSelection: current.resolved.selection,
            prompt,
            cwd,
          });
          const final = yield* selected(projectId, mainThreadId);
          return final &&
            final.resolved.provider.driver === current.resolved.provider.driver &&
            modelSelectionsEqual(final.resolved.selection, current.resolved.selection) &&
            final.instance === current.instance
            ? digest.entries
            : null;
        }),
      );
    },
    Effect.scoped,
    Effect.timeout("75 seconds"),
    Effect.orElseSucceed(() => null),
  );
  return JournalWriter.of({ write });
});

export const layer = Layer.effect(JournalWriter, make).pipe(
  Layer.provide(ProviderInstallationGate.layer),
);
