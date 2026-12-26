import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraFamilyAdminResult, PavraFamilyInvitation } from "@t3tools/contracts/pavraFamily";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import { describe, expect, it } from "vite-plus/test";

import {
  describeFamilyHostOrigin,
  extractFamilyOwnerRoster,
  INITIAL_FAMILY_COORDINATOR_SELECTION,
  reconcileFamilyCoordinatorSelection,
  resolveFamilyCoordinators,
  resolveFamilyCoordinatorSelection,
  selectFamilyCoordinator,
  type FamilyCoordinatorCandidate,
} from "./familyHosts.ts";

const KEY_A = new Uint8Array(32).fill(0x11);
const KEY_B = new Uint8Array(32).fill(0x22);
const ORIGIN_A = pavraRelayOrigin("wss://relay-a.example.test", KEY_A);
const HOST_ID_A = pavraHostId(KEY_A);
const HOST_ID_B = pavraHostId(KEY_B);
const FP_A = `${HOST_ID_A.slice(0, 8)}…${HOST_ID_A.slice(-8)}`;
const FP_B = `${HOST_ID_B.slice(0, 8)}…${HOST_ID_B.slice(-8)}`;

const ENV_A = EnvironmentId.make("env-spark-a");
const ENV_B = EnvironmentId.make("env-spark-b");
const ENV_C = EnvironmentId.make("env-spark-c");
const ENV_MEMBER = EnvironmentId.make("env-mac-member");
const ENV_STANDALONE = EnvironmentId.make("env-standalone");

function makeCoordinatorCandidate(
  overrides: Partial<FamilyCoordinatorCandidate> & {
    readonly environmentId: EnvironmentId;
    readonly hostName?: string;
    readonly hostId?: string;
    readonly relayOrigin?: string;
    readonly pavraFamily?: true;
    readonly pavraFamilyChat?: true;
    readonly pavraFamilyGateway?: true;
    readonly legacy?: boolean;
  },
): FamilyCoordinatorCandidate {
  const hostName = overrides.hostName ?? overrides.label ?? "Spark";
  const serverConfig =
    "serverConfig" in overrides
      ? (overrides.serverConfig ?? null)
      : overrides.legacy
        ? {
            pavraMachine: {
              role: "coordinator" as const,
              name: hostName,
              supervisorThreadId: ThreadId.make(`pavra-supervisor-${overrides.environmentId}`),
              ...(overrides.hostId ? { id: overrides.hostId } : {}),
              ...(overrides.relayOrigin ? { relayOrigin: overrides.relayOrigin } : {}),
            },
            ...(overrides.pavraFamily ? { pavraFamily: true as const } : {}),
            ...(overrides.pavraFamilyChat ? { pavraFamilyChat: true as const } : {}),
            ...(overrides.pavraFamilyGateway ? { pavraFamilyGateway: true as const } : {}),
          }
        : {
            pavraHost: {
              role: "coordinator" as const,
              id: overrides.hostId ?? HOST_ID_A,
              name: hostName,
              ...(overrides.relayOrigin ? { relayOrigin: overrides.relayOrigin } : {}),
            },
            ...(overrides.pavraFamily ? { pavraFamily: true as const } : {}),
            ...(overrides.pavraFamilyChat ? { pavraFamilyChat: true as const } : {}),
            ...(overrides.pavraFamilyGateway ? { pavraFamilyGateway: true as const } : {}),
          };

  return {
    environmentId: overrides.environmentId,
    label: overrides.label ?? hostName,
    connection: overrides.connection ?? { phase: "connected" },
    serverConfig,
    canAdmin: overrides.canAdmin ?? true,
    ...(overrides.enabled === undefined ? {} : { enabled: overrides.enabled }),
    ...(overrides.unsupportedReason === undefined
      ? {}
      : { unsupportedReason: overrides.unsupportedReason }),
  };
}

