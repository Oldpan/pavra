import { useAtomValue } from "@effect/atom-react";
import {
  createPavraFamilyClient,
  type PavraFamilyClient,
} from "@t3tools/client-runtime/pavra/family";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import type * as Digest from "effect/crypto/Digest";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom } from "effect/reactivity";
import { useEffect } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { parseStoredFamilyLocation } from "./family.logic";

const MOBILE_FAMILY_LOCATION_KEY = `${PAVRA.slug}.family.location`;

/** Tracks only whether a validated host location is stored locally; never holds profile data or secrets. */
export type FamilyPresence = "unknown" | "none" | "saved";

export const familyPresenceAtom = Atom.make<FamilyPresence>("unknown").pipe(
  Atom.withLabel("pavra:family:presence"),
);

let sharedClient: PavraFamilyClient | null = null;
let hydrateInFlight: Promise<void> | null = null;

async function mobileAsyncStorage() {
  return (await import("expo-sqlite/kv-store")).default;
}

const loadMobileDpop = () => import("../cloud/dpop");

// Lazily import ../cloud/dpop so Hermes uses ExpoCrypto while Node unit tests never load Expo.
const mobileDpopCryptoLayer: Layer.Layer<Digest.Digest | SecureRandom.SecureRandom> = Layer.unwrap(
  Effect.promise(loadMobileDpop).pipe(Effect.map((dpop) => dpop.layer)),
);

/** Propagates storage failures so callers never mistake a read error for signed-out state. */
export async function readMobileFamilyLocation(): Promise<string | null> {
  const storage = await mobileAsyncStorage();
  return await storage.getItem(MOBILE_FAMILY_LOCATION_KEY);
}

export async function writeMobileFamilyLocation(value: string | null): Promise<void> {
  const storage = await mobileAsyncStorage();
  if (value === null) {
    await storage.removeItem(MOBILE_FAMILY_LOCATION_KEY);
    appAtomRegistry.set(familyPresenceAtom, "none");
    return;
  }
  // Never persist anything other than validated origin + deviceId.
  const location = parseStoredFamilyLocation(value);
  if (location === null) {
    throw new Error("Invalid family location.");
  }
  await storage.setItem(
    MOBILE_FAMILY_LOCATION_KEY,
    JSON.stringify({ origin: location.origin, deviceId: location.deviceId }),
  );
  appAtomRegistry.set(familyPresenceAtom, "saved");
}

export function createMobileFamilyClient(): PavraFamilyClient {
  return createPavraFamilyClient({
    loadKey: () =>
      Effect.promise(loadMobileDpop).pipe(Effect.flatMap((dpop) => dpop.loadOrCreateProofKey())),
    cryptoLayer: mobileDpopCryptoLayer,
    read: readMobileFamilyLocation,
    write: writeMobileFamilyLocation,
  });
}

export function getMobileFamilyClient(): PavraFamilyClient {
  sharedClient ??= createMobileFamilyClient();
  return sharedClient;
}

function hydrateMobileFamilyPresence(): Promise<void> {
  if (appAtomRegistry.get(familyPresenceAtom) !== "unknown") return Promise.resolve();
  hydrateInFlight ??= readMobileFamilyLocation()
    .then(
      (raw) => {
        if (appAtomRegistry.get(familyPresenceAtom) !== "unknown") return;
        appAtomRegistry.set(
          familyPresenceAtom,
          parseStoredFamilyLocation(raw) === null ? "none" : "saved",
        );
      },
      () => {
        // Keep "unknown" on read failure rather than claiming there is no stored family.
      },
    )
    .finally(() => {
      hydrateInFlight = null;
    });
  return hydrateInFlight;
}

export function useFamilyPresence(): FamilyPresence {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read only the saved location when Home or Welcome first displays the family action.
  useEffect(() => {
    void hydrateMobileFamilyPresence();
  }, []);
  return useAtomValue(familyPresenceAtom);
}
