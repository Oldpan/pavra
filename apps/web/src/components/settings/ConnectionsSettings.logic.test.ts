import { selectPairingEndpoint } from "@t3tools/client-runtime/environment-access";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import type { ServerConfig } from "@t3tools/contracts/server";
import { createAdvertisedEndpoint } from "@t3tools/shared/advertisedEndpoint";
import { pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import { buildPairingAppLink } from "@t3tools/shared/remote";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  composePairingAdvertisedEndpoints,
  createPavraRelayAdvertisedEndpoint,
  PAVRA_RELAY_DEFAULT_PREFERENCE_KEY,
  resolvePairingDefaultEndpoint,
  resolvePavraMachineRelayOrigin,
  shouldHideUpstreamHostedGuidance,
} from "../../pavra/pairingRelay";
import {
  endpointDefaultPreferenceKey,
  endpointShareHint,
  isQrShareableEndpoint,
  isServerNetworkAccessible,
  parsePairingUrlFields,
  resolveAdvertisedEndpointPairingUrl,
  resolveLocalVersionStatusLabel,
  resolveSafeHostedPairingUrl,
} from "./ConnectionsSettings.logic";

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});

describe("Pavra encrypted relay pairing helpers", () => {
  const relayOrigin = pavraRelayOrigin("wss://relay.example.test", new Uint8Array(32).fill(9));
  const supervisorThreadId = ThreadId.make("pavra-supervisor-thread");
  const boundServerConfig = (relayOriginValue?: string): Pick<ServerConfig, "pavraMachine"> => ({
    pavraMachine: {
      role: "coordinator",
      name: "Work Mac",
      supervisorThreadId,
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

  const loopbackEndpoint: AdvertisedEndpoint = createAdvertisedEndpoint({
    id: "desktop-loopback:24873",
    label: "This machine",
    provider: { id: "desktop-core", label: "Desktop", kind: "core", isAddon: false },
    httpBaseUrl: "http://127.0.0.1:24873",
    reachability: "loopback",
    source: "desktop-core",
    status: "available",
  });

  const tailscaleHttpsEndpoint: AdvertisedEndpoint = createAdvertisedEndpoint({
    id: "tailscale-magicdns:https://work-mac.tailnet.ts.net",
    label: "Tailscale HTTPS",
    provider: { id: "tailscale", label: "Tailscale", kind: "private-network", isAddon: true },
    httpBaseUrl: "https://work-mac.tailnet.ts.net",
    reachability: "private-network",
    hostedHttpsCompatibility: "compatible",
    source: "desktop-addon",
    status: "available",
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("accepts only canonical synthetic *.pavra.invalid origins and rejects cpolar or malformed URLs", () => {
    expect(resolvePavraMachineRelayOrigin(boundServerConfig(relayOrigin))).toBe(relayOrigin);
    expect(resolvePavraMachineRelayOrigin(boundServerConfig(`${relayOrigin}/`))).toBe(relayOrigin);
    expect(resolvePavraMachineRelayOrigin(null)).toBeNull();
    expect(resolvePavraMachineRelayOrigin({})).toBeNull();
    expect(resolvePavraMachineRelayOrigin(boundServerConfig(undefined))).toBeNull();
    expect(
      resolvePavraMachineRelayOrigin(boundServerConfig("https://tunnel.cpolar.example")),
    ).toBeNull();
    expect(
      resolvePavraMachineRelayOrigin(boundServerConfig(relayOrigin.replace("https://", "http://"))),
    ).toBeNull();
    expect(resolvePavraMachineRelayOrigin(boundServerConfig(`${relayOrigin}/extra`))).toBeNull();
    expect(resolvePavraMachineRelayOrigin(boundServerConfig(`${relayOrigin}:8443`))).toBeNull();
    expect(
      resolvePavraMachineRelayOrigin(boundServerConfig("https://invalid.pavra.invalid")),
    ).toBeNull();
  });

  it("hides upstream hosted guidance only when the machine is bound", () => {
    expect(shouldHideUpstreamHostedGuidance(null)).toBe(false);
    expect(shouldHideUpstreamHostedGuidance({})).toBe(false);
    expect(shouldHideUpstreamHostedGuidance(boundServerConfig(relayOrigin))).toBe(true);
    expect(shouldHideUpstreamHostedGuidance(boundServerConfig(undefined))).toBe(true);
  });

  it("prioritizes the Pavra encrypted relay first while keeping other addresses selectable", () => {
    const pavraEndpoint = createPavraRelayAdvertisedEndpoint(boundServerConfig(relayOrigin));
    expect(pavraEndpoint).not.toBeNull();
    expect(pavraEndpoint!.compatibility.hostedHttpsApp).toBe("unknown");
    expect(isQrShareableEndpoint(pavraEndpoint!)).toBe(true);
    expect(endpointDefaultPreferenceKey(pavraEndpoint!)).toBe(PAVRA_RELAY_DEFAULT_PREFERENCE_KEY);

    const duplicateManual = createAdvertisedEndpoint({
      id: `manual:${relayOrigin}`,
      label: "Custom HTTPS",
      provider: { id: "desktop-manual", label: "Manual", kind: "manual", isAddon: false },
      httpBaseUrl: relayOrigin,
      reachability: "public",
      source: "user",
      status: "available",
    });

    const composed = composePairingAdvertisedEndpoints({
      pavraRelayEndpoint: pavraEndpoint,
      desktopEndpoints: [loopbackEndpoint, lanEndpoint, tailscaleHttpsEndpoint, duplicateManual],
    });
    expect(composed.map((endpoint) => endpoint.id)).toEqual([
      pavraEndpoint!.id,
      loopbackEndpoint.id,
      lanEndpoint.id,
      tailscaleHttpsEndpoint.id,
    ]);

    // Bound machine defaults to Pavra encrypted relay over LAN when no explicit override is saved.
    const defaultEndpoint = resolvePairingDefaultEndpoint({
      pavraRelayEndpoint: pavraEndpoint,
      desktopNetworkEndpoints: [loopbackEndpoint, lanEndpoint],
      tailscaleHttpsEndpoint,
      preferredEndpointKey: null,
      selectEndpoint: selectPairingEndpoint,
    });
    expect(defaultEndpoint?.id).toBe(pavraEndpoint!.id);

    // Explicit user preference for another available address still works.
    const lanPreferred = resolvePairingDefaultEndpoint({
      pavraRelayEndpoint: pavraEndpoint,
      desktopNetworkEndpoints: [loopbackEndpoint, lanEndpoint],
      tailscaleHttpsEndpoint,
      preferredEndpointKey: endpointDefaultPreferenceKey(lanEndpoint),
      selectEndpoint: selectPairingEndpoint,
    });
    expect(lanPreferred?.id).toBe(lanEndpoint.id);

    // Works even when desktop network access is local-only (no LAN/Tailscale endpoints).
    const localOnlyDefault = resolvePairingDefaultEndpoint({
      pavraRelayEndpoint: pavraEndpoint,
      desktopNetworkEndpoints: [],
      tailscaleHttpsEndpoint: null,
      preferredEndpointKey: endpointDefaultPreferenceKey(lanEndpoint),
      selectEndpoint: selectPairingEndpoint,
    });
    expect(localOnlyDefault?.id).toBe(pavraEndpoint!.id);
  });

  it("preserves unbound endpoint ordering and default selection", () => {
    const desktopEndpoints = [loopbackEndpoint, lanEndpoint, tailscaleHttpsEndpoint];
    expect(
      composePairingAdvertisedEndpoints({
        pavraRelayEndpoint: null,
        desktopEndpoints,
      }),
    ).toBe(desktopEndpoints);

    const unboundDefault = resolvePairingDefaultEndpoint({
      pavraRelayEndpoint: null,
      desktopNetworkEndpoints: [loopbackEndpoint, lanEndpoint],
      tailscaleHttpsEndpoint,
      preferredEndpointKey: null,
      selectEndpoint: selectPairingEndpoint,
    });
    expect(unboundDefault?.id).toBe(lanEndpoint.id);
  });

  it("produces direct pairing URLs without hosted app wrapping for Pavra relay and bound machines", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "");
    expect(
      resolveSafeHostedPairingUrl("https://host.tailnet.example.ts.net:3773", "PAIRCODE"),
    ).toBeNull();

    vi.stubEnv("VITE_HOSTED_APP_URL", "https://app.t3.codes");
    const pavraEndpoint = createPavraRelayAdvertisedEndpoint(boundServerConfig(relayOrigin))!;
    expect(resolveSafeHostedPairingUrl(relayOrigin, "PAIRCODE")).toBeNull();
    expect(resolveSafeHostedPairingUrl("https://malformed.pavra.invalid", "PAIRCODE")).toBeNull();

    const pavraUrl = resolveAdvertisedEndpointPairingUrl(pavraEndpoint, "PAIRCODE");
    expect(pavraUrl).toBe(`${relayOrigin}/pair#token=PAIRCODE`);
    expect(endpointShareHint(pavraEndpoint, pavraUrl)).toBe(
      "End-to-end encrypted for this machine",
    );

    // Bound machines suppress upstream hosted app wrapping on other HTTPS endpoints too.
    expect(
      resolveAdvertisedEndpointPairingUrl(tailscaleHttpsEndpoint, "PAIRCODE", {
        allowHostedAppUrl: false,
      }),
    ).toBe("https://work-mac.tailnet.ts.net/pair#token=PAIRCODE");

    // Unbound behavior still allows hosted app URLs when configured.
    expect(resolveAdvertisedEndpointPairingUrl(tailscaleHttpsEndpoint, "PAIRCODE")).toBe(
      "https://app.t3.codes/pair?host=https%3A%2F%2Fwork-mac.tailnet.ts.net%2F#token=PAIRCODE",
    );
  });

  it("parses direct, schemeless, and app-link *.pavra.invalid pairing URLs for desktop Add environment", () => {
    const pairingUrl = `${relayOrigin}/pair#token=PAIRCODE`;
    expect(parsePairingUrlFields(pairingUrl)).toEqual({
      host: relayOrigin,
      pairingCode: "PAIRCODE",
    });
    expect(parsePairingUrlFields(pairingUrl.replace("https://", ""))).toEqual({
      host: relayOrigin,
      pairingCode: "PAIRCODE",
    });
    expect(parsePairingUrlFields(buildPairingAppLink(pairingUrl))).toEqual({
      host: relayOrigin,
      pairingCode: "PAIRCODE",
    });
  });
});

describe("resolveLocalVersionStatusLabel", () => {
  const baseState: DesktopUpdateState = {
    enabled: true,
    channel: "latest",
    status: "up-to-date",
    currentVersion: "0.1.16",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: "2026-12-17T00:00:00.000Z",
    message: null,
    errorContext: null,
    canRetry: false,
    releaseNotes: [],
    omittedReleaseCount: 0,
  };

  it.each([
    { errorContext: "check", availableVersion: null, expected: "Could not check for updates" },
    { errorContext: "download", availableVersion: null, expected: "Update failed" },
    { errorContext: "download", availableVersion: "0.1.17", expected: "Update 0.1.17 available" },
  ] as const)("labels a failed $errorContext with $availableVersion", (row) => {
    expect(
      resolveLocalVersionStatusLabel({
        ...baseState,
        status: "error",
        errorContext: row.errorContext,
        availableVersion: row.availableVersion,
        canRetry: row.availableVersion !== null,
      }),
    ).toBe(row.expected);
  });
});