describe("describeFamilyHostOrigin", () => {
  it("formats canonical relay origins with unified lowercase first8…last8 host fingerprints", () => {
    const described = describeFamilyHostOrigin(ORIGIN_A);
    expect(described).toEqual({
      origin: ORIGIN_A,
      relayHost: "relay-a.example.test",
      hostId: HOST_ID_A,
      hostFingerprint: FP_A,
    });
    expect(described?.hostFingerprint).toMatch(/^[a-f0-9]{8}…[a-f0-9]{8}$/);
  });

  it("rejects non-canonical, tampered, or ordinary origins", () => {
    for (const bad of [
      "",
      "https://example.com",
      `${ORIGIN_A}/`,
      `${ORIGIN_A}/api/pavra/family/device`,
      `${ORIGIN_A}?foo=1`,
      `${ORIGIN_A}#hash`,
      ORIGIN_A.replace("https://", "wss://"),
      ORIGIN_A.toUpperCase(),
    ]) {
      expect(describeFamilyHostOrigin(bad)).toBeNull();
    }
  });
});

describe("resolveFamilyCoordinators", () => {
  it("classifies connection, role, legacy state, permission, and pavraFamily consistently", () => {
    const legacyUnsupported = EnvironmentId.make("env-legacy-unsupported");
    const legacyDenied = EnvironmentId.make("env-legacy-denied");
    const legacyOffline = EnvironmentId.make("env-legacy-offline");
    const legacyWithFlag = EnvironmentId.make("env-legacy-with-flag");
    const modernOld = EnvironmentId.make("env-modern-old");
    const modernDenied = EnvironmentId.make("env-modern-denied");
    const reconnecting = EnvironmentId.make("env-reconnecting");
    const awaitingApproval = EnvironmentId.make("env-awaiting-approval");
    const disabled = EnvironmentId.make("env-disabled");
    const protocolUnsupported = EnvironmentId.make("env-protocol-unsupported");

    const resolved = resolveFamilyCoordinators([
      // Non-coordinators must never appear in any bucket.
      {
        environmentId: ENV_MEMBER,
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
        environmentId: ENV_STANDALONE,
        label: "Local Dev",
        connection: { phase: "connected" },
        serverConfig: { pavraFamily: true },
        canAdmin: true,
      },
      makeCoordinatorCandidate({
        environmentId: ENV_A,
        hostName: "Spark Ready",
        hostId: HOST_ID_A,
        relayOrigin: ORIGIN_A,
        pavraFamily: true,
      }),
      // Legacy coordinators (pavraMachine.role === "coordinator", no pavraHost).
      makeCoordinatorCandidate({
        environmentId: legacyUnsupported,
        hostName: "Legacy Ready",
        legacy: true,
      }),
      makeCoordinatorCandidate({
        environmentId: legacyWithFlag,
        hostName: "Legacy Flagged",
        legacy: true,
        pavraFamily: true,
      }),
      makeCoordinatorCandidate({
        environmentId: legacyDenied,
        hostName: "Legacy Denied",
        legacy: true,
        canAdmin: false,
      }),
      makeCoordinatorCandidate({
        environmentId: legacyOffline,
        hostName: "Legacy Offline",
        legacy: true,
        connection: { phase: "offline" },
      }),
      // Modern coordinator without pavraFamily: authorized -> unsupported; unauthorized -> denied.
      makeCoordinatorCandidate({
        environmentId: modernOld,
        hostName: "Modern Old",
        hostId: HOST_ID_B,
      }),
      makeCoordinatorCandidate({
        environmentId: modernDenied,
        hostName: "Modern Denied",
        hostId: HOST_ID_B,
        canAdmin: false,
      }),
      // Disconnected / gated connection states.
      makeCoordinatorCandidate({
        environmentId: reconnecting,
        hostName: "Reconnecting",
        pavraFamily: true,
        connection: { phase: "reconnecting" },
      }),
      makeCoordinatorCandidate({
        environmentId: awaitingApproval,
        hostName: "Awaiting Approval",
        pavraFamily: true,
        connection: { phase: "connected", awaitingApproval: true },
      }),
      makeCoordinatorCandidate({
        environmentId: disabled,
        hostName: "Disabled",
        pavraFamily: true,
        enabled: false,
      }),
      makeCoordinatorCandidate({
        environmentId: protocolUnsupported,
        hostName: "Protocol Old",
        pavraFamily: true,
        connection: { phase: "unsupported" },
      }),
    ]);

    expect(resolved.hasAnyCoordinator).toBe(true);
    expect(resolved.eligible.map((host) => host.environmentId)).toEqual([ENV_A]);
    expect(resolved.eligible[0]).toMatchObject({
      environmentId: ENV_A,
      hostName: "Spark Ready",
      displayName: "Spark Ready",
      hostId: HOST_ID_A,
      hostFingerprint: FP_A,
      relayHost: "relay-a.example.test",
      legacy: false,
    });
    expect(resolved.denied.map((host) => host.environmentId)).toEqual([legacyDenied, modernDenied]);
    expect(resolved.unsupported.map((host) => host.environmentId)).toEqual([
      legacyUnsupported,
      legacyWithFlag,
      modernOld,
      protocolUnsupported,
    ]);
    expect(resolved.offline.map((host) => host.environmentId)).toEqual([
      legacyOffline,
      reconnecting,
      awaitingApproval,
      disabled,
    ]);
  });

  it("disambiguates same-name hosts by fingerprint across online and offline coordinators", () => {
    const resolved = resolveFamilyCoordinators([
      makeCoordinatorCandidate({
        environmentId: ENV_A,
        hostName: "Spark",
        hostId: HOST_ID_A,
        pavraFamily: true,
      }),
      makeCoordinatorCandidate({
        environmentId: ENV_B,
        hostName: "Spark",
        hostId: HOST_ID_B,
        pavraFamily: true,
        connection: { phase: "offline" },
      }),
      makeCoordinatorCandidate({
        environmentId: ENV_C,
        hostName: "Studio",
        hostId: HOST_ID_B,
        pavraFamily: true,
      }),
    ]);

    expect(resolved.all.map((host) => [host.environmentId, host.displayName])).toEqual([
      [ENV_A, `Spark (${FP_A})`],
      [ENV_B, `Spark (${FP_B})`],
      [ENV_C, "Studio"],
    ]);

    // Same physical host paired twice with different labels still gets unique labels.
    const samePhysical = resolveFamilyCoordinators([
      makeCoordinatorCandidate({
        environmentId: ENV_A,
        label: "Spark LAN",
        hostName: "Spark",
        hostId: HOST_ID_A,
        pavraFamily: true,
      }),
      makeCoordinatorCandidate({
        environmentId: ENV_B,
        label: "Spark Relay",
        hostName: "Spark",
        hostId: HOST_ID_A,
        pavraFamily: true,
      }),
    ]);
    expect(samePhysical.eligible.map((host) => host.displayName)).toEqual([
      `Spark (${FP_A} · Spark LAN)`,
      `Spark (${FP_A} · Spark Relay)`,
    ]);
  });

  it("surfaces chatSupported only when pavraFamilyChat pairs with pavraFamily, authorization, and consistent host identity", () => {
    const phase3Online = makeCoordinatorCandidate({
      environmentId: ENV_A,
      hostName: "Spark Phase 3",
      hostId: HOST_ID_A,
      relayOrigin: ORIGIN_A,
      pavraFamily: true,
      pavraFamilyChat: true,
    });
    const phase2Online = makeCoordinatorCandidate({
      environmentId: ENV_B,
      hostName: "Spark Phase 2",
      hostId: HOST_ID_B,
      pavraFamily: true,
    });
    const chatWithoutFamily = makeCoordinatorCandidate({
      environmentId: EnvironmentId.make("env-chat-only"),
      hostName: "Missing Phase 2 Flag",
      hostId: HOST_ID_B,
      pavraFamilyChat: true,
    });
    const legacyWithChat = makeCoordinatorCandidate({
      environmentId: EnvironmentId.make("env-legacy-chat"),
      hostName: "Legacy Chat",
      legacy: true,
      pavraFamily: true,
      pavraFamilyChat: true,
    });
    const contradictoryRelay = makeCoordinatorCandidate({
      environmentId: EnvironmentId.make("env-mismatch-chat"),
      hostName: "Mismatch Relay",
      hostId: HOST_ID_B,
      relayOrigin: ORIGIN_A,
      pavraFamily: true,
      pavraFamilyChat: true,
    });
    const unauthorizedWithChat = makeCoordinatorCandidate({
      environmentId: EnvironmentId.make("env-denied-chat"),
      hostName: "Denied Chat",
      hostId: HOST_ID_A,
      pavraFamily: true,
      pavraFamilyChat: true,
      canAdmin: false,
    });
    const offlineWithChat = makeCoordinatorCandidate({
      environmentId: ENV_C,
      hostName: "Offline Phase 3",
      hostId: HOST_ID_A,
      pavraFamily: true,
      pavraFamilyChat: true,
      connection: { phase: "offline" },
    });

    const resolved = resolveFamilyCoordinators([
      phase3Online,
      phase2Online,
      chatWithoutFamily,
      legacyWithChat,
      contradictoryRelay,
      unauthorizedWithChat,
      offlineWithChat,
    ]);

    expect(resolved.eligible.map((host) => [host.environmentId, host.chatSupported])).toEqual([
      [ENV_A, true],
      [ENV_B, false],
    ]);
    expect(resolved.chatEligible.map((host) => host.environmentId)).toEqual([ENV_A]);
    expect(resolved.hasAnyChatCoordinator).toBe(true);
    expect(resolved.offline.map((host) => [host.environmentId, host.chatSupported])).toEqual([
      [ENV_C, true],
    ]);
    expect(resolved.denied.every((host) => !host.chatSupported)).toBe(true);
    expect(resolved.unsupported.every((host) => !host.chatSupported)).toBe(true);

    // Pinning a Phase 2 coordinator preserves selection and reports chatSupported: false without jumping to Phase 3.
    const selectedPhase2 = selectFamilyCoordinator(resolved, ENV_B);
    const activePhase2 = resolveFamilyCoordinatorSelection(selectedPhase2, resolved);
    expect(activePhase2.kind).toBe("active");
    if (activePhase2.kind === "active") {
      expect(activePhase2.coordinator.environmentId).toBe(ENV_B);
      expect(activePhase2.chatSupported).toBe(false);
      expect(activePhase2.coordinator.chatSupported).toBe(false);
    }

    const selectedPhase3 = selectFamilyCoordinator(resolved, ENV_A);
    const activePhase3 = resolveFamilyCoordinatorSelection(selectedPhase3, resolved);
    expect(activePhase3.kind).toBe("active");
    if (activePhase3.kind === "active") {
      expect(activePhase3.coordinator.environmentId).toBe(ENV_A);
      expect(activePhase3.chatSupported).toBe(true);
    }
  });

  it("surfaces gatewaySupported only when pavraFamilyGateway pairs with pavraFamily and authorization", () => {
    const resolved = resolveFamilyCoordinators([
      makeCoordinatorCandidate({
        environmentId: ENV_A,
        hostName: "Spark Gateway",
        hostId: HOST_ID_A,
        pavraFamily: true,
        pavraFamilyGateway: true,
      }),
      makeCoordinatorCandidate({
        environmentId: ENV_B,
        hostName: "Spark No Gateway",
        hostId: HOST_ID_B,
        pavraFamily: true,
      }),
      makeCoordinatorCandidate({
        environmentId: ENV_C,
        hostName: "Denied Gateway",
        hostId: HOST_ID_A,
        pavraFamily: true,
        pavraFamilyGateway: true,
        canAdmin: false,
      }),
    ]);

    expect(resolved.eligible.map((host) => [host.environmentId, host.gatewaySupported])).toEqual([
      [ENV_A, true],
      [ENV_B, false],
    ]);
    expect(resolved.denied.every((host) => !host.gatewaySupported)).toBe(true);
  });
});

