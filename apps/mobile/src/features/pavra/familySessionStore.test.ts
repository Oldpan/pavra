import { pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  familyLocationAtom,
  familyPresenceAtom,
  familyRevokedNoticeAtom,
  familySessionStateAtom,
  hydrateMobileFamilyPresence,
} from "./familySessionStore";

const ORIGIN = pavraRelayOrigin("wss://relay.example.test", new Uint8Array(32).fill(7));
const DEVICE_ID = "22222222-2222-4222-8222-222222222222";
const STORED_LOCATION = { origin: ORIGIN, deviceId: DEVICE_ID };

function resetAppFamilyAtoms(): void {
  appAtomRegistry.set(familyPresenceAtom, "unknown");
  appAtomRegistry.set(familyLocationAtom, null);
  appAtomRegistry.set(familyRevokedNoticeAtom, false);
  appAtomRegistry.set(familySessionStateAtom, "unknown");
}

afterEach(() => {
  vi.useRealTimers();
  resetAppFamilyAtoms();
});

describe("familySessionStore atom persistence & hydration", () => {
  it("retains written values across a 25ms timer with zero subscribers on a real AtomRegistry", async () => {
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    const ephemeralAtom = Atom.make<string | null>(null);
    try {
      registry.set(ephemeralAtom, "disposed");
      registry.set(familyPresenceAtom, "saved");
      registry.set(familyLocationAtom, STORED_LOCATION);
      registry.set(familyRevokedNoticeAtom, true);
      registry.set(familySessionStateAtom, "active");

      await vi.advanceTimersByTimeAsync(25);

      // Control atom proves AtomRegistry's idle disposal timer fired at <=25ms.
      expect(registry.get(ephemeralAtom)).toBeNull();
      expect(registry.get(familyPresenceAtom)).toBe("saved");
      expect(registry.get(familyLocationAtom)).toEqual(STORED_LOCATION);
      expect(registry.get(familyRevokedNoticeAtom)).toBe(true);
      expect(registry.get(familySessionStateAtom)).toBe("active");
    } finally {
      registry.dispose();
    }
  });

  it("hydrates from storage and retains location on appAtomRegistry with zero subscribers", async () => {
    vi.useFakeTimers();
    const readLocation = vi.fn(async () => JSON.stringify(STORED_LOCATION));
    resetAppFamilyAtoms();

    await hydrateMobileFamilyPresence(readLocation);
    await vi.advanceTimersByTimeAsync(25);

    expect(readLocation).toHaveBeenCalledTimes(1);
    expect(appAtomRegistry.get(familyPresenceAtom)).toBe("saved");
    expect(appAtomRegistry.get(familyLocationAtom)).toEqual(STORED_LOCATION);

    // Already hydrated with a non-null location: skip redundant storage reads.
    await hydrateMobileFamilyPresence(readLocation);
    expect(readLocation).toHaveBeenCalledTimes(1);
  });

  it("re-reads storage when familyPresenceAtom is saved but familyLocationAtom is null", async () => {
    const readLocation = vi.fn(async () => JSON.stringify(STORED_LOCATION));
    appAtomRegistry.set(familyPresenceAtom, "saved");
    appAtomRegistry.set(familyLocationAtom, null);
    appAtomRegistry.set(familySessionStateAtom, "active");

    await hydrateMobileFamilyPresence(readLocation);

    expect(readLocation).toHaveBeenCalledTimes(1);
    expect(appAtomRegistry.get(familyPresenceAtom)).toBe("saved");
    expect(appAtomRegistry.get(familyLocationAtom)).toEqual(STORED_LOCATION);
    expect(appAtomRegistry.get(familySessionStateAtom)).toBe("active");
  });

  it("reconciles to none/signedOut if storage is empty while presence was saved with null location", async () => {
    const readLocation = vi.fn(async () => null);
    appAtomRegistry.set(familyPresenceAtom, "saved");
    appAtomRegistry.set(familyLocationAtom, null);
    appAtomRegistry.set(familySessionStateAtom, "active");

    await hydrateMobileFamilyPresence(readLocation);

    expect(readLocation).toHaveBeenCalledTimes(1);
    expect(appAtomRegistry.get(familyPresenceAtom)).toBe("none");
    expect(appAtomRegistry.get(familyLocationAtom)).toBeNull();
    expect(appAtomRegistry.get(familySessionStateAtom)).toBe("signedOut");
  });
});
