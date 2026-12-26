import {
  createPavraFamilyClient,
  encodeFamilyCode,
  encodeFamilyKey,
  familyErrorCode,
  parseFamilyCode,
  parseFamilyKey,
} from "@t3tools/client-runtime/pavra/family";
import {
  INITIAL_FAMILY_COORDINATOR_SELECTION,
  type FamilyCoordinatorCandidate,
  reconcileFamilyCoordinatorSelection,
  resolveFamilyCoordinators,
  resolveFamilyCoordinatorSelection,
  selectFamilyCoordinator,
} from "@t3tools/client-runtime/pavra/familyHosts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_FAMILY_AVATARS,
  PAVRA_FAMILY_DEVICE_PATH,
  pavraFamilyProofInput,
  type PavraFamilyInvitation,
  type PavraFamilyMember,
} from "@t3tools/contracts/pavraFamily";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildFamilyQrSvgModel,
  createFamilyAsyncGuard,
  defaultMobileFamilyDeviceLabel,
  describeFamilyTarget,
  familyErrorMessage,
  formatFamilyCodeDisplay,
  isLastFamilyDevice,
  otherFamilyDevices,
  parseStoredFamilyLocation,
  resolveFamilyViewMode,
  validateFamilyName,
} from "./family.logic";
import { createMobileFamilyClient } from "./familySessionStore";

const HOST_PUBLIC_KEY = new Uint8Array(32).fill(7);
const HOST_PUBLIC_KEY_B = new Uint8Array(32).fill(9);
const ORIGIN = pavraRelayOrigin("wss://relay.example.test", HOST_PUBLIC_KEY);
const HOST_ID = pavraHostId(HOST_PUBLIC_KEY);
const HOST_ID_B = pavraHostId(HOST_PUBLIC_KEY_B);
const HOST_FP = `${HOST_ID.slice(0, 8)}…${HOST_ID.slice(-8)}`;
const HOST_FP_B = `${HOST_ID_B.slice(0, 8)}…${HOST_ID_B.slice(-8)}`;
const KEY_HEX = "a".repeat(64);
const EXPIRES_AT = "2027-01-01T12:00:00.000Z";
const JOIN_INVITE: PavraFamilyInvitation = {
  origin: ORIGIN,
  key: KEY_HEX,
  kind: "join",
  expiresAt: EXPIRES_AT,
};
const DEVICE_INVITE: PavraFamilyInvitation = {
  origin: ORIGIN,
  key: "b".repeat(64),
  kind: "device",
  expiresAt: EXPIRES_AT,
};

const MEMBER: PavraFamilyMember = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Alice",
  avatar: "🐱",
  joinedAt: "2026-12-16T08:00:00.000Z",
  devices: [
    {
      id: "22222222-2222-4222-8222-222222222222",
      label: "Android",
      addedAt: "2026-12-16T08:00:00.000Z",
    },
    {
      id: "33333333-3333-4333-8333-333333333333",
      label: "Mac",
      addedAt: "2026-12-16T09:00:00.000Z",
    },
  ],
};

