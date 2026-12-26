import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import type { ServerConfig } from "@t3tools/contracts/server";
import { createAdvertisedEndpoint } from "@t3tools/shared/advertisedEndpoint";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { parsePavraRelayUrl } from "@t3tools/shared/pavra/relay";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";

const PAVRA_RELAY_ENDPOINT_ID_PREFIX = "pavra-relay:";
export const PAVRA_RELAY_DEFAULT_PREFERENCE_KEY = "pavra-relay:https";

type PavraBoundServerConfig =
  | Pick<ServerConfig, "pavraHost" | "pavraNode" | "pavraMachine">
  | null
  | undefined;

/**
 * Upstream T3 Connect and hosted app prompts do not apply to a bound Pavra host or machine.
 * Unbound machines keep the original behavior unchanged.
 */
export function shouldHideUpstreamHostedGuidance(serverConfig: PavraBoundServerConfig): boolean {
  return (
    serverConfig?.pavraHost !== undefined ||
    serverConfig?.pavraNode !== undefined ||
    serverConfig?.pavraMachine !== undefined
  );
}

/**
 * Returns the bound host or machine's canonical synthetic `https://<encodedHost>.pavra.invalid` origin.
 * Rejects real relay/tunnel domains (such as cpolar), non-HTTPS URLs, and malformed origins.
 */
export function resolvePavraMachineRelayOrigin(
  serverConfig: PavraBoundServerConfig,
): string | null {
  const raw = (
    serverConfig?.pavraHost !== undefined
      ? serverConfig.pavraHost.relayOrigin
      : serverConfig?.pavraNode !== undefined
        ? serverConfig.pavraNode.relayOrigin
        : serverConfig?.pavraMachine?.relayOrigin
  )?.trim();
  if (!raw) return null;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }

  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    (url.pathname !== "" && url.pathname !== "/") ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return null;
  }

  try {
    const parsed = parsePavraRelayUrl(url);
    if (parsed === null || parsed.origin !== url.origin) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isPavraRelayEndpoint(
  endpoint: Pick<AdvertisedEndpoint, "id" | "provider">,
): boolean {
  return (
    endpoint.id.startsWith(PAVRA_RELAY_ENDPOINT_ID_PREFIX) || endpoint.provider.id === "pavra-relay"
  );
}

export function createPavraRelayAdvertisedEndpoint(
  serverConfig: PavraBoundServerConfig,
  resolve: MessageResolver = mSource,
): AdvertisedEndpoint | null {
  const relayOrigin = resolvePavraMachineRelayOrigin(serverConfig);
  if (relayOrigin === null) return null;

  return createAdvertisedEndpoint({
    id: `${PAVRA_RELAY_ENDPOINT_ID_PREFIX}${relayOrigin}`,
    label: resolve(msg("Pavra encrypted relay")),
    provider: {
      id: "pavra-relay",
      label: PAVRA.name,
      kind: "tunnel",
      isAddon: false,
    },
    httpBaseUrl: relayOrigin,
    reachability: "public",
    hostedHttpsCompatibility: "unknown",
    source: "server",
    status: "available",
    isDefault: true,
    description: resolve(msg("End-to-end encrypted address dedicated to this machine.")),
  });
}

function normalizedOrigin(httpBaseUrl: string): string | null {
  try {
    return new URL(httpBaseUrl).origin;
  } catch {
    return null;
  }
}

/**
 * Places the bound machine's Pavra encrypted relay first while keeping all other
 * endpoints selectable. Returns `desktopEndpoints` unchanged when unbound.
 */
export function composePairingAdvertisedEndpoints(input: {
  readonly pavraRelayEndpoint: AdvertisedEndpoint | null;
  readonly desktopEndpoints: ReadonlyArray<AdvertisedEndpoint>;
}): ReadonlyArray<AdvertisedEndpoint> {
  if (input.pavraRelayEndpoint === null) {
    return input.desktopEndpoints;
  }

  const pavraOrigin = normalizedOrigin(input.pavraRelayEndpoint.httpBaseUrl);
  const otherEndpoints = input.desktopEndpoints.filter((endpoint) => {
    if (isPavraRelayEndpoint(endpoint)) return false;
    return pavraOrigin === null || normalizedOrigin(endpoint.httpBaseUrl) !== pavraOrigin;
  });

  return [input.pavraRelayEndpoint, ...otherEndpoints];
}

export function resolvePairingDefaultEndpoint(input: {
  readonly pavraRelayEndpoint: AdvertisedEndpoint | null;
  readonly desktopNetworkEndpoints: ReadonlyArray<AdvertisedEndpoint>;
  readonly tailscaleHttpsEndpoint: AdvertisedEndpoint | null;
  readonly preferredEndpointKey: string | null;
  readonly selectEndpoint: (
    endpoints: ReadonlyArray<AdvertisedEndpoint>,
    defaultEndpointKey?: string | null,
  ) => AdvertisedEndpoint | null;
}): AdvertisedEndpoint | null {
  if (input.pavraRelayEndpoint === null) {
    return (
      input.selectEndpoint(input.desktopNetworkEndpoints, input.preferredEndpointKey) ??
      input.selectEndpoint(
        input.tailscaleHttpsEndpoint ? [input.tailscaleHttpsEndpoint] : [],
        input.preferredEndpointKey,
      )
    );
  }

  const desktopEndpoints = input.tailscaleHttpsEndpoint
    ? [...input.desktopNetworkEndpoints, input.tailscaleHttpsEndpoint]
    : input.desktopNetworkEndpoints;
  const pairingEndpoints = composePairingAdvertisedEndpoints({
    pavraRelayEndpoint: input.pavraRelayEndpoint,
    desktopEndpoints,
  });
  return input.selectEndpoint(pairingEndpoints, input.preferredEndpointKey);
}
