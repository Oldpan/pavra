import {
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  createPavraFamilyClient,
  encodeFamilyCode,
  encodeFamilyKey,
  familyErrorCode,
  parseFamilyCode,
  parseFamilyKey,
  PavraFamilyError,
} from "@t3tools/client-runtime/pavra/family";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  pavraFamilyProofInput,
  ThreadId,
  WS_METHODS,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type PavraFamilyAdminInput,
  type PavraFamilyAdminResult,
  type PavraFamilyInvitation,
} from "@t3tools/contracts";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { connectionAtomRuntime } from "../connection/runtime";
import { projectEnvironment } from "../state/projects";
import { environmentSession } from "../state/session";
import {
  familyAdminEnvironmentIdsKey,
  familyAdminPermissionsAtom,
  runPavraFamilyAdmin,
} from "./familyClient";
import {
  canRevokeMemberDevice,
  defaultFamilyDeviceLabel,
  describeFamilyOrigin,
  formatFamilyConfirmationCode,
  isLastMemberDevice,
  isOrdinaryPairingInput,
  isRevealedInvitationStillActive,
  resolveFamilyCoordinators,
  selectFamilyCoordinatorId,
  validateFamilyDeviceLabel,
  validateFamilyName,
  type FamilyCoordinatorCandidateInput,
} from "./familyLogic";
import { parseFamilyLocation } from "./familyStorage";

const TEST_PUBKEY = new Uint8Array(32).fill(0x42);
const TEST_ORIGIN = pavraRelayOrigin("wss://relay.example.test", TEST_PUBKEY);
const TEST_HOST_ID = pavraHostId(TEST_PUBKEY);
const TEST_KEY = "a".repeat(64);
const TEST_MEMBER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TEST_DEVICE_ID = "11111111-1111-4111-8111-111111111111";
const TEST_INVITE_ID = "33333333-3333-4333-8333-333333333333";
const TEST_EXPIRES = "2099-01-01T00:00:00.000Z";

const isFamilyError = Schema.is(PavraFamilyError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

const FULL_FAMILY_ADMIN_SCOPES: readonly AuthEnvironmentScope[] = [
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
];

function makeInvitation(overrides: Partial<PavraFamilyInvitation> = {}): PavraFamilyInvitation {
  return {
    origin: TEST_ORIGIN,
    key: TEST_KEY,
    kind: "join",
    expiresAt: TEST_EXPIRES,
    ...overrides,
  };
}

function makeAuthSession(permissions: readonly AuthEnvironmentScope[]): AuthSessionState {
  return {
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["dpop-access-token"],
      sessionCookieName: "t3_session",
    },
    permissions,
  };
}

function makeRealAdminHarness(options: {
  readonly environmentId: EnvironmentId;
  readonly permissions: readonly AuthEnvironmentScope[];
  readonly onAdminCall: (input: PavraFamilyAdminInput) => PavraFamilyAdminResult;
}) {
  const target = new PrimaryConnectionTarget({
    environmentId: options.environmentId,
    label: "Spark",
    httpBaseUrl: "https://example.test",
    wsBaseUrl: "wss://example.test",
  });
  const session = {
    client: {
      [WS_METHODS.pavraFamilyAdmin]: (input: PavraFamilyAdminInput) =>
        Effect.sync(() => options.onAdminCall(input)),
    },
  };

  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (targetId, effect) =>
    targetId === options.environmentId
      ? SubscriptionRef.make(Option.some(session)).pipe(
          Effect.flatMap((sessionRef) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, {
              target,
              session: sessionRef,
            } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
          ),
        )
      : Effect.fail(
          new EnvironmentRegistry.EnvironmentNotRegisteredError({ environmentId: targetId }),
        );

  const envRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

  const runtimeContext = Context.make(EnvironmentRegistry.EnvironmentRegistry, envRegistry);
  const sessionAtom = environmentSession.sessionStateAtom(options.environmentId);
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(connectionAtomRuntime, AsyncResult.success(runtimeContext as never), {
        skipInitialRun: true,
      }),
      Atom.initialValue(sessionAtom, AsyncResult.success(makeAuthSession(options.permissions)), {
        skipInitialRun: true,
      }),
    ],
  });
  const unmounts = [registry.mount(connectionAtomRuntime), registry.mount(sessionAtom)];
  return {
    registry,
    [Symbol.dispose]() {
      for (const unmount of unmounts) unmount();
      registry.dispose();
    },
  };
}