describe("family key & code parsing", () => {
  it("round-trips strict PAVRA-FAMILY-1 keys and rejects tampered or ordinary pairing payloads", () => {
    const encoded = encodeFamilyKey(JOIN_INVITE);
    expect(encoded.startsWith("PAVRA-FAMILY-1.")).toBe(true);
    expect(parseFamilyKey(`  ${encoded}\n`)).toEqual(JOIN_INVITE);

    const encodedDevice = encodeFamilyKey(DEVICE_INVITE);
    expect(parseFamilyKey(encodedDevice)).toEqual(DEVICE_INVITE);

    for (const invalid of [
      "",
      `${ORIGIN}/pair#token=abc`,
      "PAVRA-FAMILY-2.eyJ9",
      "PAVRA-FAMILY-1.not-base64!!!",
      `PAVRA-FAMILY-1.${Buffer.from(
        JSON.stringify({ ...JOIN_INVITE, origin: "https://evil.example" }),
      ).toString("base64url")}`,
      `PAVRA-FAMILY-1.${Buffer.from(JSON.stringify({ ...JOIN_INVITE, extra: true })).toString(
        "base64url",
      )}`,
      `PAVRA-FAMILY-1.${Buffer.from(
        JSON.stringify({ ...JOIN_INVITE, key: "A".repeat(64) }),
      ).toString("base64url")}`,
      encodeFamilyCode("12345678"),
    ]) {
      expect(parseFamilyKey(invalid)).toBeNull();
    }
  });

  it("encodes and parses 8-digit confirmation codes from QR and manual input", () => {
    const qrPayload = encodeFamilyCode("01928374");
    expect(qrPayload.startsWith("PAVRA-FAMILY-CODE-1.")).toBe(true);
    expect(parseFamilyCode(qrPayload)).toBe("01928374");
    expect(parseFamilyCode("0192 8374")).toBe("01928374");
    expect(parseFamilyCode("0192-8374")).toBe("01928374");
    expect(formatFamilyCodeDisplay("01928374")).toBe("0192 8374");

    for (const bad of ["", "1234567", "123456789", "1234abcd", encodeFamilyKey(JOIN_INVITE)]) {
      expect(parseFamilyCode(bad)).toBeNull();
    }
  });
});

describe("family validation, labels, and target metadata", () => {
  it("validates nicknames against empty, max 40, control chars, and bidi overrides", () => {
    expect(validateFamilyName("  Xiao Ming  ")).toEqual({ ok: true, value: "Xiao Ming" });
    expect(validateFamilyName("   ")).toEqual({ ok: false, reason: "empty" });
    expect(validateFamilyName("a".repeat(41))).toEqual({ ok: false, reason: "tooLong" });
    expect(validateFamilyName("Alice\u0007")).toEqual({ ok: false, reason: "invalidChars" });
    expect(validateFamilyName("Alice\n")).toEqual({ ok: false, reason: "invalidChars" });
    expect(validateFamilyName("Alice\u202Ebob")).toEqual({ ok: false, reason: "invalidChars" });
    expect(validateFamilyName("Alice\u2066bob")).toEqual({ ok: false, reason: "invalidChars" });
  });

  it("uses generic platform labels, 8 emoji avatars, target fingerprint, and SVG QR output", () => {
    expect(defaultMobileFamilyDeviceLabel("android")).toBe("Android");
    expect(defaultMobileFamilyDeviceLabel("ios")).toBe("iOS");
    expect(PAVRA_FAMILY_AVATARS).toHaveLength(8);

    const target = describeFamilyTarget(ORIGIN);
    expect(target).toEqual({
      origin: ORIGIN,
      relayHost: "relay.example.test",
      hostId: HOST_ID,
      shortHostId: `${HOST_ID.slice(0, 8)}…${HOST_ID.slice(-8)}`,
    });
    expect(describeFamilyTarget("https://example.com")).toBeNull();

    const qr = buildFamilyQrSvgModel(encodeFamilyCode("12345678"));
    expect(qr).not.toBeNull();
    expect(qr!.viewBoxSize).toBeGreaterThan(21);
    expect(qr!.pathData.length).toBeGreaterThan(20);
  });
});

