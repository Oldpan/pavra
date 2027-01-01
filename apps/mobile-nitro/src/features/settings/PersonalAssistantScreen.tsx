import { useAtomValue } from "@effect/atom-react";
import {
  isPavraExecutableIdeasSupported,
  isPavraGoalBookkeepingSupported,
  isPavraProactiveOutreachSupported,
} from "@t3tools/client-runtime/pavra/capabilities";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ServerConfig } from "@t3tools/contracts/server";
import { assistantModelDescription } from "@t3tools/shared/pavra/assistantModelCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import {
  assistantModelScopes,
  assistantProviders,
  resolveAssistantModel,
} from "@t3tools/shared/pavra/assistantModel";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openTabDetail } from "../../navigation/rootNavigation.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { showAlert } from "../../ui/uikit.ts";
import { openAssistantModelPicker } from "../modelPicker/ModelPicker.tsx";
import { ActionRow, Note, SettingsPage } from "./controls.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";

type PavraSettingsServerConfig =
  | Pick<ServerConfig, "pavraHost" | "pavraNode" | "pavraMachine">
  | null
  | undefined;

function isBoundPavraServer(config: PavraSettingsServerConfig): boolean {
  return (
    config?.pavraHost !== undefined ||
    config?.pavraNode !== undefined ||
    config?.pavraMachine !== undefined
  );
}

function isPavraCoordinatorServer(config: PavraSettingsServerConfig): boolean {
  return config?.pavraHost !== undefined || config?.pavraMachine?.role === "coordinator";
}

function pavraAssistantHostName(config: PavraSettingsServerConfig, fallback: string): string {
  return (
    config?.pavraHost?.name ??
    (config?.pavraMachine?.role === "coordinator" ? config.pavraMachine.name : undefined) ??
    fallback
  );
}

export function PersonalAssistantScreen() {
  const m = useMessages();
  const bound = useAtomValue(environmentPresentations.presentationsAtom, (map) =>
    Array.from(map.values()).some((entry) => isBoundPavraServer(entry.serverConfig)),
  );
  const targets = useAtomValue(settingsTargetsAtom).filter(
    ({ serverConfig }) =>
      serverConfig.pavraAssistant === true && (!bound || isPavraCoordinatorServer(serverConfig)),
  );
  return (
    <SettingsPage>
      {targets.length === 0 ? (
        <Note>{m(msg("Connect to the host of your personal assistant."))}</Note>
      ) : null}
      {targets.map((target) => (
        <AssistantSection key={target.environmentId} target={target} />
      ))}
    </SettingsPage>
  );
}

function AssistantSection({ target }: { readonly target: SettingsTarget }) {
  const m = useMessages();
  const pCopy = pavraProactiveCopy(m);
  const { environmentId } = target;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canEdit = useAtomValue(environmentSession.sessionStateAtom(environmentId), (result) =>
    assistantModelScopes.every((scope) => sessionHasScope(result, scope)),
  );
  const saved = config?.settings.pavraAssistantModel;
  const [refreshing, setRefreshing] = useState(false);
  const current = config && resolveAssistantModel(config);
  const available = config?.pavraAssistantModelSettings && assistantProviders(config).length > 0;
  const subtitle = assistantModelDescription(
    {
      supported: Boolean(config?.pavraAssistantModelSettings),
      canEdit,
      unavailable: Boolean(saved && !current),
      hasModels: Boolean(available),
    },
    m,
  );
  return (
    <GroupedSection title={pavraAssistantHostName(config, target.label)}>
      <GroupedRow
        title={m(msg("Model"))}
        detail={current?.model.name ?? saved?.model ?? m(msg("Choose a model"))}
        subtitle={subtitle}
        disabled={!canEdit || !available}
        chevron
        onPress={() =>
          openAssistantModelPicker({
            environmentId,
            onSelectModel: async (selection) => {
              const latest = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
              if (
                !latest?.pavraAssistantModelSettings ||
                !resolveAssistantModel(latest, selection)
              ) {
                void showAlert(
                  m(msg("Model unavailable")),
                  m(
                    msg(
                      "The saved model is unavailable. Reconnect its account or choose another model.",
                    ),
                  ),
                );
                return;
              }
              const result = await runAtomCommand(
                appAtomRegistry,
                serverEnvironment.updateSettings,
                {
                  environmentId,
                  input: { patch: { pavraAssistantModel: selection } },
                },
              );
              if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
                void showAlert(
                  m(msg("Could not save model")),
                  m(msg("Check the connection and try again.")),
                );
              }
            },
          })
        }
      />
      <GroupedRow
        title={m(msg("Providers"))}
        chevron
        onPress={() => openTabDetail("SettingsTab", "Providers", { environmentId })}
      />
      {config?.pavraAssistantModelSettings && canEdit && (!available || (saved && !current)) ? (
        <ActionRow
          icon="arrow.clockwise"
          title={m(msg("Refresh providers"))}
          busyTitle={m(msg("Refreshing…"))}
          busy={refreshing}
          onPress={async () => {
            setRefreshing(true);
            const result = await runAtomCommand(
              appAtomRegistry,
              serverEnvironment.refreshProviders,
              {
                environmentId,
                input: { refreshModels: true },
              },
            );
            setRefreshing(false);
            if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
              void showAlert(
                m(msg("Could not refresh models")),
                m(msg("Check the connection and try again.")),
              );
            }
          }}
        />
      ) : null}
      {isPavraProactiveOutreachSupported(config) ? (
        <GroupedRow
          title={pCopy.proactiveOutreachTitle}
          subtitle={pCopy.proactiveSettingsSummary}
          detail={pCopy.proactiveSettingsActive}
          disabled
        />
      ) : null}
      {isPavraExecutableIdeasSupported(config) ? (
        <GroupedRow
          title={pCopy.executableIdeasTitle}
          subtitle={pCopy.executableIdeasSummary}
          detail={pCopy.proactiveSettingsActive}
          disabled
        />
      ) : null}
      {isPavraGoalBookkeepingSupported(config) ? (
        <GroupedRow
          title={pCopy.goalBookkeepingTitle}
          subtitle={pCopy.goalBookkeepingSummary}
          detail={pCopy.proactiveSettingsActive}
          disabled
        />
      ) : null}
    </GroupedSection>
  );
}
