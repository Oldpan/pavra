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
import {
  extractFamilyOwnerRoster,
  INITIAL_FAMILY_COORDINATOR_SELECTION,
  reconcileFamilyCoordinatorSelection,
  resolveFamilyCoordinators,
  resolveFamilyCoordinatorSelection,
  selectFamilyCoordinator,
  type FamilyCoordinatorCandidate,
} from "@t3tools/client-runtime/pavra/familyHosts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  pavraFamilyProofInput,
  type PavraFamilyAdminInput,
  type PavraFamilyAdminResult,
  type PavraFamilyInvitation,
} from "@t3tools/contracts/pavraFamily";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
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
  computeMessageReadStatus,
  defaultFamilyDeviceLabel,
  describeFamilyOrigin,
  extractShareableSideChatItems,
  filterFamilyRooms,
  findFirstUnreadMessageId,
  formatFamilyByteSize,
  formatFamilyConfirmationCode,
  isLastMemberDevice,
  isOrdinaryPairingInput,
  isRevealedInvitationStillActive,
  resolveFamilyRoomAvatar,
  resolveFamilyRoomDisplayTitle,
  sanitizeFamilyDownloadFilename,
  sanitizeMultilineExcerptDraft,
  validateFamilyDeviceLabel,
  validateFamilyExcerptLabel,
  validateFamilyExcerptText,
  validateFamilyMessageText,
  validateFamilyName,
  validateFamilyRoomTitle,
  validateFamilySeedQuote,
} from "./familyLogic";
import { hasAddEnvironmentQueryParam } from "./familyRoutes";
import { parseFamilyLocation } from "./familyStorage";

