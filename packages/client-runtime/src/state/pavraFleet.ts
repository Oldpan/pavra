import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import * as PavraFleetSync from "../connection/pavraFleetSync.ts";
import { createRuntimeCommand } from "./runtime.ts";

export function createPavraFleetAtoms<R, E>(
  runtime: Atom.AtomRuntime<PavraFleetSync.PavraFleetSync | R, E>,
) {
  const stateAtom = runtime.atom(
    Stream.unwrap(
      PavraFleetSync.PavraFleetSync.pipe(
        Effect.map((fleetSync) => SubscriptionRef.changes(fleetSync.state)),
      ),
    ),
    { initialValue: PavraFleetSync.EMPTY_PAVRA_FLEET_SYNC_STATE },
  );

  const stateValueAtom = Atom.make((get) =>
    AsyncResult.getOrElse(get(stateAtom), () => PavraFleetSync.EMPTY_PAVRA_FLEET_SYNC_STATE),
  ).pipe(Atom.withLabel("pavra-fleet-sync-value"));

  const nonActiveMembersAtom = Atom.make((get) =>
    PavraFleetSync.nonActivePavraFleetMembers(get(stateValueAtom)),
  ).pipe(Atom.withLabel("pavra-fleet-non-active-members"));

  const refresh = createRuntimeCommand(runtime, {
    label: "pavra-fleet:refresh",
    concurrency: { mode: "singleFlight", key: () => "refresh" },
    execute: (_input: void) =>
      PavraFleetSync.PavraFleetSync.pipe(Effect.flatMap((fleetSync) => fleetSync.refresh)),
  });

  const connectMember = createRuntimeCommand(runtime, {
    label: "pavra-fleet:connect-member",
    concurrency: {
      mode: "singleFlight",
      key: (input: {
        readonly coordinatorEnvironmentId: EnvironmentId;
        readonly machineId: string;
      }) => `${input.coordinatorEnvironmentId}:${input.machineId}`,
    },
    execute: (input: {
      readonly coordinatorEnvironmentId: EnvironmentId;
      readonly machineId: string;
    }) =>
      PavraFleetSync.PavraFleetSync.pipe(
        Effect.flatMap((fleetSync) =>
          fleetSync.connectMember(input.coordinatorEnvironmentId, input.machineId),
        ),
      ),
  });

  return {
    stateAtom,
    stateValueAtom,
    nonActiveMembersAtom,
    refresh,
    connectMember,
  };
}