describe("family invitation keys, confirmation codes, and storage", () => {
  it("round-trips join and device keys, validates confirmation codes, and enforces strict location storage", () => {
    for (const kind of ["join", "device"] as const) {
      const invitation = makeInvitation({ kind });
      const encoded = encodeFamilyKey(invitation);
      expect(encoded.startsWith("PAVRA-FAMILY-1.")).toBe(true);
      expect(parseFamilyKey(encoded)).toEqual(invitation);
      expect(parseFamilyKey(`  ${encoded}\n`)).toEqual(invitation);
    }

    expect(parseFamilyKey("https://relay.example.test/pair?token=secret")).toBeNull();
    expect(isOrdinaryPairingInput("https://relay.example.test/pair?token=abc")).toBe(true);
    expect(isOrdinaryPairingInput("pavra-next://pair?token=abc")).toBe(true);
    expect(isOrdinaryPairingInput(encodeFamilyKey(makeInvitation()))).toBe(false);

    const encodedCode = encodeFamilyCode("04281975");
    expect(encodedCode).toBe("PAVRA-FAMILY-CODE-1.04281975");
    expect(parseFamilyCode(encodedCode)).toBe("04281975");
    expect(parseFamilyCode("0428 1975")).toBe("04281975");
    expect(parseFamilyCode("1234567")).toBeNull();
    expect(formatFamilyConfirmationCode("04281975")).toBe("0428 1975");

    // Strict location parser accepts only canonical relay origin + UUID with no extra fields.
    expect(
      parseFamilyLocation(JSON.stringify({ origin: TEST_ORIGIN, deviceId: TEST_DEVICE_ID })),
    ).toEqual({ origin: TEST_ORIGIN, deviceId: TEST_DEVICE_ID });
    expect(
      parseFamilyLocation(
        JSON.stringify({ origin: TEST_ORIGIN, deviceId: TEST_DEVICE_ID, extra: "nope" }),
      ),
    ).toBeNull();
    expect(
      parseFamilyLocation(
        JSON.stringify({ origin: "https://evil.example.com", deviceId: TEST_DEVICE_ID }),
      ),
    ).toBeNull();
    expect(
      parseFamilyLocation(JSON.stringify({ origin: TEST_ORIGIN, deviceId: "not-a-uuid" })),
    ).toBeNull();
  });
});

