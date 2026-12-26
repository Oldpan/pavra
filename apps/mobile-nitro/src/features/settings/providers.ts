import { useAtomValue } from "@effect/atom-react";
import { createAcpAgentSearchAtom } from "@t3tools/client-runtime/acp-agents";
import { matrixEnvironmentIds } from "@t3tools/client-runtime/environment-matrix";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  buildProviderRows,
  createProvidersEnvironmentsAtom,
  providersEnvironmentsInScope,
} from "@t3tools/client-runtime/providers-matrix";

import { environmentPresentations } from "../../state/environments.ts";
import { environmentSession, serverEnvironment } from "../../state/server.ts";
import { useSettingsScopeFilter } from "./EnvironmentPicker.tsx";

const providersEnvironmentsAtom = createProvidersEnvironmentsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  providersValueAtom: serverEnvironment.providersValueAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
});

export const acpAgentSearchAtom = createAcpAgentSearchAtom(serverEnvironment.searchAcpRegistry);

/** The environments and project the Settings filter counts, and their provider accounts. */
export function useProviderAccounts(environmentId?: EnvironmentId) {
  const { selectedIds, selectedProjectKey, projectGroups } = useSettingsScopeFilter();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const effectiveIds = environmentId === undefined ? selectedIds : new Set([environmentId]);
  const effectiveProjectKey = environmentId === undefined ? selectedProjectKey : null;
  const all = useAtomValue(
    providersEnvironmentsAtom(JSON.stringify(matrixEnvironmentIds(presentations, effectiveIds))),
  );
  const environments = providersEnvironmentsInScope(all, projectGroups, effectiveProjectKey);
  return {
    environments,
    online: environments.filter((environment) => environment.online),
    rows: buildProviderRows(environments, projectGroups, effectiveProjectKey),
    projectSelected: effectiveProjectKey !== null,
  };
}
