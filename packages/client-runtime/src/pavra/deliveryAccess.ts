import { EnvironmentAuthorizationError, type AuthSessionState } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { PavraTaskDelivery } from "@t3tools/contracts/pavraAssistant";
import type {
  PavraAuthorizeDelivery,
  PavraDeliveryTicket,
  PavraReadMemberDelivery,
  PavraMemberDeliveryChunk,
  PavraFetchDelivery,
  PavraDeliveryChunk,
} from "@t3tools/contracts/pavraWork";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type { AtomCommandResult } from "../state/runtime.ts";
import {
  resolveDeliveryRoute,
  findMatchedMemberEnvironmentIds,
  memberDeliveryPermissionStatus,
  canStartDeliveryMode,
  createDirectDeliveryReader,
  createRelayDeliveryReader,
  type DeliveryRoute,
  type DeliveryTransferMode,
} from "./deliveryRoute.ts";

// Keep only refusals in this client registry. A dialog remount or disconnect
// must not turn a rejected read into permission to use the host instead.
export const refusedDeliveriesAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
);

export function deliveryRefusalKey(thread: ScopedThreadRef, taskId: string, fileId: string) {
  return JSON.stringify([thread.environmentId, thread.threadId, taskId, fileId]);
}

const isRefusal = Schema.is(
  Schema.Union([EnvironmentAuthorizationError, OrchestrationDispatchCommandError]),
);

export function clearDeliveryRefusal(registry: AtomRegistry.AtomRegistry, key: string) {
  registry.update(refusedDeliveriesAtom, (current) => {
    if (!current.has(key)) return current;
    const next = new Set(current);
    next.delete(key);
    return next;
  });
}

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
  readonly registry: AtomRegistry.AtomRegistry;
  readonly threadRef: ScopedThreadRef;
  readonly authorize: RpcCommandRunner<PavraAuthorizeDelivery, PavraDeliveryTicket>;
  readonly readMember: RpcCommandRunner<PavraReadMemberDelivery, PavraMemberDeliveryChunk>;
  readonly fetchDelivery: RpcCommandRunner<PavraFetchDelivery, PavraDeliveryChunk>;
}): DeliveryRpcCommands {
  const { registry, threadRef } = commands;
  function checked<A>(
    result: AtomCommandResult<A, unknown>,
    input: { readonly taskId: string; readonly deliveryId: string },
    message: string,
  ) {
    if (
      result._tag === "Failure" &&
      isRefusal(Option.getOrNull(Cause.findErrorOption(result.cause)))
    ) {
      const key = deliveryRefusalKey(threadRef, input.taskId, input.deliveryId);
      registry.update(refusedDeliveriesAtom, (current) =>
        current.has(key) ? current : new Set(current).add(key),
      );
    }
    return unwrapCommandResult(result, message);
  }
  return {
    authorize: async (environmentId, input, signal) =>
      checked(
        await commands.authorize({ environmentId, input }, { signal }),
        input,
        "Could not authorize direct delivery.",
      ),
    readMember: async (environmentId, input, signal) =>
      checked(
        await commands.readMember({ environmentId, input }, { signal }),
        input.ticket,
        "Could not retrieve delivered file directly.",
      ),
    fetchDelivery: async (environmentId, input, signal) => {
      const key = deliveryRefusalKey(threadRef, input.taskId, input.deliveryId);
      if (
        environmentId !== threadRef.environmentId ||
        input.threadId !== threadRef.threadId ||
        registry.get(refusedDeliveriesAtom).has(key)
      ) {
        throw new Error("This file requires a successful direct read.");
      }
      return unwrapCommandResult(
        await commands.fetchDelivery({ environmentId, input }, { signal }),
        "Could not retrieve delivered file.",
      );
    },
  };
}

export function isExpectedLiveRoute(
  liveRoute: DeliveryRoute,
  mode: DeliveryTransferMode,
  expected: DeliveryRoute,
): boolean {
  return (
    liveRoute.kind !== "resolving" &&
    liveRoute.kind === expected.kind &&
    canStartDeliveryMode(liveRoute, mode) &&
    liveRoute.hostEnvironmentId === expected.hostEnvironmentId &&
    liveRoute.memberEnvironmentId === expected.memberEnvironmentId &&
    liveRoute.machineId === expected.machineId
  );
}

export function createDeliveryTransferReader(input: {
  readonly threadRef: ScopedThreadRef;
  readonly taskId: string;
  readonly file: PavraTaskDelivery;
  readonly mode: DeliveryTransferMode;
  readonly route: DeliveryRoute;
  readonly signal: AbortSignal;
  readonly checkContext: () => boolean;
  readonly commands: DeliveryRpcCommands;
  readonly now?: () => number;
}) {
  const { route, mode, threadRef, taskId, file, signal, checkContext, commands } = input;
  if (
    signal.aborted ||
    !checkContext() ||
    route.kind === "resolving" ||
    route.hostEnvironmentId !== threadRef.environmentId ||
    !canStartDeliveryMode(route, mode)
  ) {
    return null;
  }
  const common = { threadId: threadRef.threadId, taskId, file, signal, checkContext };
  const direct =
    route.kind === "direct"
      ? createDirectDeliveryReader({
          ...common,
          machineId: route.machineId,
          authorize: (request) => commands.authorize(threadRef.environmentId, request, signal),
          readMember: (request) => commands.readMember(route.memberEnvironmentId, request, signal),
          ...(input.now ? { now: input.now } : {}),
        })
      : null;
  if (mode === "direct") return direct;
  const relay = createRelayDeliveryReader({
    ...common,
    saveCopy: mode === "host-copy",
    fetchDelivery: (request) => commands.fetchDelivery(threadRef.environmentId, request, signal),
  });
  // An explicit host copy can hit a previously saved file. Check the member's
  // current access to this exact file before the host may serve any bytes.
  let pendingCheck = direct !== null;
  return {
    read: async (request: PavraFetchDelivery) => {
      if (pendingCheck && direct) {
        await direct.read(request);
        pendingCheck = false;
      }
      return relay.read(request);
    },
    clear: () => direct?.clear(),
  };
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
    const [hostEnvironmentId, taskMachineId, taskMachineIdMismatch, allowed, crossChatTask] =
      JSON.parse(key) as [EnvironmentId, string | null, boolean, boolean, boolean];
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
        crossChatTask,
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
  return (
    host: EnvironmentId,
    machineId: string | null,
    mismatch: boolean,
    allowed: boolean,
    crossChatTask = false,
  ) => routes(JSON.stringify([host, machineId, mismatch, allowed, crossChatTask]));
}
