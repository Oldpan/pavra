import {
  createPavraFamilyClient,
  type PavraFamilyClient,
} from "@t3tools/client-runtime/pavra/family";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PavraFamilyAdminInput } from "@t3tools/contracts/pavraFamily";
import type {
  PavraFamilyGatewayAdminInput,
  PavraFamilyGatewayLocalInput,
} from "@t3tools/contracts/pavraFamilyGateway";
import * as Effect from "effect/Effect";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { layer as dpopLayer, loadOrCreateProofKey } from "../cloud/dpop";
import { environmentAtomList, environmentIdsKey } from "../state/environmentAtomList";
import { projectEnvironment } from "../state/projects";
import { readStoredFamilyLocationRaw, writeStoredFamilyLocationRaw } from "./familyStorage";

let browserFamilyClient: PavraFamilyClient | null = null;

export function getBrowserPavraFamilyClient(): PavraFamilyClient {
  browserFamilyClient ??= createPavraFamilyClient({
    loadKey: () => loadOrCreateProofKey().pipe(Effect.provide(dpopLayer)),
    read: () => Promise.resolve(readStoredFamilyLocationRaw()),
    write: (value) => {
      writeStoredFamilyLocationRaw(value);
      return Promise.resolve();
    },
  });
  return browserFamilyClient;
}

export const familyAdminPermissionsAtom = environmentAtomList(
  "web-pavra-family-admin-permissions",
  (environmentId) => projectEnvironment.pavraFamilyAdmin.permissionAtom(environmentId),
);

export function familyAdminEnvironmentIdsKey(
  environments: readonly { readonly environmentId: EnvironmentId }[],
): string {
  return environmentIdsKey(environments.map((environment) => environment.environmentId));
}

export function runPavraFamilyAdmin(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: PavraFamilyAdminInput,
  signal?: AbortSignal,
) {
  return runAtomCommand(
    registry,
    projectEnvironment.pavraFamilyAdmin,
    { environmentId, input },
    {
      label: projectEnvironment.pavraFamilyAdmin.label,
      reportFailure: false,
      reportDefect: true,
      ...(signal === undefined ? {} : { signal }),
    },
  );
}

export function runPavraFamilyGatewayAdmin(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: PavraFamilyGatewayAdminInput,
  signal?: AbortSignal,
) {
  return runAtomCommand(
    registry,
    projectEnvironment.pavraFamilyGatewayAdmin,
    { environmentId, input },
    {
      label: projectEnvironment.pavraFamilyGatewayAdmin.label,
      reportFailure: false,
      reportDefect: true,
      ...(signal === undefined ? {} : { signal }),
    },
  );
}

export function runPavraFamilyGatewayLocal(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: PavraFamilyGatewayLocalInput,
  signal?: AbortSignal,
) {
  return runAtomCommand(
    registry,
    projectEnvironment.pavraFamilyGatewayLocal,
    { environmentId, input },
    {
      label: projectEnvironment.pavraFamilyGatewayLocal.label,
      reportFailure: false,
      reportDefect: true,
      ...(signal === undefined ? {} : { signal }),
    },
  );
}