describe("owner coordinator gating & member device helpers", () => {
  const coordinatorConfig = (
    name: string,
    pavraFamily?: true,
    hostId: string = HOST_ID,
  ): FamilyCoordinatorCandidate["serverConfig"] => ({
    pavraHost: { role: "coordinator", id: hostId, name },
    ...(pavraFamily ? { pavraFamily } : {}),
  });

  it("admits only connected coordinators with pavraFamily=true and full admin permissions, rejecting legacy/member hosts and disambiguating same names", () => {
    const envReadyA = EnvironmentId.make("env-spark-a");
    const envReadyB = EnvironmentId.make("env-spark-b");
    const envOffline = EnvironmentId.make("env-offline");
    const envOld = EnvironmentId.make("env-old");
    const envLegacy = EnvironmentId.make("env-legacy");
    const envDenied = EnvironmentId.make("env-denied");
    const envMember = EnvironmentId.make("env-mac");

    const candidates: readonly FamilyCoordinatorCandidate[] = [
      {
        environmentId: envReadyA,
        label: "Spark A",
        connection: { phase: "connected" },
        serverConfig: coordinatorConfig("Spark A", true, HOST_ID),
        canAdmin: true,
      },
      {
        environmentId: envReadyB,
        label: "Spark B",
        connection: { phase: "connected" },
        serverConfig: coordinatorConfig("Spark B", true, HOST_ID_B),
        canAdmin: true,
      },
      {
        environmentId: envOffline,
        label: "Backup",
        connection: { phase: "offline" },
        serverConfig: coordinatorConfig("Backup", true),
        canAdmin: true,
      },
      {
        environmentId: envOld,
        label: "Older",
        connection: { phase: "connected" },
        serverConfig: coordinatorConfig("Older"),
        canAdmin: true,
      },
      {
        environmentId: envLegacy,
        label: "Legacy",
        connection: { phase: "connected" },
        serverConfig: {
          pavraMachine: {
            role: "coordinator",
            name: "Legacy",
            supervisorThreadId: ThreadId.make("pavra-supervisor-legacy"),
          },
        },
        canAdmin: true,
      },
      {
        environmentId: envDenied,
        label: "Restricted",
        connection: { phase: "connected" },
        serverConfig: coordinatorConfig("Restricted", true),
        canAdmin: false,
      },
      {
        environmentId: envMember,
        label: "Mac",
        connection: { phase: "connected" },
        serverConfig: {
          pavraMachine: {
            role: "member",
            name: "Mac",
            supervisorThreadId: ThreadId.make("pavra-supervisor-mac"),
          },
          pavraFamily: true,
        },
        canAdmin: true,
      },
    ];

    const resolved = resolveFamilyCoordinators(candidates);
    expect(resolved.eligible.map((entry) => [entry.environmentId, entry.displayName])).toEqual([
      [envReadyA, "Spark A"],
      [envReadyB, "Spark B"],
    ]);

    // Same-name different hosts receive lowercase first8…last8 fingerprint suffixes.
    const sameNameCandidates: readonly FamilyCoordinatorCandidate[] = [
      {
        environmentId: envReadyA,
        label: "Spark",
        connection: { phase: "connected" },
        serverConfig: coordinatorConfig("Spark", true, HOST_ID),
        canAdmin: true,
      },
      {
        environmentId: envReadyB,
        label: "Spark",
        connection: { phase: "connected" },
        serverConfig: coordinatorConfig("Spark", true, HOST_ID_B),
        canAdmin: true,
      },
    ];
    expect(
      resolveFamilyCoordinators(sameNameCandidates).eligible.map(
        ({ environmentId, displayName: label }) => ({ environmentId, label }),
      ),
    ).toEqual([
      { environmentId: envReadyA, label: `Spark (${HOST_FP})` },
      { environmentId: envReadyB, label: `Spark (${HOST_FP_B})` },
    ]);

    // Shared coordinator state pins B across disconnects/revocations and restores B on reconnect.
    const resolvedBoth = resolveFamilyCoordinators(sameNameCandidates);
    expect(
      resolveFamilyCoordinatorSelection(
        reconcileFamilyCoordinatorSelection(INITIAL_FAMILY_COORDINATOR_SELECTION, resolvedBoth),
        resolvedBoth,
      ).kind,
    ).toBe("choose");
    const selectedB = selectFamilyCoordinator(resolvedBoth, envReadyB);
    const resolvedBOffline = resolveFamilyCoordinators([
      sameNameCandidates[0]!,
      { ...sameNameCandidates[1]!, connection: { phase: "reconnecting" } },
    ]);
    const offlineView = resolveFamilyCoordinatorSelection(selectedB, resolvedBOffline);
    expect(offlineView.kind).toBe("unavailable");
    if (offlineView.kind === "unavailable") {
      expect(offlineView.reason).toBe("offline");
      expect(offlineView.selected.environmentId).toBe(envReadyB);
      expect(offlineView.alternatives.map((item) => item.environmentId)).toEqual([envReadyA]);
    }
    const recoveredView = resolveFamilyCoordinatorSelection(selectedB, resolvedBoth);
    expect(recoveredView.kind).toBe("active");
    if (recoveredView.kind === "active") {
      expect(recoveredView.coordinator.environmentId).toBe(envReadyB);
    }
  });

  it("hides owner view unless an eligible coordinator is online and authorized", () => {
    expect(
      resolveFamilyViewMode({
        hasEligibleCoordinator: false,
        chosenMode: "owner",
      }),
    ).toBe("member");
    expect(
      resolveFamilyViewMode({
        hasEligibleCoordinator: true,
        chosenMode: null,
      }),
    ).toBe("owner");
    expect(
      resolveFamilyViewMode({
        hasEligibleCoordinator: true,
        chosenMode: "member",
      }),
    ).toBe("member");
  });

  it("identifies last device before logout and excludes self from revokeDevice list", () => {
    expect(isLastFamilyDevice(MEMBER, MEMBER.devices[0]!.id)).toBe(false);
    expect(otherFamilyDevices(MEMBER, MEMBER.devices[0]!.id)).toEqual([MEMBER.devices[1]]);

    const singleDeviceMember: PavraFamilyMember = {
      ...MEMBER,
      devices: [MEMBER.devices[0]!],
    };
    expect(isLastFamilyDevice(singleDeviceMember, MEMBER.devices[0]!.id)).toBe(true);
    expect(otherFamilyDevices(singleDeviceMember, MEMBER.devices[0]!.id)).toEqual([]);
  });

  it("drops stale poll tokens once a mutation or revocation advances the epoch", () => {
    const guard = createFamilyAsyncGuard();
    const pollToken = guard.current();
    expect(guard.isCurrent(pollToken)).toBe(true);
    const logoutToken = guard.begin();
    expect(guard.isCurrent(pollToken)).toBe(false);
    expect(guard.isCurrent(logoutToken)).toBe(true);
    guard.invalidate();
    expect(guard.isCurrent(logoutToken)).toBe(false);
  });

  it("validates stored family location strictly to origin + UUID deviceId", () => {
    expect(
      parseStoredFamilyLocation(
        JSON.stringify({ origin: ORIGIN, deviceId: MEMBER.devices[0]!.id }),
      ),
    ).toEqual({ origin: ORIGIN, deviceId: MEMBER.devices[0]!.id });

    for (const bad of [
      null,
      "",
      "{}",
      JSON.stringify({ origin: "https://example.com", deviceId: MEMBER.devices[0]!.id }),
      JSON.stringify({ origin: ORIGIN, deviceId: "not-a-uuid" }),
      JSON.stringify({
        origin: ORIGIN,
        deviceId: MEMBER.devices[0]!.id,
        key: KEY_HEX,
      }),
    ]) {
      expect(parseStoredFamilyLocation(bad)).toBeNull();
    }
  });
});

