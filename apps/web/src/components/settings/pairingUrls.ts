import { isPavraVirtualUrl } from "@t3tools/client-runtime/pavra";
import { buildHostedPairingUrl } from "../../hostedPairing";
import { setPairingTokenOnUrl } from "@t3tools/shared/remote";

export function resolveDesktopPairingUrl(endpointUrl: string, credential: string): string {
  const url = new URL(endpointUrl);
  url.pathname = "/pair";
  return setPairingTokenOnUrl(url, credential).toString();
}

export function resolveHostedPairingUrl(endpointUrl: string, credential: string): string | null {
  if (!import.meta.env.VITE_HOSTED_APP_URL?.trim()) {
    return null;
  }

  // Synthetic *.pavra.invalid origins are private to Pavra clients and must never be handed to an external hosted app.
  if (isPavraVirtualUrl(endpointUrl)) {
    return null;
  }

  const url = new URL(endpointUrl);
  if (url.protocol !== "https:") {
    return null;
  }

  return buildHostedPairingUrl({
    host: endpointUrl,
    token: credential,
  });
}
