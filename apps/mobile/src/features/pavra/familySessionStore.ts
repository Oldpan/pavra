import { useAtomValue } from "@effect/atom-react";
import {
  createPavraFamilyClient,
  type PavraFamilyClient,
  type PavraFamilyLocation,
} from "@t3tools/client-runtime/pavra/family";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import type * as Digest from "effect/crypto/Digest";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";
import { useEffect } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { parseStoredFamilyLocation } from "./family.logic";
import type { FamilyMemberSessionState } from "./familyChat.logic";

const MOBILE_FAMILY_LOCATION_KEY = `${PAVRA.slug}.family.location`;

/** Tracks only whether a validated host location is stored locally; never holds profile data or secrets. */
export type FamilyPresence = "unknown" | "none" | "saved";

export const familyPresenceAtom = Atom.make<FamilyPresence>("unknown").pipe(
  Atom.keepAlive,
  Atom.withLabel("pavra:family:presence"),
);

export const familyLocationAtom = Atom.make<PavraFamilyLocation | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("pavra:family:location"),
);

export const familyRevokedNoticeAtom = Atom.make<boolean>(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("pavra:family:revoked-notice"),
);

export const familySessionStateAtom = Atom.make<FamilyMemberSessionState>("unknown").pipe(
  Atom.keepAlive,
  Atom.withLabel("pavra:family:session-state"),
);

let sharedClient: PavraFamilyClient | null = null;
let hydrateInFlight: Promise<void> | null = null;

async function mobileAsyncStorage() {
  return (await import("expo-sqlite/kv-store")).default;
}

const loadMobileDpop = () => import("../cloud/dpop");

// Lazily import ../cloud/dpop so Hermes uses ExpoCrypto while Node unit tests never load Expo.
export const mobileDpopCryptoLayer: Layer.Layer<Digest.Digest | SecureRandom.SecureRandom> =
  Layer.unwrap(Effect.promise(loadMobileDpop).pipe(Effect.map((dpop) => dpop.layer)));

export function loadMobileDpopProofKey() {
  return Effect.promise(loadMobileDpop).pipe(Effect.flatMap((dpop) => dpop.loadOrCreateProofKey()));
}

/** Propagates storage failures so callers never mistake a read error for signed-out state. */
export async function readMobileFamilyLocation(): Promise<string | null> {
  const storage = await mobileAsyncStorage();
  return await storage.getItem(MOBILE_FAMILY_LOCATION_KEY);
}

export async function writeMobileFamilyLocation(value: string | null): Promise<void> {
  const storage = await mobileAsyncStorage();
  if (value === null) {
    await storage.removeItem(MOBILE_FAMILY_LOCATION_KEY);
    appAtomRegistry.set(familyLocationAtom, null);
    appAtomRegistry.set(familyPresenceAtom, "none");
    appAtomRegistry.set(familySessionStateAtom, "signedOut");
    return;
  }
  // Never persist anything other than validated origin + deviceId.
  const location = parseStoredFamilyLocation(value);
  if (location === null) {
    throw new Error("Invalid family location.");
  }
  const previous = appAtomRegistry.get(familyLocationAtom);
  await storage.setItem(
    MOBILE_FAMILY_LOCATION_KEY,
    JSON.stringify({ origin: location.origin, deviceId: location.deviceId }),
  );
  appAtomRegistry.set(familyRevokedNoticeAtom, false);
  appAtomRegistry.set(familyLocationAtom, location);
  appAtomRegistry.set(familyPresenceAtom, "saved");
  if (previous?.origin !== location.origin || previous?.deviceId !== location.deviceId) {
    appAtomRegistry.set(familySessionStateAtom, "unknown");
  }
}

export function createMobileFamilyClient(): PavraFamilyClient {
  return createPavraFamilyClient({
    loadKey: loadMobileDpopProofKey,
    cryptoLayer: mobileDpopCryptoLayer,
    read: readMobileFamilyLocation,
    write: writeMobileFamilyLocation,
  });
}

export function getMobileFamilyClient(): PavraFamilyClient {
  sharedClient ??= createMobileFamilyClient();
  return sharedClient;
}

export function markMobileFamilyRevoked(): void {
  appAtomRegistry.set(familyRevokedNoticeAtom, true);
  appAtomRegistry.set(familyLocationAtom, null);
  appAtomRegistry.set(familyPresenceAtom, "none");
  appAtomRegistry.set(familySessionStateAtom, "signedOut");
  void getMobileFamilyClient()
    .forgetLocal()
    .catch(() => {});
}

export function setMobileFamilySessionState(state: FamilyMemberSessionState): void {
  appAtomRegistry.set(familySessionStateAtom, state);
}

export function getMobileFamilySessionState(): FamilyMemberSessionState {
  return appAtomRegistry.get(familySessionStateAtom);
}

export function dismissMobileFamilyRevokedNotice(): void {
  appAtomRegistry.set(familyRevokedNoticeAtom, false);
}

function needsMobileFamilyHydration(): boolean {
  const presence = appAtomRegistry.get(familyPresenceAtom);
  return (
    presence === "unknown" ||
    (presence === "saved" && appAtomRegistry.get(familyLocationAtom) === null)
  );
}

export function hydrateMobileFamilyPresence(
  readLocation: () => Promise<string | null> = readMobileFamilyLocation,
): Promise<void> {
  if (!needsMobileFamilyHydration()) return Promise.resolve();
  hydrateInFlight ??= readLocation()
    .then(
      (raw) => {
        if (!needsMobileFamilyHydration()) return;
        const parsed = parseStoredFamilyLocation(raw);
        appAtomRegistry.set(familyLocationAtom, parsed);
        appAtomRegistry.set(familyPresenceAtom, parsed === null ? "none" : "saved");
        if (parsed === null) {
          appAtomRegistry.set(familySessionStateAtom, "signedOut");
        }
      },
      () => {
        // Keep current state on read failure rather than claiming there is no stored family.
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

export function useFamilyLocation(): PavraFamilyLocation | null {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Hydrate the saved location on first access.
  useEffect(() => {
    void hydrateMobileFamilyPresence();
  }, []);
  return useAtomValue(familyLocationAtom);
}

export function useFamilyRevokedNotice(): boolean {
  return useAtomValue(familyRevokedNoticeAtom);
}

export function useFamilySessionState(): FamilyMemberSessionState {
  return useAtomValue(familySessionStateAtom);
}