describe("family client storage, cryptoLayer & DPoP request binding", () => {
  it("constructs the mobile family client lazily without eagerly loading Expo modules", () => {
    const mobileClient = createMobileFamilyClient();
    expect(typeof mobileClient.restore).toBe("function");
    expect(typeof mobileClient.join).toBe("function");
    expect(typeof mobileClient.claim).toBe("function");
    expect(typeof mobileClient.send).toBe("function");
  });

  it("treats storage read failures as unavailable instead of signedOut so existing identity is never overwritten", async () => {
    const write = vi.fn<(value: string | null) => Promise<void>>();
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const client = createPavraFamilyClient({
      loadKey: () =>
        Effect.succeed({
          publicJwk: { kty: "EC", crv: "P-256", x: "x".repeat(43), y: "y".repeat(43) },
          sign: () => Effect.succeed(new Uint8Array(64)),
        }),
      read: async () => {
        throw new Error("sqlite busy");
      },
      write,
      fetch: fetchMock,
      retryDelayMs: 0,
    });

    await expect(client.restore()).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      client.join(JOIN_INVITE, { name: "Alice", avatar: "🐱", label: "Android" }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(write).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses injected cryptoLayer, stores only origin + deviceId, binds DPoP proof, clears on revoke, preserves on offline", async () => {
    let stored: string | null = null;
    const writes: Array<string | null> = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    let digestCalls = 0;
    let randomCalls = 0;

    const customCryptoLayer = Layer.mergeAll(
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => {
          randomCalls += 1;
          return new Uint8Array(size).fill(3);
        }),
      ),
      Layer.succeed(
        Digest.Digest,
        Digest.Digest.of({
          digest: () => {
            digestCalls += 1;
            return Effect.succeed(new Uint8Array(32).fill(5));
          },
          digestHex: () => Effect.succeed("05".repeat(32)),
        }),
      ),
    );

    const client = createPavraFamilyClient({
      loadKey: () =>
        Effect.succeed({
          publicJwk: { kty: "EC", crv: "P-256", x: "x".repeat(43), y: "y".repeat(43) },
          sign: () => Effect.succeed(new Uint8Array(64)),
        }),
      cryptoLayer: customCryptoLayer,
      read: async () => stored,
      write: async (value) => {
        stored = value;
        writes.push(value);
      },
      fetch: fetchMock,
      retryDelayMs: 0,
    });

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          state: "active",
          deviceId: MEMBER.devices[0]!.id,
          member: MEMBER,
          invites: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const joined = await client.join(JOIN_INVITE, {
      name: "Alice",
      avatar: "🐱",
      label: "Android",
    });
    expect(joined.state).toBe("active");
    expect(randomCalls).toBeGreaterThan(0);
    expect(digestCalls).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [requestUrl, requestInit] = fetchMock.mock.calls[0]!;
    expect(requestUrl).toBe(`${ORIGIN}${PAVRA_FAMILY_DEVICE_PATH}`);
    expect(requestInit?.credentials).toBe("omit");
    expect(requestInit?.method).toBe("POST");
    const sentBody = String(requestInit?.body);
    expect(JSON.parse(sentBody)).toEqual({
      hostId: HOST_ID,
      command: {
        action: "join",
        key: KEY_HEX,
        name: "Alice",
        avatar: "🐱",
        label: "Android",
      },
    });
    expect(pavraFamilyProofInput(sentBody)).toBe(`pavra-family-v1:${sentBody}`);
    expect((requestInit?.headers as Record<string, string>)?.dpop?.split(".")).toHaveLength(3);

    // Storage holds ONLY origin + deviceId, never raw key, code, nickname, or avatar.
    expect(stored).not.toBeNull();
    expect(JSON.parse(stored!)).toEqual({
      origin: ORIGIN,
      deviceId: MEMBER.devices[0]!.id,
    });
    expect(stored).not.toContain(KEY_HEX);
    expect(stored).not.toContain("Alice");

    // Transient network error preserves stored location for later recovery (retries once).
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    await expect(client.restore()).rejects.toMatchObject({ code: "unavailable" });
    expect(stored).not.toBeNull();

    // Explicit revocation clears stored location immediately.
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "revoked" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(client.restore()).rejects.toMatchObject({ code: "revoked" });
    expect(stored).toBeNull();
    expect(writes.at(-1)).toBeNull();
    expect(familyErrorCode({ code: "invalidCode" })).toBe("invalidCode");
    expect(familyErrorMessage("invalidCode")).toContain("8-digit");
  });
});
