import { useAtomValue } from "@effect/atom-react";
import { isPavraProactiveOutreachSupported } from "@t3tools/client-runtime/pavra/capabilities";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { assistantModelDescription } from "@t3tools/shared/pavra/assistantModelCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import {
  assistantModelScopes,
  assistantPickerConfig,
  resolveAssistantModel,
} from "@t3tools/shared/pavra/assistantModel";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { ProviderModelPicker } from "~/components/chat/ProviderModelPicker";
import { TraitsPicker } from "~/components/chat/TraitsPicker";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { useMergedSettings } from "~/hooks/useSettings";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { environmentSession, sessionHasScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { resolvePavraTargets, type PavraPersonalTarget } from "./assistantTargets.logic";

export function PersonalAssistantSettings() {
  const { environments } = useEnvironments();
  const { personalTargets } = resolvePavraTargets({
    environments,
    route: null,
    primaryEnvironmentId: null,
    selectedEnvironmentId: null,
  });
  return (
    <SettingsPageContainer>
      {personalTargets.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>Connect to the host of your personal assistant.</T>
        </p>
      ) : (
        personalTargets.map((target, index) => (
          <AssistantSettingsSection
            key={target.environmentId}
            target={target}
            first={index === 0}
          />
        ))
      )}
    </SettingsPageContainer>
  );
}

function AssistantSettingsSection({
  target,
  first,
}: {
  target: PavraPersonalTarget;
  first: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const pcopy = pavraProactiveCopy(m);
  const navigate = useNavigate();
  const { environmentId } = target;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const picker = config?.pavraAssistantModelSettings ? assistantPickerConfig(config) : null;
  const settings = useMergedSettings(
    picker?.settings ?? config?.settings ?? DEFAULT_SERVER_SETTINGS,
  );
  const canEdit = useAtomValue(environmentSession.sessionStateAtom(environmentId), (result) =>
    assistantModelScopes.every((scope) => sessionHasScope(result, scope)),
  );
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useAtomCommand(serverEnvironment.refreshProviders);
  const setting = useSearchableSetting()("assistant-model");
  const saved = settings.pavraAssistantModel;
  const current = config && resolveAssistantModel(config);
  const providers = picker?.providers ?? [];
  const entries = providerInstanceEntriesFor(
    providers,
    settings,
    config?.pavraAssistantModelSettings?.projectId ?? null,
  );
  const selection = current?.selection ?? null;
  const active = entries.find((entry) => entry.instanceId === selection?.instanceId) ?? entries[0];
  const options = getCustomModelOptionsByInstance(
    settings,
    providers,
    selection?.instanceId,
    selection?.model,
  );

  const change = async (value: ModelSelection) => {
    if (!canEdit || saving || !config?.pavraAssistantModelSettings) return;
    if (!resolveAssistantModel(config, value)) {
      toastManager.add({ type: "error", title: gt`Model unavailable` });
      return;
    }
    setSaving(true);
    const result = await save({ environmentId, input: { patch: { pavraAssistantModel: value } } });
    setSaving(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not save model`,
        description: gt`Check the connection and try again.`,
      });
    }
  };
  const description = assistantModelDescription(
    {
      supported: Boolean(config?.pavraAssistantModelSettings),
      canEdit,
      unavailable: Boolean(saved && !current),
      hasModels: Boolean(active),
    },
    m,
  );
  return (
    <SettingsSection title={target.label}>
      <SettingsRow
        id={first ? setting.id : undefined}
        title={setting.title}
        description={description}
        control={
          active ? (
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
              <ProviderModelPicker
                environmentId={environmentId}
                activeInstanceId={active.instanceId}
                model={selection?.model ?? ""}
                lockedProvider={null}
                instanceEntries={entries}
                modelOptionsByInstance={options}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                {...(!selection ? { triggerLabel: saved?.model ?? gt`Choose a model` } : {})}
                disabled={!canEdit || saving}
                onOpenProviderSetup={(instanceId) =>
                  void navigate({
                    to: "/settings/providers",
                    search: { environmentId, instanceId },
                  })
                }
                onInstanceModelChange={(instanceId, model) =>
                  void change(pickModelSelection(selection, instanceId, model))
                }
              />
              {selection && canEdit ? (
                <TraitsPicker
                  provider={active.driverKind}
                  instanceId={active.instanceId}
                  models={active.models}
                  model={selection.model}
                  modelOptions={selection.options ?? []}
                  allowPromptInjectedEffort={false}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(next) =>
                    void change(createModelSelection(selection.instanceId, selection.model, next))
                  }
                />
              ) : null}
            </div>
          ) : (
            <span className="text-sm text-muted-foreground">
              {saved?.model ?? gt`No providers available`}
            </span>
          )
        }
      />
      <SettingsRow
        title={gt`Providers`}
        control={
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                void navigate({ to: "/settings/providers", search: { environmentId } })
              }
            >
              <T>Manage providers</T>
            </Button>
            {picker && canEdit && (!active || (saved && !current)) ? (
              <Button
                variant="outline"
                size="sm"
                disabled={refreshing}
                aria-busy={refreshing}
                onClick={async () => {
                  setRefreshing(true);
                  await refresh({ environmentId, input: { refreshModels: true } });
                  setRefreshing(false);
                }}
              >
                <T>Refresh provider status</T>
              </Button>
            ) : null}
          </div>
        }
      />
      {isPavraProactiveOutreachSupported(config) ? (
        <SettingsRow
          title={pcopy.proactiveOutreachTitle}
          description={pcopy.proactiveSettingsSummary}
          control={
            <Badge size="sm" variant="secondary">
              {pcopy.proactiveSettingsActive}
            </Badge>
          }
        />
      ) : null}
    </SettingsSection>
  );
}