const TEST_PUBKEY = new Uint8Array(32).fill(0x42);
const TEST_PUBKEY_B = new Uint8Array(32).fill(0x73);
const TEST_ORIGIN = pavraRelayOrigin("wss://relay.example.test", TEST_PUBKEY);
const TEST_HOST_ID = pavraHostId(TEST_PUBKEY);
const TEST_HOST_ID_B = pavraHostId(TEST_PUBKEY_B);
const TEST_FP = `${TEST_HOST_ID.slice(0, 8)}…${TEST_HOST_ID.slice(-8)}`;
const TEST_FP_B = `${TEST_HOST_ID_B.slice(0, 8)}…${TEST_HOST_ID_B.slice(-8)}`;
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
  it("validates nicknames and device labels before trimming, derives generic labels, and uses unified lowercase fingerprints", () => {
    expect(validateFamilyName("  小明  ")).toEqual({ ok: true, value: "小明" });
    expect(validateFamilyName("   ")).toEqual({ ok: false, reason: "empty" });
    expect(validateFamilyName("a".repeat(41))).toEqual({ ok: false, reason: "tooLong" });
    for (const bad of ["\nAlice", "\tAlice", "\uFEFFAlice", "\u2028Alice", "\u202EAlice", "\t"]) {
      expect(validateFamilyName(bad)).toEqual({ ok: false, reason: "invalidChars" });
    }

    expect(validateFamilyDeviceLabel("  Mac  ")).toEqual({ ok: true, value: "Mac" });
    expect(validateFamilyDeviceLabel("")).toEqual({ ok: false, reason: "empty" });
    expect(validateFamilyDeviceLabel("d".repeat(65))).toEqual({ ok: false, reason: "tooLong" });
    for (const bad of ["Web\u200B", "\nMac", "\uFEFFMac", "\u2066Mac"]) {
      expect(validateFamilyDeviceLabel(bad)).toEqual({ ok: false, reason: "invalidChars" });
    }

    expect(
      defaultFamilyDeviceLabel({ isElectron: true, platform: "MacIntel", userAgent: "Electron" }),
    ).toBe("Mac");
    expect(
      defaultFamilyDeviceLabel({ isElectron: false, platform: "MacIntel", userAgent: "Chrome" }),
    ).toBe("Web");

    const originDesc = describeFamilyOrigin(TEST_ORIGIN);
    expect(originDesc).toEqual({
      origin: TEST_ORIGIN,
      relayHost: "relay.example.test",
      hostId: TEST_HOST_ID,
      hostFingerprint: TEST_FP,
    });
    expect(describeFamilyOrigin(`${TEST_ORIGIN}/extra`)).toBeNull();
    expect(describeFamilyOrigin("https://evil.example.com")).toBeNull();
  });

  it("classifies legacy/modern coordinators, disambiguates same-name hosts, and keeps B pinned across disconnects and revocations", () => {
    const macMember = EnvironmentId.make("env-mac-member");
    const sparkA = EnvironmentId.make("env-spark-a");
    const sparkB = EnvironmentId.make("env-spark-b");
    const sparkLegacy = EnvironmentId.make("env-spark-legacy");
    const sparkOld = EnvironmentId.make("env-spark-old");
    const sparkDenied = EnvironmentId.make("env-spark-denied");
    const sparkOffline = EnvironmentId.make("env-spark-offline");

    const environments: readonly FamilyCoordinatorCandidate[] = [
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
        canAdmin: true,
      },
      {
        environmentId: sparkA,
        label: "Spark",
        connection: { phase: "connected" },
        serverConfig: {
          pavraHost: { role: "coordinator", id: TEST_HOST_ID, name: "Spark" },
          pavraFamily: true,
        },
        canAdmin: true,
      },
      {
        environmentId: sparkB,
        label: "Spark",
        connection: { phase: "connected" },
        serverConfig: {
          pavraHost: { role: "coordinator", id: TEST_HOST_ID_B, name: "Spark" },
          pavraFamily: true,
        },
        canAdmin: true,
      },
      {
        environmentId: sparkLegacy,
        label: "Legacy Coordinator",
        connection: { phase: "connected" },
        serverConfig: {
          pavraMachine: {
            role: "coordinator",
            name: "Legacy Coordinator",
            supervisorThreadId: ThreadId.make("pavra-supervisor-legacy"),
          },
        },
        canAdmin: true,
      },
      {
        environmentId: sparkOld,
        label: "Spark Old",
        connection: { phase: "connected" },
        serverConfig: {
          pavraHost: { role: "coordinator", id: TEST_HOST_ID, name: "Spark Old" },
        },
        canAdmin: true,
      },
      {
        // Real server omits config.pavraFamily when the session lacks admin scopes.
        environmentId: sparkDenied,
        label: "Spark Denied",
        connection: { phase: "connected" },
        serverConfig: {
          pavraHost: { role: "coordinator", id: TEST_HOST_ID, name: "Spark Denied" },
        },
        canAdmin: false,
      },
      {
        environmentId: sparkOffline,
        label: "Spark Offline",
        connection: { phase: "offline" },
        serverConfig: {
          pavraHost: { role: "coordinator", id: TEST_HOST_ID, name: "Spark Offline" },
          pavraFamily: true,
        },
        canAdmin: true,
      },
    ];

    const resolved = resolveFamilyCoordinators(environments);
    expect(resolved.eligible.map((item) => [item.environmentId, item.displayName])).toEqual([
      [sparkA, `Spark (${TEST_FP})`],
      [sparkB, `Spark (${TEST_FP_B})`],
    ]);
    expect(resolved.offline.map((item) => item.environmentId)).toEqual([sparkOffline]);
    expect(resolved.unsupported.map((item) => item.environmentId)).toEqual([sparkLegacy, sparkOld]);
    expect(resolved.denied.map((item) => item.environmentId)).toEqual([sparkDenied]);

    // Multiple eligible hosts do not guess a default.
    const initial = reconcileFamilyCoordinatorSelection(
      INITIAL_FAMILY_COORDINATOR_SELECTION,
      resolved,
    );
    expect(resolveFamilyCoordinatorSelection(initial, resolved).kind).toBe("choose");

    // Selecting B and disconnecting B must keep B pinned and expose A only as an explicit alternative.
    const pinnedB = selectFamilyCoordinator(resolved, sparkB);
    const bOffline = resolveFamilyCoordinators(
      environments.map((item) =>
        item.environmentId === sparkB ? { ...item, connection: { phase: "offline" } } : item,
      ),
    );
    const offlineView = resolveFamilyCoordinatorSelection(pinnedB, bOffline);
    expect(offlineView.kind).toBe("unavailable");
    if (offlineView.kind === "unavailable") {
      expect(offlineView.reason).toBe("offline");
      expect(offlineView.selected.environmentId).toBe(sparkB);
      expect(offlineView.alternatives.map((item) => item.environmentId)).toEqual([sparkA]);
    }

    // Revoking B's permissions moves B to denied without switching to A, then recovers on restore.
    const bDenied = resolveFamilyCoordinators(
      environments.map((item) =>
        item.environmentId === sparkB ? { ...item, canAdmin: false } : item,
      ),
    );
    const deniedView = resolveFamilyCoordinatorSelection(pinnedB, bDenied);
    expect(deniedView.kind).toBe("unavailable");
    if (deniedView.kind === "unavailable") {
      expect(deniedView.reason).toBe("denied");
      expect(deniedView.selected.environmentId).toBe(sparkB);
    }
    expect(resolveFamilyCoordinatorSelection(pinnedB, resolved).kind).toBe("active");
  });

  it("tracks last device, self-revocation guard, revealed invitation liveness, and strips raw invitation from roster state", () => {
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

    const roster = extractFamilyOwnerRoster({
      members: [member],
      invites: [{ id: TEST_INVITE_ID, kind: "join", memberId: null, expiresAt: TEST_EXPIRES }],
      invitation: inv,
    });
    expect("invitation" in roster).toBe(false);
    expect(JSON.stringify(roster)).not.toContain(inv.key);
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

  it("validates Phase 3 family chat helpers, room filters, read receipts, query params, and shareable excerpts", () => {
    expect(hasAddEnvironmentQueryParam("?addEnvironment=1")).toBe(true);
    expect(hasAddEnvironmentQueryParam("?addEnvironment=%221%22")).toBe(true);
    expect(hasAddEnvironmentQueryParam("?addEnvironment=true")).toBe(true);
    expect(hasAddEnvironmentQueryParam("foo=bar&addEnvironment=1")).toBe(true);
    expect(hasAddEnvironmentQueryParam("foo=bar&addEnvironment=%221%22")).toBe(true);
    expect(hasAddEnvironmentQueryParam("?addEnvironment=0")).toBe(false);
    expect(hasAddEnvironmentQueryParam("?addEnvironment=false")).toBe(false);
    expect(hasAddEnvironmentQueryParam("")).toBe(false);
    expect(hasAddEnvironmentQueryParam(null)).toBe(false);
    expect(hasAddEnvironmentQueryParam(undefined)).toBe(false);
    expect(hasAddEnvironmentQueryParam({ addEnvironment: 1 })).toBe(true);
    expect(hasAddEnvironmentQueryParam({ addEnvironment: "1" })).toBe(true);
    expect(hasAddEnvironmentQueryParam({ addEnvironment: '"1"' })).toBe(true);
    expect(hasAddEnvironmentQueryParam({ addEnvironment: true })).toBe(true);
    expect(hasAddEnvironmentQueryParam({ addEnvironment: "true" })).toBe(true);
    expect(hasAddEnvironmentQueryParam({ addEnvironment: "0" })).toBe(false);
    expect(hasAddEnvironmentQueryParam({ addEnvironment: 0 })).toBe(false);
    expect(hasAddEnvironmentQueryParam({ addEnvironment: false })).toBe(false);

    expect(validateFamilyRoomTitle("  Weekend Plans  ")).toEqual({
      ok: true,
      value: "Weekend Plans",
    });
    expect(validateFamilyRoomTitle("   ")).toEqual({ ok: false, reason: "empty" });
    expect(validateFamilyRoomTitle("a".repeat(81))).toEqual({ ok: false, reason: "tooLong" });
    expect(validateFamilyRoomTitle("Bad\u202ETitle")).toEqual({
      ok: false,
      reason: "invalidChars",
    });

    expect(validateFamilyMessageText("Line 1\nLine 2")).toEqual({
      ok: true,
      value: "Line 1\nLine 2",
    });
    expect(validateFamilyMessageText("   \n  ")).toEqual({ ok: false, reason: "empty" });
    expect(validateFamilyMessageText("x".repeat(8_001))).toEqual({ ok: false, reason: "tooLong" });
    expect(validateFamilyMessageText("hi\u200Bthere")).toEqual({
      ok: false,
      reason: "invalidChars",
    });

    expect(validateFamilySeedQuote("  quoted\nline  ")).toEqual({
      ok: true,
      value: "quoted\nline",
    });
    expect(validateFamilySeedQuote("q".repeat(501))).toEqual({ ok: false, reason: "tooLong" });
    expect(validateFamilyExcerptLabel("Owner")).toEqual({ ok: true, value: "Owner" });
    expect(validateFamilyExcerptText("Shared summary")).toEqual({
      ok: true,
      value: "Shared summary",
    });
    expect(sanitizeMultilineExcerptDraft("  hi\u202E\r\nthere  ", 100)).toBe("hi\nthere");

    const ownerEntry = {
      kind: "owner" as const,
      id: "owner" as const,
      name: "Owner",
      avatar: null,
    };
    const memberEntry = {
      kind: "member" as const,
      id: TEST_MEMBER_ID,
      name: "小明",
      avatar: "🐼" as const,
    };
    const directoryById = { owner: ownerEntry, [TEST_MEMBER_ID]: memberEntry };

    const directRoom = {
      id: "10000000-0000-4000-8000-000000000001",
      kind: "direct-pavra" as const,
      title: "Pavra",
      participantIds: [TEST_MEMBER_ID],
      participants: [memberEntry],
      createdBy: TEST_MEMBER_ID,
      createdAt: TEST_EXPIRES,
      lastActivityAt: TEST_EXPIRES,
      lastSeq: 2,
      lastMessagePreview: "Hi",
      assistantEnabled: true,
      readOnly: false,
      originSummary: null,
      unreadCount: 0,
      selfLastReadSeq: 2,
    };
    const dmRoom = {
      ...directRoom,
      id: "10000000-0000-4000-8000-000000000002",
      kind: "dm" as const,
      title: "DM",
      participantIds: ["owner" as const, TEST_MEMBER_ID],
      participants: [ownerEntry, memberEntry],
      assistantEnabled: false,
    };
    const groupRoom = {
      ...dmRoom,
      id: "10000000-0000-4000-8000-000000000003",
      kind: "group" as const,
      title: "Family Group",
    };
    const topicRoom = {
      ...dmRoom,
      id: "10000000-0000-4000-8000-000000000004",
      kind: "topic" as const,
      title: "Trip Topic",
    };

    const allRooms = [directRoom, dmRoom, groupRoom, topicRoom];
    expect(filterFamilyRooms(allRooms, "all")).toHaveLength(4);
    expect(filterFamilyRooms(allRooms, "groups").map((r) => r.id)).toEqual([groupRoom.id]);
    expect(filterFamilyRooms(allRooms, "topics").map((r) => r.id)).toEqual([topicRoom.id]);

    expect(resolveFamilyRoomDisplayTitle(directRoom, TEST_MEMBER_ID, directoryById)).toBe("Pavra");
    expect(resolveFamilyRoomDisplayTitle(dmRoom, TEST_MEMBER_ID, directoryById)).toBe("Owner");
    expect(resolveFamilyRoomDisplayTitle(dmRoom, "owner", directoryById)).toBe("小明");
    expect(resolveFamilyRoomAvatar(directRoom, TEST_MEMBER_ID, directoryById)).toEqual({
      kind: "pavra",
    });
    expect(resolveFamilyRoomAvatar(dmRoom, "owner", directoryById)).toEqual({
      kind: "actor",
      avatar: "🐼",
    });

    const m1 = {
      id: "20000000-0000-4000-8000-000000000001",
      roomId: groupRoom.id,
      seq: 1,
      clientMessageId: null,
      author: ownerEntry,
      text: "Hello",
      mentions: [],
      replyToMessageId: null,
      invocationId: null,
      createdAt: TEST_EXPIRES,
    };
    const m2 = {
      ...m1,
      id: "20000000-0000-4000-8000-000000000002",
      seq: 2,
      author: memberEntry,
      text: "Hey!",
    };
    expect(findFirstUnreadMessageId([m1, m2], 1, "owner")).toBe(m2.id);
    expect(findFirstUnreadMessageId([m1, m2], 2, "owner")).toBeNull();
    expect(findFirstUnreadMessageId([m1, m2], 0, "owner")).toBeNull();

    const readStatus = computeMessageReadStatus({
      room: groupRoom,
      detail: {
        ...groupRoom,
        origin: null,
        readCursors: [{ actorId: TEST_MEMBER_ID, lastReadSeq: 2, readAt: TEST_EXPIRES }],
        mentionCandidates: [],
      },
      message: m1,
      messages: [m1, m2],
      selfActorId: "owner",
      directoryById,
    });
    expect(readStatus).toEqual({ kind: "group", readers: [memberEntry] });

    const sideThreadId = ThreadId.make("pavra-side-1");
    const otherThreadId = ThreadId.make("pavra-work-other");
    const extracted = extractShareableSideChatItems(
      [
        {
          position: 0,
          visibility: "local",
          sourceItemId: "item-1" as never,
          sourceThreadId: sideThreadId,
          item: {
            id: "item-1" as never,
            threadId: sideThreadId,
            type: "user_message",
            status: "completed",
            messageId: "msg-1" as never,
            text: "Plan the weekend trip",
            attachments: [
              {
                id: "att-png" as never,
                type: "image",
                name: "map.png",
                mimeType: "image/png",
                sizeBytes: 12_345,
              },
              {
                id: "att-svg" as never,
                type: "image",
                name: "bad.svg",
                mimeType: "image/svg+xml",
                sizeBytes: 512,
              },
              {
                id: "att-huge" as never,
                type: "file",
                name: "huge.pdf",
                mimeType: "application/pdf",
                sizeBytes: 5 * 1024 * 1024,
              },
            ],
          } as never,
        },
        {
          position: 1,
          visibility: "local",
          sourceItemId: "item-2" as never,
          sourceThreadId: sideThreadId,
          item: {
            id: "item-2" as never,
            threadId: sideThreadId,
            type: "assistant_message",
            status: "running",
            messageId: "msg-2" as never,
            text: "Still streaming...",
            streaming: true,
          } as never,
        },
        {
          position: 2,
          visibility: "local",
          sourceItemId: "item-delegated" as never,
          sourceThreadId: otherThreadId,
          item: {
            id: "item-delegated" as never,
            threadId: otherThreadId,
            type: "assistant_message",
            status: "completed",
            messageId: "msg-delegated" as never,
            text: "Cross-thread private work output that must never leak",
            streaming: false,
            attachments: [
              {
                id: "att-cross-thread" as never,
                type: "image",
                name: "secret-work.png",
                mimeType: "image/png",
                sizeBytes: 1024,
              },
            ],
          } as never,
        },
      ],
      { sourceThreadId: sideThreadId, ownerLabel: "Owner", assistantLabel: "Pavra" },
    );
    expect(extracted.excerpts).toHaveLength(1);
    expect(extracted.excerpts[0]?.text).toBe("Plan the weekend trip");
    expect(extracted.files.map((file) => file.attachmentId)).toEqual(["att-png"]);
    expect(formatFamilyByteSize(512)).toBe("512 B");
    expect(formatFamilyByteSize(2048)).toBe("2.0 KB");
    expect(formatFamilyByteSize(2 * 1024 * 1024)).toBe("2.00 MB");
    expect(sanitizeFamilyDownloadFilename(".")).toBe("family-file");
    expect(sanitizeFamilyDownloadFilename("..")).toBe("family-file");
    expect(sanitizeFamilyDownloadFilename(" ... ")).toBe("family-file");
    expect(sanitizeFamilyDownloadFilename("")).toBe("family-file");
    expect(sanitizeFamilyDownloadFilename("../report:2026.pdf")).toBe(".._report_2026.pdf");
  });
});
