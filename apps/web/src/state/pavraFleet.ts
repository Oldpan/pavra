import { useAtomValue } from "@effect/atom-react";
import { createPavraFleetAtoms } from "@t3tools/client-runtime/state/pavra-fleet";

import { connectionAtomRuntime } from "../connection/runtime";
import { useAtomCommand } from "./use-atom-command";

const pavraFleet: ReturnType<typeof createPavraFleetAtoms> =
  createPavraFleetAtoms(connectionAtomRuntime);

export function usePavraFleetMembers() {
  return useAtomValue(pavraFleet.nonActiveMembersAtom);
}

export function usePavraFleetRefreshing() {
  return useAtomValue(pavraFleet.stateValueAtom).refreshing;
}

export function useRefreshPavraFleet() {
  return useAtomCommand(pavraFleet.refresh, { reportFailure: false });
}

export function useConnectPavraFleetMember() {
  return useAtomCommand(pavraFleet.connectMember, { reportFailure: false });
}
