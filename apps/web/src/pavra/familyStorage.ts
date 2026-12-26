import type { PavraFamilyLocation } from "@t3tools/client-runtime/pavra/family";
import { PavraFamilyDevice, PavraFamilyInvitation } from "@t3tools/contracts/pavraFamily";
import { parsePavraRelayUrl } from "@t3tools/shared/pavra/relay";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

// Only validated public relay origin and public device UUID are stored locally.
export const FAMILY_LOCATION_STORAGE_KEY = "pavra:family:location:v1";

const StoredFamilyLocationSchema = Schema.Struct({
  origin: PavraFamilyInvitation.fields.origin,
  deviceId: PavraFamilyDevice.fields.id,
});

const decodeStoredFamilyLocation = Schema.decodeUnknownOption(StoredFamilyLocationSchema, {
  onExcessProperty: "error",
});

export function parseFamilyLocation(raw: string | null): PavraFamilyLocation | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const decoded = decodeStoredFamilyLocation(parsed);
  if (Option.isNone(decoded)) return null;
  try {
    const relay = parsePavraRelayUrl(decoded.value.origin);
    if (relay === null || relay.origin !== decoded.value.origin || relay.path !== "/") return null;
  } catch {
    return null;
  }
  return decoded.value;
}

const familyLocationListeners = new Set<() => void>();

function notifyFamilyLocationListeners(): void {
  for (const listener of familyLocationListeners) listener();
}

export function readStoredFamilyLocationRaw(): string | null {
  try {
    return typeof localStorage === "undefined"
      ? null
      : localStorage.getItem(FAMILY_LOCATION_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function writeStoredFamilyLocationRaw(value: string | null): void {
  if (value === null) {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(FAMILY_LOCATION_STORAGE_KEY);
    }
    notifyFamilyLocationListeners();
    return;
  }
  const location = parseFamilyLocation(value);
  if (location === null) {
    throw new Error("Invalid family location.");
  }
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(
      FAMILY_LOCATION_STORAGE_KEY,
      JSON.stringify({ origin: location.origin, deviceId: location.deviceId }),
    );
  }
  notifyFamilyLocationListeners();
}

export function readStoredFamilyLocation(): PavraFamilyLocation | null {
  return parseFamilyLocation(readStoredFamilyLocationRaw());
}

export function subscribeFamilyLocationStore(listener: () => void): () => void {
  familyLocationListeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === FAMILY_LOCATION_STORAGE_KEY) {
      listener();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    familyLocationListeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function useHasStoredFamilyLocation(): boolean {
  return useSyncExternalStore(
    subscribeFamilyLocationStore,
    () => readStoredFamilyLocation() !== null,
    () => false,
  );
}
