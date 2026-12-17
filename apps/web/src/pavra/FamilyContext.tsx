import type { PavraFamilyClient, PavraFamilyLocation } from "@t3tools/client-runtime/pavra/family";
import { createContext, useContext, type ReactNode } from "react";

import { getBrowserPavraFamilyClient } from "./familyClient";
import { readStoredFamilyLocation, subscribeFamilyLocationStore } from "./familyStorage";

export interface PavraFamilyContextValue {
  readonly familyApi: PavraFamilyClient;
  readonly readStoredLocation: () => PavraFamilyLocation | null;
  readonly subscribeStoredLocation: (listener: () => void) => () => void;
  readonly pendingPollIntervalMs: number;
}

const DEFAULT_PENDING_POLL_INTERVAL_MS = 4_000;

const FamilyClientContext = createContext<PavraFamilyContextValue | null>(null);

export function PavraFamilyClientProvider({
  client,
  readStoredLocation = readStoredFamilyLocation,
  subscribeStoredLocation = subscribeFamilyLocationStore,
  pendingPollIntervalMs = DEFAULT_PENDING_POLL_INTERVAL_MS,
  children,
}: {
  readonly client: PavraFamilyClient;
  readonly readStoredLocation?: () => PavraFamilyLocation | null;
  readonly subscribeStoredLocation?: (listener: () => void) => () => void;
  readonly pendingPollIntervalMs?: number;
  readonly children: ReactNode;
}) {
  const value: PavraFamilyContextValue = {
    familyApi: client,
    readStoredLocation,
    subscribeStoredLocation,
    pendingPollIntervalMs,
  };
  return <FamilyClientContext value={value}>{children}</FamilyClientContext>;
}

export function usePavraFamilyRuntime(): PavraFamilyContextValue {
  const inherited = useContext(FamilyClientContext);
  if (inherited !== null) return inherited;
  return {
    familyApi: getBrowserPavraFamilyClient(),
    readStoredLocation: readStoredFamilyLocation,
    subscribeStoredLocation: subscribeFamilyLocationStore,
    pendingPollIntervalMs: DEFAULT_PENDING_POLL_INTERVAL_MS,
  };
}