describe("family validation and coordinator resolution", () => {
  it("validates nicknames and device labels, derives generic labels, and describes canonical origins", () => {
    expect(validateFamilyName("  小明  ")).toEqual({ ok: true, value: "小明" });
    expect(validateFamilyName("   ")).toEqual({ ok: false, reason: "empty" });
    expect(validateFamilyName("a".repeat(41))).toEqual({ ok: false, reason: "tooLong" });
    expect(validateFamilyName("Alice\u202E")).toEqual({ ok: false, reason: "invalidChars" });

    expect(validateFamilyDeviceLabel("  Mac  ")).toEqual({ ok: true, value: "Mac" });
    expect(validateFamilyDeviceLabel("")).toEqual({ ok: false, reason: "empty" });
    expect(validateFamilyDeviceLabel("d".repeat(65))).toEqual({ ok: false, reason: "tooLong" });
    expect(validateFamilyDeviceLabel("Web\u200B")).toEqual({ ok: false, reason: "invalidChars" });

    expect(
      defaultFamilyDeviceLabel({ isElectron: true, platform: "MacIntel", userAgent: "Electron" }),
    ).toBe("Mac");
    expect(
      defaultFamilyDeviceLabel({ isElectron: false, platform: "MacIntel", userAgent: "Chrome" }),
    ).toBe("Web");

    const originDesc = describeFamilyOrigin(TEST_ORIGIN);
    expect(originDesc?.relayHost).toBe("relay.example.test");
    expect(originDesc?.hostId).toBe(TEST_HOST_ID);
    expect(describeFamilyOrigin(`${TEST_ORIGIN}/extra`)).toBeNull();
    expect(describeFamilyOrigin("https://evil.example.com")).toBeNull();
  });

  it("classifies coordinators accurately, checking permission before pavraFamily and skipping member machines", () => {
    const macMember = EnvironmentId.make("env-mac-member");
    const sparkEligible = EnvironmentId.make("env-spark-eligible");
    const sparkOffline = EnvironmentId.make("env-spark-offline");
    const sparkOld = EnvironmentId.make("env-spark-old");
    const sparkDenied = EnvironmentId.make("env-spark-denied");

    const environments: readonly FamilyCoordinatorCandidateInput[] = [
      {
        environmentId: macMember,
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
      },
      {
        environmentId: sparkEligible,
        label: "Spark",
        connection: { phase: "connected" },
        serverConfig: {
          pavraHost: { role: "coordinator", id: TEST_HOST_ID, name: "Spark" },
          pavraFamily: true,
        },
      },
      {
        environmentId: sparkOffline,
        label: "Spark Offline",
        connection: { phase: "offline" },
        serverConfig: {
          pavraHost: { role: "coordinator", id: TEST_HOST_ID, name: "Spark Offline" },
          pavraFamily: true,
        },
      },
      {
        environmentId: sparkOld,
        label: "Spark Old",
        connection: { phase: "connected" },
        serverConfig: {
          pavraHost: { role: "coordinator", id: TEST_HOST_ID, name: "Spark Old" },
        },
      },
      {
        // Real server omits config.pavraFamily when the session lacks admin scopes.
        environmentId: sparkDenied,
        label: "Spark Denied",
        connection: { phase: "connected" },
        serverConfig: {
          pavraHost: { role: "coordinator", id: TEST_HOST_ID, name: "Spark Denied" },
        },
      },
    ];

    const resolved = resolveFamilyCoordinators(
      environments,
      new Set([macMember, sparkEligible, sparkOffline, sparkOld]),
    );
    expect(resolved.eligible.map((item) => item.environmentId)).toEqual([sparkEligible]);
    expect(resolved.offline.map((item) => item.environmentId)).toEqual([sparkOffline]);
    expect(resolved.unsupported.map((item) => item.environmentId)).toEqual([sparkOld]);
    expect(resolved.denied.map((item) => item.environmentId)).toEqual([sparkDenied]);
    expect(selectFamilyCoordinatorId(resolved.eligible, macMember)).toBe(sparkEligible);
  });

  it("tracks last device, self-revocation guard, and revealed invitation liveness", () => {
    const member = {
      id: TEST_MEMBER_ID,
      name: "Alice",
      avatar: null,
      joinedAt: TEST_EXPIRES,
      devices: [{ id: TEST_DEVICE_ID, label: "Mac", addedAt: TEST_EXPIRES }],
    };
    expect(isLastMemberDevice(member)).toBe(true);
    expect(canRevokeMemberDevice(TEST_DEVICE_ID, TEST_DEVICE_ID)).toBe(false);
    expect(canRevokeMemberDevice(TEST_DEVICE_ID, "22222222-2222-4222-8222-222222222222")).toBe(
      true,
    );
    const inv = makeInvitation();
    expect(
      isRevealedInvitationStillActive(inv, [
        { id: TEST_INVITE_ID, kind: "join", memberId: null, expiresAt: TEST_EXPIRES },
      ]),
    ).toBe(true);
    expect(isRevealedInvitationStillActive(inv, [])).toBe(false);
  });
});

