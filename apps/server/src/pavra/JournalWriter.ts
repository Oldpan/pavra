import type { ProjectId } from "@t3tools/contracts/baseSchemas";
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
    ) => Effect.Effect<readonly AssistantDigest[] | null>;
  }
>()("t3/pavra/JournalWriter") {}

// Use only the selected assistant account. The generic text generator can fall back
// to a different account or model and is therefore unsuitable for private journals.
const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const registry = yield* ProviderInstanceRegistry;
  const providers = yield* ProviderRegistry;
  const settingsService = yield* ServerSettingsService;
  const installations = yield* ProviderInstallationGate.ProviderInstallationGate;
  const selected = Effect.fnUntraced(function* (projectId: ProjectId) {
    const settings = yield* settingsService.getSettings;
    const { managedPolicy } = settingsService;
    const resolved = resolveAssistantModel(
      {
        settings,
        providers: yield* providers.getProviders,
        ...(managedPolicy ? { managedPolicy } : {}),
      },
      settings.pavraAssistantModel,
      projectId,
    );
    if (
      !resolved ||
      !isProviderTextGenerationCapable(resolved.provider) ||
      resolved.model.supportsTextGeneration === false ||
      exhaustedUsageWindow(
        resolved.provider,
        DateTime.toEpochMillis(yield* DateTime.now),
        resolved.model.slug,
      )
    )
      return null;
    return resolved;
  });
  const write = Effect.fn("PavraJournal.write")(
    function* (projectId: ProjectId, prompt: string) {
      const chosen = yield* selected(projectId);
      if (!chosen) return null;
      return yield* installations.execute(
        chosen.selection.instanceId,
        Effect.gen(function* () {
          const current = yield* selected(projectId);
          if (
            !current ||
            current.provider.driver !== chosen.provider.driver ||
            !modelSelectionsEqual(current.selection, chosen.selection)
          )
            return null;
          const instance = yield* registry.getInstance(current.selection.instanceId);
          if (
            !instance?.enabled ||
            instance.instanceId !== current.selection.instanceId ||
            instance.driverKind !== current.provider.driver
          )
            return null;
          const generate = instance.textGeneration.generateAssistantDigest;
          if (!generate) return null;
          const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-digest-" });
          const digest = yield* generate({ modelSelection: current.selection, prompt, cwd });
          const final = yield* selected(projectId);
          return final &&
            final.provider.driver === current.provider.driver &&
            modelSelectionsEqual(final.selection, current.selection) &&
            (yield* registry.getInstance(current.selection.instanceId)) === instance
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
