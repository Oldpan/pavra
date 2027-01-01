import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { isPavraProactiveOutreachSupported } from "@t3tools/client-runtime/pavra/capabilities";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { assistantModelDescription } from "@t3tools/shared/pavra/assistantModelCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import {
  assistantModelScopes,
  assistantPickerConfig,
  resolveAssistantModel,
} from "@t3tools/shared/pavra/assistantModel";
import { T, useGT, useMessages } from "gt-react-native";
import { useMemo, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  resolveMobilePavraTargets,
  type MobilePavraPersonalTarget,
} from "../pavra/assistantTargets.logic";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { providerCatalogRefreshError } from "../threads/provider-catalog-refresh";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

function useAssistantTargets() {
  const { environments } = useEnvironments();
  return resolveMobilePavraTargets({ environments, selectedEnvironmentId: null }).personalTargets;
}

function useAssistantModels(config: ServerConfig | null) {
  return useMemo(() => {
    if (!config?.pavraAssistantModelSettings) return [];
    const current = resolveAssistantModel(config);
    return buildModelOptions(
      assistantPickerConfig(config),
      current?.selection ?? null,
      undefined,
      config.pavraAssistantModelSettings.projectId,
    ).filter((option) => !option.isUnavailable);
  }, [config]);
}

function useCanEditAssistant(environmentId: EnvironmentId) {
  return useAtomValue(environmentSession.sessionStateAtom(environmentId), (result) =>
    assistantModelScopes.every((scope) => sessionHasScope(result, scope)),
  );
}

export function SettingsPersonalAssistantRouteScreen() {
  const gt = useGT();
  const targets = useAssistantTargets();
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={gt`Personal assistant`}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {targets.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Connect to the host of your personal assistant.</T>
          </Text>
        ) : (
          targets.map((target) => <AssistantSection key={target.environmentId} target={target} />)
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function AssistantSection({ target }: { readonly target: MobilePavraPersonalTarget }) {
  const gt = useGT();
  const m = useMessages();
  const pCopy = pavraProactiveCopy(m);
  const navigation = useNavigation();
  const { environmentId } = target;
  const config = useEnvironmentServerConfig(environmentId);
  const canEdit = useCanEditAssistant(environmentId);
  const models = useAssistantModels(config);
  const saved = config?.settings.pavraAssistantModel;
  const active = config && resolveAssistantModel(config);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const refreshModels = async () => {
    if (!canEdit || refreshing) return;
    setRefreshing(true);
    const result = await refresh({ environmentId, input: { refreshModels: true } });
    setRefreshing(false);
    const error = providerCatalogRefreshError(result, m);
    if (error) Dialog.alert(gt`Could not refresh models`, error);
  };
  const selected = models.find(
    (option) =>
      option.selection.instanceId === saved?.instanceId && option.slug === active?.model.slug,
  );
  const footer = assistantModelDescription(
    {
      supported: Boolean(config?.pavraAssistantModelSettings),
      canEdit,
      unavailable: Boolean(saved && !active),
      hasModels: models.length > 0,
    },
    m,
  );
  return (
    <SettingsSection title={target.label} footer={footer}>
      <ListActionRow
        label={gt`Model`}
        detail={active?.model.name ?? saved?.model ?? gt`Choose a model`}
        {...(selected
          ? { description: selected.providerBadge?.displayName ?? selected.providerLabel }
          : {})}
        disabled={!canEdit || models.length === 0}
        onPress={() => navigation.navigate("SettingsAssistantModel", { environmentId })}
      />
      <ListActionRow
        icon="person.crop.circle"
        label={gt`Providers`}
        onPress={() => navigation.navigate("SettingsProviderAccounts", { environmentId })}
      />
      {config?.pavraAssistantModelSettings && canEdit && (!models.length || (saved && !active)) ? (
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`Refresh providers`}
          loading={refreshing}
          onPress={() => void refreshModels()}
        />
      ) : null}
      {isPavraProactiveOutreachSupported(config) ? (
        <ListActionRow
          icon="bell.badge"
          label={pCopy.proactiveOutreachTitle}
          description={pCopy.proactiveSettingsSummary}
          detail={pCopy.proactiveSettingsActive}
          disabled
          onPress={() => {}}
        />
      ) : null}
    </SettingsSection>
  );
}

export function SettingsAssistantModelRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const { environmentId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const targets = useAssistantTargets();
  const config = useEnvironmentServerConfig(environmentId);
  const canEdit = useCanEditAssistant(environmentId);
  const models = useAssistantModels(config);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const active = config && resolveAssistantModel(config);
  const groups = useMemo(() => groupByProvider(models), [models]);
  if (
    !canEdit ||
    !targets.some((target) => target.environmentId === environmentId) ||
    !config?.pavraAssistantModelSettings
  ) {
    return (
      <SettingsScreen title={gt`Personal assistant`}>
        <Text className="p-5 text-foreground-muted">
          {canEdit ? gt`Connect to the host of your personal assistant.` : gt`Limited permissions`}
        </Text>
      </SettingsScreen>
    );
  }
  return (
    <ThreadSettingsPickerScreen
      environmentId={environmentId}
      projectId={config.pavraAssistantModelSettings.projectId}
      cwd={null}
      providerGroups={groups}
      selectedModel={active?.selection ?? null}
      onSaveModel={async (selection) => {
        if (!resolveAssistantModel(config, selection)) {
          Dialog.alert(gt`Model unavailable`);
          return false;
        }
        const result = await save({
          environmentId,
          input: { patch: { pavraAssistantModel: selection } },
        });
        if (result._tag === "Success") return true;
        if (!isAtomCommandInterrupted(result)) {
          Dialog.alert(
            gt`Could not save model`,
            thrownErrorMessage(squashAtomCommandFailure(result), m) ??
              gt`Check the connection and try again.`,
          );
        }
        return false;
      }}
      onClose={() => {
        if (navigation.isFocused()) navigation.goBack();
      }}
    />
  );
}
