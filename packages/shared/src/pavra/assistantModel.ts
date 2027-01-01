import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isPavraPersonalThread } from "@t3tools/contracts/pavraAssistant";
import {
  isProviderAvailable,
  type ServerConfig,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts/server";
import {
  requiredScopesForServerSettingsPatch,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";

type AssistantConfig = Pick<
  ServerConfig,
  | "settings"
  | "providers"
  | "managedPolicy"
  | "pavraAssistantModelSettings"
  | "pavraPersonalProviderSwitch"
>;

export const assistantModelScopes = requiredScopesForServerSettingsPatch({
  pavraAssistantModel: null,
});

export function needsAssistantSetup(
  threadId: string,
  config: AssistantConfig | null | undefined,
  projectId: ProjectId | null,
  threadModelSelection?: ModelSelection | null,
) {
  if (!isPavraPersonalThread(threadId) || config == null) return false;
  if (!config.pavraAssistantModelSettings) return true;
  if (resolveAssistantModel(config, config.settings.pavraAssistantModel, projectId) !== null) {
    return false;
  }
  // When per-thread provider switching is active and a saved default already exists (or this
  // thread explicitly runs a healthy provider/model), keep the thread usable without setup.
  if (
    config.pavraPersonalProviderSwitch === true &&
    config.settings.pavraAssistantModel !== null &&
    threadModelSelection != null &&
    resolveAssistantModel(config, threadModelSelection, projectId) !== null
  ) {
    return false;
  }
  return true;
}

export function resolvePersonalThreadModelSelection(
  config: AssistantConfig | null | undefined,
  threadModelSelection: ModelSelection,
  projectId: ProjectId | null,
): ModelSelection {
  if (config?.pavraPersonalProviderSwitch === true) {
    if (resolveAssistantModel(config, threadModelSelection, projectId) !== null) {
      return threadModelSelection;
    }
    return config.settings.pavraAssistantModel ?? threadModelSelection;
  }
  return config?.settings.pavraAssistantModel ?? threadModelSelection;
}

function canUseAssistantProvider(
  config: AssistantConfig,
  provider: ServerProvider,
  projectId: ProjectId | null = config.pavraAssistantModelSettings?.projectId ?? null,
) {
  return (
    provider.enabled &&
    provider.installed &&
    (provider.status === "ready" ||
      (provider.status === "warning" &&
        (provider.auth.status === "authenticated" || provider.subProviders !== undefined))) &&
    provider.auth.status !== "unauthenticated" &&
    provider.compatibilityAdvisory?.status !== "broken" &&
    isProviderAvailable(provider) &&
    isManagedDriverAllowed(config.managedPolicy, provider.driver) &&
    resolveProjectProviderInstanceEnabled(config.settings, projectId, provider.instanceId)
  );
}

function canUseModel(provider: ServerProvider, model: ServerProviderModel) {
  return (
    !provider.updateRequiredModels?.some((entry) => entry.slug === model.slug) &&
    !provider.subProviders?.some(
      (entry) => entry.name === model.subProvider && entry.unavailableReason !== undefined,
    )
  );
}

export function assistantProviders(config: AssistantConfig) {
  return config.providers.flatMap((provider) => {
    if (!canUseAssistantProvider(config, provider)) return [];
    const models = provider.models.filter((model) => canUseModel(provider, model));
    return models.length ? [{ ...provider, models }] : [];
  });
}

// Hiding a model in ordinary chat must not obscure an explicit assistant choice or strand
// an account with no visible choices. Leave the user's actual preferences untouched.
export function assistantPickerConfig(config: ServerConfig): ServerConfig {
  const providers = assistantProviders(config);
  const prefs = config.settings.providerModelPreferences;
  if (!prefs) return { ...config, providers };
  const current = resolveAssistantModel(config);
  const preferences = { ...prefs };
  for (const { instanceId, models } of providers) {
    const entry = prefs[instanceId];
    if (!entry?.hiddenModels.length) continue;
    const pinned = current?.selection.instanceId === instanceId ? current.model.slug : null;
    const visible = models.some(
      (model) => model.isCustom || !entry.hiddenModels.includes(model.slug),
    );
    preferences[instanceId] = {
      ...entry,
      hiddenModels: visible ? entry.hiddenModels.filter((slug) => slug !== pinned) : [],
    };
  }
  return {
    ...config,
    providers,
    settings: { ...config.settings, providerModelPreferences: preferences },
  };
}

// A thread placeholder, a provider default, or the same slug on another account is not a choice.
export function resolveAssistantModel(
  config: AssistantConfig,
  selection: ModelSelection | null = config.settings.pavraAssistantModel,
  projectId: ProjectId | null = config.pavraAssistantModelSettings?.projectId ?? null,
) {
  if (!selection) return null;
  const provider = config.providers.find((entry) => entry.instanceId === selection.instanceId);
  if (!provider || !canUseAssistantProvider(config, provider, projectId)) return null;
  const model =
    provider.models.find((entry) => entry.slug === selection.model) ??
    provider.models.find((entry) => entry.aliases?.includes(selection.model));
  if (!model || !canUseModel(provider, model)) return null;
  return { provider, model, selection };
}
