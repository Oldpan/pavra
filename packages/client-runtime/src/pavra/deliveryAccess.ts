import type {
  AuthSessionState,
  EnvironmentId,
  PavraAuthorizeDelivery,
  PavraDeliveryTicket,
  PavraReadMemberDelivery,
  PavraMemberDeliveryChunk,
  PavraFetchDelivery,
  PavraDeliveryChunk,
} from "@t3tools/contracts";
import { Atom, type AsyncResult } from "effect/reactivity";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type { AtomCommandResult } from "../state/runtime.ts";
import {
  resolveDeliveryRoute,
  findMatchedMemberEnvironmentIds,
  memberDeliveryPermissionStatus,
  canStartDeliveryMode,
  type DeliveryRoute,
  type DeliveryTransferMode,
} from "./deliveryRoute.ts";

type RpcCommandRunner<Input, Output> = (
  value: { readonly environmentId: EnvironmentId; readonly input: Input },
  call?: { readonly signal?: AbortSignal | undefined },
) => Promise<AtomCommandResult<Output, unknown>>;

export interface DeliveryRpcCommands {
  readonly authorize: (
    environmentId: EnvironmentId,
    input: PavraAuthorizeDelivery,
    signal: AbortSignal,
  ) => Promise<PavraDeliveryTicket>;
  readonly readMember: (
    environmentId: EnvironmentId,
    input: PavraReadMemberDelivery,
    signal: AbortSignal,
  ) => Promise<PavraMemberDeliveryChunk>;
  readonly fetchDelivery: (
    environmentId: EnvironmentId,
    input: PavraFetchDelivery,
    signal: AbortSignal,
  ) => Promise<PavraDeliveryChunk>;
}

function unwrapCommandResult<Output>(
  result: AtomCommandResult<Output, unknown>,
  fallbackMessage: string,
): Output {
  if (result._tag !== "Success") {
    throw new Error(fallbackMessage);
  }
  return result.value;
}

export function createRpcCommands(commands: {
  readonly authorize: RpcCommandRunner<PavraAuthorizeDelivery, PavraDeliveryTicket>;
  readonly readMember: RpcCommandRunner<PavraReadMemberDelivery, PavraMemberDeliveryChunk>;
  readonly fetchDelivery: RpcCommandRunner<PavraFetchDelivery, PavraDeliveryChunk>;
}): DeliveryRpcCommands {
  return {
    authorize: async (environmentId, input, signal) =>
      unwrapCommandResult(
        await commands.authorize({ environmentId, input }, { signal }),
        "Could not authorize direct delivery.",
      ),
    readMember: async (environmentId, input, signal) =>
      unwrapCommandResult(
        await commands.readMember({ environmentId, input }, { signal }),
        "Could not retrieve delivered file directly.",
      ),
    fetchDelivery: async (environmentId, input, signal) =>
      unwrapCommandResult(
        await commands.fetchDelivery({ environmentId, input }, { signal }),
        "Could not retrieve delivered file.",
      ),
  };
}

export function isExpectedLiveRoute(
  liveRoute: DeliveryRoute,
  mode: DeliveryTransferMode,
  expectedMemberEnvId: EnvironmentId | null,
  machineId: string | null,
): boolean {
  if (!canStartDeliveryMode(liveRoute, mode)) return false;
  switch (mode) {
    case "direct":
      return (
        liveRoute.kind === "direct" &&
        liveRoute.memberEnvironmentId === expectedMemberEnvId &&
        liveRoute.machineId === machineId
      );
    case "relay":
      return liveRoute.kind === "relay-choice";
    case "host-copy":
      return (
        liveRoute.kind !== "denied" && liveRoute.kind !== "resolving" && liveRoute.canSaveHostCopy
      );
  }
}

// Resolve once for both rendering and per-chunk rechecks. Subscribing to a
// member's access state should never initiate connections to unrelated devices.
export function createDeliveryRouteAtom(deps: {
  readonly catalog: Atom.Atom<{ readonly isReady: boolean }>;
  readonly presentations: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly session: (
    id: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly canFetch: (id: EnvironmentId) => Atom.Atom<boolean>;
  readonly canAuthorize: (id: EnvironmentId) => Atom.Atom<boolean>;
}) {
  const routes = Atom.family((key: string) => {
    const [hostEnvironmentId, taskMachineId, taskMachineIdMismatch, allowed] = JSON.parse(key) as [
      EnvironmentId,
      string | null,
      boolean,
      boolean,
    ];
    return Atom.make((get): DeliveryRoute => {
      const presentations = get(deps.presentations);
      const environments = [...presentations].map(
        ([environmentId, { entry, connection, serverConfig }]) => ({
          environmentId,
          entry,
          connection,
          serverConfig,
        }),
      );
      const matched = new Set(
        findMatchedMemberEnvironmentIds({ hostEnvironmentId, taskMachineId, environments }),
      );
      return resolveDeliveryRoute({
        catalogReady: get(deps.catalog).isReady,
        hostEnvironmentId,
        taskMachineId,
        taskMachineIdMismatch,
        hostCanAuthorize: allowed && get(deps.canAuthorize(hostEnvironmentId)),
        hostCanFetch: allowed && get(deps.canFetch(hostEnvironmentId)),
        hostServerConfig: presentations.get(hostEnvironmentId)?.serverConfig ?? null,
        environments: environments.map((env) => ({
          ...env,
          memberReadPermission: matched.has(env.environmentId)
            ? memberDeliveryPermissionStatus(get(deps.session(env.environmentId)))
            : "pending",
        })),
      });
    });
  });
  return (host: EnvironmentId, machineId: string | null, mismatch: boolean, allowed: boolean) =>
    routes(JSON.stringify([host, machineId, mismatch, allowed]));
}