describe("real shared runtime and projectEnvironment.pavraFamilyAdmin wiring", () => {
  it("delegates device calls to shared createPavraFamilyClient, stores only origin+deviceId, and preserves location on unavailable", async () => {
    let stored: string | null = null;
    const fetchMock = vi.fn<typeof fetch>();

    const dummyKey = {
      publicJwk: {
        kty: "EC" as const,
        crv: "P-256" as const,
        x: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        y: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      },
      sign: () => Effect.succeed(new Uint8Array(64).fill(1)),
    };

    const client = createPavraFamilyClient({
      loadKey: () => Effect.succeed(dummyKey),
      read: async () => stored,
      write: async (next) => {
        stored = next;
      },
      fetch: fetchMock,
      retryDelayMs: 0,
    });

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          state: "active",
          deviceId: TEST_DEVICE_ID,
          member: {
            id: TEST_MEMBER_ID,
            name: "小明",
            avatar: "🐼",
            joinedAt: TEST_EXPIRES,
            devices: [{ id: TEST_DEVICE_ID, label: "Mac", addedAt: TEST_EXPIRES }],
          },
          invites: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const session = await client.join(makeInvitation(), {
      name: "小明",
      avatar: "🐼",
      label: "Mac",
    });
    expect(session.state).toBe("active");
    expect(parseFamilyLocation(stored)).toEqual({
      origin: TEST_ORIGIN,
      deviceId: TEST_DEVICE_ID,
    });
    expect(stored).not.toContain(TEST_KEY);
    expect(stored).not.toContain("小明");

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${TEST_ORIGIN}/api/pavra/family/device`);
    expect(init?.credentials).toBe("omit");
    expect(init?.redirect).toBe("error");
    const sentBody = String(init?.body ?? "");
    expect(pavraFamilyProofInput(sentBody)).toBe(`pavra-family-v1:${sentBody}`);

    // Transient unavailable during restore (both retry attempts) preserves saved location.
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await expect(client.restore()).rejects.toSatisfy(
      (error: unknown) => isFamilyError(error) && familyErrorCode(error) === "unavailable",
    );
    expect(stored).not.toBeNull();

    // Explicit revoked clears saved location.
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "revoked" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(client.restore()).rejects.toSatisfy(
      (error: unknown) => isFamilyError(error) && familyErrorCode(error) === "revoked",
    );
    expect(stored).toBeNull();
  });

  it("enforces real projectEnvironment.pavraFamilyAdmin permissionAtom and runAtomCommand dispatch", async () => {
    const sparkEnv = EnvironmentId.make("env-spark-real-admin");
    const calls: Array<PavraFamilyAdminInput> = [];
    const expected: PavraFamilyAdminResult = { members: [], invites: [] };

    {
      using harness = makeRealAdminHarness({
        environmentId: sparkEnv,
        permissions: FULL_FAMILY_ADMIN_SCOPES,
        onAdminCall: (input) => {
          calls.push(input);
          return expected;
        },
      });
      expect(
        harness.registry.get(projectEnvironment.pavraFamilyAdmin.permissionAtom(sparkEnv)),
      ).toBe(true);
      expect(
        harness.registry.get(
          familyAdminPermissionsAtom(familyAdminEnvironmentIdsKey([{ environmentId: sparkEnv }])),
        ),
      ).toEqual([true]);

      const result = await runPavraFamilyAdmin(harness.registry, sparkEnv, { action: "list" });
      expect(result._tag).toBe("Success");
      if (result._tag === "Success") expect(result.value).toEqual(expected);
      expect(calls).toEqual([{ action: "list" }]);
    }

    // Missing any required scope (including orchestration:read or access:write) denies both permissionAtom and RPC execution.
    for (const omitted of [AuthAccessWriteScope, AuthOrchestrationReadScope]) {
      const deniedCalls: Array<PavraFamilyAdminInput> = [];
      using harness = makeRealAdminHarness({
        environmentId: sparkEnv,
        permissions: FULL_FAMILY_ADMIN_SCOPES.filter((scope) => scope !== omitted),
        onAdminCall: (input) => {
          deniedCalls.push(input);
          return expected;
        },
      });
      expect(
        harness.registry.get(projectEnvironment.pavraFamilyAdmin.permissionAtom(sparkEnv)),
      ).toBe(false);
      const result = await runPavraFamilyAdmin(harness.registry, sparkEnv, { action: "list" });
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(isAuthorizationError(squashAtomCommandFailure(result))).toBe(true);
      }
      expect(deniedCalls).toHaveLength(0);
    }
  });
});
