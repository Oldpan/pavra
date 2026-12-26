import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import type { ServerConfig } from "@t3tools/contracts/server";
import { createAdvertisedEndpoint } from "@t3tools/shared/advertisedEndpoint";
import { pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import { describe, expect, it } from "vite-plus/test";

import {
  composePairingAdvertisedEndpoints,
  createPavraRelayAdvertisedEndpoint,
  isPavraRelayEndpoint,
  resolvePairingDefaultEndpoint,
  resolvePavraMachineRelayOrigin,
  shouldHideUpstreamHostedGuidance,
} from "./pairingRelay";

const HOST_ID = "a".repeat(64);
const MEMBER_ID = "b".repeat(64);
const SUPERVISOR_THREAD = ThreadId.make("pavra-supervisor-mac");

describe("pairingRelay", () => {
  const relayOrigin = pavraRelayOrigin("wss://relay.example.test", new Uint8Array(32).fill(9));
  const otherRelayOrigin = pavraRelayOrigin("wss://relay.example.test", new Uint8Array(32).fill(4));

  const newCoordinatorConfig = (
    relayOriginValue?: string,
  ): Pick<ServerConfig, "pavraHost" | "pavraMachine"> => ({
    pavraHost: {
      role: "coordinator",
      id: HOST_ID,
      name: "Spark",
      taskProgress: true,
      sideChatTasks: true,
      routines: true,
      deliveries: true,
      ...(relayOriginValue === undefined ? {} : { relayOrigin: relayOriginValue }),
    },
  });

  const legacyCoordinatorConfig = (
    relayOriginValue?: string,
  ): Pick<ServerConfig, "pavraHost" | "pavraMachine"> => ({
    pavraMachine: {
      role: "coordinator",
      name: "Spark Legacy",
      supervisorThreadId: ThreadId.make("pavra-supervisor-spark"),
      ...(relayOriginValue === undefined ? {} : { relayOrigin: relayOriginValue }),
    },
  });

  const memberConfig = (
    relayOriginValue?: string,
    includeNewFields = true,
  ): Pick<ServerConfig, "pavraHost" | "pavraMachine"> => ({
    pavraMachine: {
      role: "member",
      name: "Mac",
      supervisorThreadId: SUPERVISOR_THREAD,
      ...(includeNewFields ? { id: MEMBER_ID, directDeliveries: true as const } : {}),
      ...(relayOriginValue === undefined ? {} : { relayOrigin: relayOriginValue }),
    },
  });

  const lanEndpoint: AdvertisedEndpoint = createAdvertisedEndpoint({
    id: "desktop-lan:http://192.168.1.42:24873",
    label: "Local network",
    provider: { id: "desktop-core", label: "Desktop", kind: "core", isAddon: false },
    httpBaseUrl: "http://192.168.1.42:24873",
    reachability: "lan",
    source: "desktop-core",
    status: "available",
    isDefault: true,
  });

  it("recognizes bound hosts and members across new pavraHost and legacy pavraMachine configs", () => {
    expect(shouldHideUpstreamHostedGuidance(newCoordinatorConfig(relayOrigin))).toBe(true);
    expect(shouldHideUpstreamHostedGuidance(newCoordinatorConfig(undefined))).toBe(true);
    expect(shouldHideUpstreamHostedGuidance(legacyCoordinatorConfig(relayOrigin))).toBe(true);
    expect(shouldHideUpstreamHostedGuidance(memberConfig(relayOrigin, true))).toBe(true);
    expect(shouldHideUpstreamHostedGuidance(memberConfig(undefined, false))).toBe(true);

    expect(shouldHideUpstreamHostedGuidance({})).toBe(false);
    expect(shouldHideUpstreamHostedGuidance(null)).toBe(false);
    expect(shouldHideUpstreamHostedGuidance(undefined)).toBe(false);

    // 2-tier supervisor-less pavraNode member is recognized for bound guidance and relay origins.
    const nodeConfig = {
      pavraNode: {
        role: "member" as const,
        id: MEMBER_ID,
        name: "Mac",
        relayOrigin,
        directWorkers: true as const,
        machineNotes: true as const,
        directDeliveries: true as const,
      },
    };
    expect(shouldHideUpstreamHostedGuidance(nodeConfig)).toBe(true);
    expect(resolvePavraMachineRelayOrigin(nodeConfig)).toBe(relayOrigin);
  });

  it("resolves canonical *.pavra.invalid relay origins for pavraHost coordinators and rejects malformed URLs", () => {
    expect(resolvePavraMachineRelayOrigin(newCoordinatorConfig(relayOrigin))).toBe(relayOrigin);
    expect(resolvePavraMachineRelayOrigin(newCoordinatorConfig(`${relayOrigin}/`))).toBe(
      relayOrigin,
    );
    expect(resolvePavraMachineRelayOrigin(legacyCoordinatorConfig(relayOrigin))).toBe(relayOrigin);
    expect(resolvePavraMachineRelayOrigin(memberConfig(relayOrigin, true))).toBe(relayOrigin);
    expect(resolvePavraMachineRelayOrigin(memberConfig(relayOrigin, false))).toBe(relayOrigin);

    expect(resolvePavraMachineRelayOrigin(newCoordinatorConfig(undefined))).toBeNull();
    expect(
      resolvePavraMachineRelayOrigin(newCoordinatorConfig("https://tunnel.cpolar.example")),
    ).toBeNull();
    expect(
      resolvePavraMachineRelayOrigin(
        newCoordinatorConfig(relayOrigin.replace("https://", "http://")),
      ),
    ).toBeNull();
    expect(resolvePavraMachineRelayOrigin(newCoordinatorConfig(`${relayOrigin}/extra`))).toBeNull();
    expect(resolvePavraMachineRelayOrigin(newCoordinatorConfig(`${relayOrigin}:8443`))).toBeNull();
    expect(
      resolvePavraMachineRelayOrigin(newCoordinatorConfig("https://invalid.pavra.invalid")),
    ).toBeNull();

    // When pavraHost is present, never fall back to stray pavraMachine metadata.
    expect(
      resolvePavraMachineRelayOrigin({
        ...newCoordinatorConfig(undefined),
        ...memberConfig(otherRelayOrigin, true),
      }),
    ).toBeNull();
  });

  it("builds and prioritizes the Pavra encrypted relay endpoint for new coordinator hosts while leaving unbound hosts untouched", () => {
    const endpoint = createPavraRelayAdvertisedEndpoint(newCoordinatorConfig(relayOrigin));
    expect(endpoint).not.toBeNull();
    expect(new URL(endpoint!.httpBaseUrl).origin).toBe(relayOrigin);
    expect(isPavraRelayEndpoint(endpoint!)).toBe(true);

    const composed = composePairingAdvertisedEndpoints({
      pavraRelayEndpoint: endpoint,
      desktopEndpoints: [lanEndpoint],
    });
    expect(composed.map((entry) => new URL(entry.httpBaseUrl).origin)).toEqual([
      relayOrigin,
      new URL(lanEndpoint.httpBaseUrl).origin,
    ]);

    const resolvedDefault = resolvePairingDefaultEndpoint({
      pavraRelayEndpoint: endpoint,
      desktopNetworkEndpoints: [lanEndpoint],
      tailscaleHttpsEndpoint: null,
      preferredEndpointKey: null,
      selectEndpoint: (endpoints) => endpoints[0] ?? null,
    });
    expect(new URL(resolvedDefault!.httpBaseUrl).origin).toBe(relayOrigin);

    expect(createPavraRelayAdvertisedEndpoint({})).toBeNull();
    expect(
      composePairingAdvertisedEndpoints({
        pavraRelayEndpoint: null,
        desktopEndpoints: [lanEndpoint],
      }),
    ).toEqual([lanEndpoint]);
  });
});