describe("coordinator selection state machine", () => {
  it("defaults only when a single host is eligible initially, and never silently switches B to A", () => {
    const hostA = makeCoordinatorCandidate({
      environmentId: ENV_A,
      hostName: "Spark",
      hostId: HOST_ID_A,
      pavraFamily: true,
    });
    const hostB = makeCoordinatorCandidate({
      environmentId: ENV_B,
      hostName: "Spark",
      hostId: HOST_ID_B,
      pavraFamily: true,
    });

    // Multi-host initial load requires explicit choice instead of guessing A.
    const bothOnline = resolveFamilyCoordinators([hostA, hostB]);
    const initialMultiState = reconcileFamilyCoordinatorSelection(
      INITIAL_FAMILY_COORDINATOR_SELECTION,
      bothOnline,
    );
    expect(initialMultiState).toEqual({ selected: null, initialized: true });
    expect(resolveFamilyCoordinatorSelection(initialMultiState, bothOnline)).toEqual({
      kind: "choose",
      eligible: bothOnline.eligible,
    });
    // Re-reconciling unchanged state preserves object identity for render stability.
    expect(reconcileFamilyCoordinatorSelection(initialMultiState, bothOnline)).toBe(
      initialMultiState,
    );

    // Explicit selection of B activates B.
    const selectedB = selectFamilyCoordinator(bothOnline, ENV_B);
    const activeB = resolveFamilyCoordinatorSelection(selectedB, bothOnline);
    expect(activeB.kind).toBe("active");
    if (activeB.kind === "active") {
      expect(activeB.coordinator.environmentId).toBe(ENV_B);
      expect(activeB.coordinator.displayName).toBe(`Spark (${FP_B})`);
    }

    // B disconnects while A stays online -> MUST NOT silently switch to A; keeps A as explicit alternative.
    const bOffline = resolveFamilyCoordinators([
      hostA,
      { ...hostB, connection: { phase: "offline" } },
    ]);
    const stateAfterOffline = reconcileFamilyCoordinatorSelection(selectedB, bOffline);
    const viewAfterOffline = resolveFamilyCoordinatorSelection(stateAfterOffline, bOffline);
    expect(viewAfterOffline).toEqual({
      kind: "unavailable",
      reason: "offline",
      selected: {
        hostId: HOST_ID_B,
        environmentId: ENV_B,
        hostName: "Spark",
        displayName: `Spark (${FP_B})`,
        hostFingerprint: FP_B,
      },
      alternatives: bOffline.eligible,
    });

    // Even if B's serverConfig clears while reconnecting, keep B pinned and disambiguate same-name alternative A.
    const bReconnectingNoConfig = resolveFamilyCoordinators([
      hostA,
      { ...hostB, connection: { phase: "reconnecting" }, serverConfig: null },
    ]);
    const viewNoConfig = resolveFamilyCoordinatorSelection(
      stateAfterOffline,
      bReconnectingNoConfig,
    );
    expect(viewNoConfig.kind).toBe("unavailable");
    if (viewNoConfig.kind === "unavailable") {
      expect(viewNoConfig.reason).toBe("offline");
      expect(viewNoConfig.selected.environmentId).toBe(ENV_B);
      expect(viewNoConfig.alternatives.map((host) => host.displayName)).toEqual([
        `Spark (${FP_A})`,
      ]);
    }

    // B reconnects -> recovers automatically to B without requiring re-selection.
    const recoveredB = resolveFamilyCoordinatorSelection(stateAfterOffline, bothOnline);
    expect(recoveredB.kind).toBe("active");
    if (recoveredB.kind === "active") {
      expect(recoveredB.coordinator.environmentId).toBe(ENV_B);
    }

    // Mid-session permission loss on B -> unavailable("denied") with explicit A option, then recovers when re-granted.
    const bDenied = resolveFamilyCoordinators([
      hostA,
      makeCoordinatorCandidate({
        environmentId: ENV_B,
        hostName: "Spark",
        hostId: HOST_ID_B,
        canAdmin: false,
      }),
    ]);
    const viewDenied = resolveFamilyCoordinatorSelection(selectedB, bDenied);
    expect(viewDenied.kind).toBe("unavailable");
    if (viewDenied.kind === "unavailable") {
      expect(viewDenied.reason).toBe("denied");
      expect(viewDenied.selected.environmentId).toBe(ENV_B);
      expect(viewDenied.alternatives.map((host) => host.environmentId)).toEqual([ENV_A]);
    }
    expect(resolveFamilyCoordinatorSelection(selectedB, bothOnline).kind).toBe("active");

    // Mid-session downgrade (pavraFamily omitted) on B -> unavailable("unsupported"), no switch to A.
    const bUnsupported = resolveFamilyCoordinators([
      hostA,
      makeCoordinatorCandidate({
        environmentId: ENV_B,
        hostName: "Spark",
        hostId: HOST_ID_B,
      }),
    ]);
    const viewUnsupported = resolveFamilyCoordinatorSelection(selectedB, bUnsupported);
    expect(viewUnsupported.kind).toBe("unavailable");
    if (viewUnsupported.kind === "unavailable") {
      expect(viewUnsupported.reason).toBe("unsupported");
      expect(viewUnsupported.selected.environmentId).toBe(ENV_B);
    }

    // Removing B while A remains -> unavailable("removed"), explicit click switches cleanly to A.
    const bRemoved = resolveFamilyCoordinators([hostA]);
    const viewRemoved = resolveFamilyCoordinatorSelection(selectedB, bRemoved);
    expect(viewRemoved.kind).toBe("unavailable");
    if (viewRemoved.kind === "unavailable") {
      expect(viewRemoved.reason).toBe("removed");
      expect(viewRemoved.alternatives.map((host) => host.environmentId)).toEqual([ENV_A]);
    }
    const switchedToA = selectFamilyCoordinator(bRemoved, ENV_A);
    const activeA = resolveFamilyCoordinatorSelection(switchedToA, bRemoved);
    expect(activeA.kind).toBe("active");
    if (activeA.kind === "active") {
      expect(activeA.coordinator.environmentId).toBe(ENV_A);
    }
  });

  it("does not reuse an owner selection when a paired environment changes its pinned host", () => {
    const before = resolveFamilyCoordinators([
      makeCoordinatorCandidate({ environmentId: ENV_A, hostId: HOST_ID_A, pavraFamily: true }),
    ]);
    const selection = selectFamilyCoordinator(before, ENV_A);
    const replacement = resolveFamilyCoordinators([
      makeCoordinatorCandidate({ environmentId: ENV_A, hostId: HOST_ID_B, pavraFamily: true }),
    ]);
    const next = reconcileFamilyCoordinatorSelection(selection, replacement);
    expect(resolveFamilyCoordinatorSelection(next, replacement)).toMatchObject({
      kind: "unavailable",
      reason: "removed",
      selected: { hostFingerprint: FP_A, displayName: `Spark (${FP_A})` },
      alternatives: [{ displayName: `Spark (${FP_B})` }],
    });
    const selected = selectFamilyCoordinator(replacement, ENV_A);
    expect(resolveFamilyCoordinatorSelection(selected, replacement)).toMatchObject({
      kind: "active",
      coordinator: { hostId: HOST_ID_B },
    });
  });

  it("rejects a coordinator whose published relay address contradicts its identity", () => {
    for (const relayOrigin of [ORIGIN_A, "https://invalid.example"]) {
      const resolved = resolveFamilyCoordinators([
        makeCoordinatorCandidate({
          environmentId: ENV_B,
          hostId: HOST_ID_B,
          relayOrigin,
          pavraFamily: true,
        }),
      ]);
      expect(resolved.eligible).toEqual([]);
    }
  });

  it("pins an initially lone eligible host once it connects so later swaps never jump to another host", () => {
    const hostAOffline = makeCoordinatorCandidate({
      environmentId: ENV_A,
      hostName: "Spark A",
      hostId: HOST_ID_A,
      pavraFamily: true,
      connection: { phase: "offline" },
    });
    const hostBOnline = makeCoordinatorCandidate({
      environmentId: ENV_B,
      hostName: "Spark B",
      hostId: HOST_ID_B,
      pavraFamily: true,
    });

    // Starts while everything is still offline -> stays uninitialized.
    const allOffline = resolveFamilyCoordinators([
      hostAOffline,
      { ...hostBOnline, connection: { phase: "connecting" } },
    ]);
    const waitingState = reconcileFamilyCoordinatorSelection(
      INITIAL_FAMILY_COORDINATOR_SELECTION,
      allOffline,
    );
    expect(waitingState).toBe(INITIAL_FAMILY_COORDINATOR_SELECTION);

    // B connects first as the lone eligible host -> auto-selected and pinned to B.
    const onlyBOnline = resolveFamilyCoordinators([hostAOffline, hostBOnline]);
    const pinnedB = reconcileFamilyCoordinatorSelection(waitingState, onlyBOnline);
    expect(pinnedB.selected?.environmentId).toBe(ENV_B);
    expect(resolveFamilyCoordinatorSelection(pinnedB, onlyBOnline).kind).toBe("active");

    // B disconnects and A comes online -> stays pinned to B, never silently switches to A.
    const swapped = resolveFamilyCoordinators([
      { ...hostAOffline, connection: { phase: "connected" } },
      { ...hostBOnline, connection: { phase: "offline" } },
    ]);
    const viewSwapped = resolveFamilyCoordinatorSelection(pinnedB, swapped);
    expect(viewSwapped.kind).toBe("unavailable");
    if (viewSwapped.kind === "unavailable") {
      expect(viewSwapped.reason).toBe("offline");
      expect(viewSwapped.selected.environmentId).toBe(ENV_B);
      expect(viewSwapped.alternatives.map((host) => host.environmentId)).toEqual([ENV_A]);
    }

    // Removing the only remaining coordinator resets selection cleanly.
    const unpaired = resolveFamilyCoordinators([]);
    const resetState = reconcileFamilyCoordinatorSelection(pinnedB, unpaired);
    expect(resetState).toBe(INITIAL_FAMILY_COORDINATOR_SELECTION);
    expect(resolveFamilyCoordinatorSelection(resetState, unpaired).kind).toBe("none-eligible");
  });
});

describe("extractFamilyOwnerRoster", () => {
  it("strips raw one-time invitation payload from roster state", () => {
    const invitation: PavraFamilyInvitation = {
      origin: ORIGIN_A,
      key: "a".repeat(64),
      kind: "join",
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
    const result: PavraFamilyAdminResult = {
      members: [],
      invites: [
        {
          id: "33333333-3333-4333-8333-333333333333",
          kind: "join",
          memberId: null,
          expiresAt: invitation.expiresAt,
        },
      ],
      invitation,
    };

    const roster = extractFamilyOwnerRoster(result);
    expect(roster).toEqual({ members: result.members, invites: result.invites });
    expect("invitation" in roster).toBe(false);
    expect(JSON.stringify(roster)).not.toContain(invitation.key);
  });
});
