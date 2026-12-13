import { parsePavraRelayUrl } from "@t3tools/shared/pavra/relay";

const VIRTUAL_DOMAIN_PATTERN = /\.pavra\.invalid(?:$|[/:?#.\s])/i;

export interface ResolvedPavraRelayUrl {
  readonly origin: string;
  readonly relayUrl: string;
  readonly publicKey: Uint8Array;
  readonly connectUrl: string;
  readonly path: string;
  readonly url: string;
}

function parseCandidateUrl(input: string | URL): URL | null {
  if (input instanceof URL) return input;
  try {
    return new URL(input);
  } catch {
    const baseHref =
      typeof globalThis.location === "object" &&
      globalThis.location !== null &&
      typeof globalThis.location.href === "string"
        ? globalThis.location.href
        : undefined;
    if (baseHref !== undefined) {
      try {
        return new URL(input, baseHref);
      } catch {
        // Handled below so malformed virtual URLs never fall through to native networking.
      }
    }
    if (VIRTUAL_DOMAIN_PATTERN.test(input)) {
      throw new TypeError("Invalid Pavra relay address.");
    }
    return null;
  }
}

export function isPavraVirtualUrl(input: string | URL): boolean {
  try {
    const candidate = parseCandidateUrl(input);
    if (candidate === null) return false;
    return candidate.hostname.toLowerCase().replace(/\.+$/, "").endsWith(".pavra.invalid");
  } catch {
    return true;
  }
}

/**
 * Resolves a synthetic `*.pavra.invalid` URL. Returns `null` only for ordinary non-Pavra URLs;
 * any malformed or disallowed virtual URL throws so it can never reach the normal network.
 */
export function resolvePavraRelayUrl(
  input: string | URL,
  mode: "http" | "ws",
): ResolvedPavraRelayUrl | null {
  const candidate = parseCandidateUrl(input);
  if (candidate === null) return null;
  const parsed = parsePavraRelayUrl(candidate);
  if (parsed === null) return null;
  if (mode === "http" && candidate.protocol !== "https:") {
    throw new TypeError("Pavra HTTP requests require an https:// relay origin.");
  }
  if (mode === "ws" && candidate.protocol !== "wss:" && candidate.protocol !== "https:") {
    throw new TypeError("Pavra WebSocket requests require a wss:// relay origin.");
  }
  if (parsePavraRelayUrl(parsed.connectUrl) !== null) {
    throw new TypeError("Pavra relay connect URL must not target a virtual origin.");
  }
  const canonicalUrl =
    mode === "http"
      ? `${parsed.origin}${parsed.path}`
      : `wss://${candidate.hostname.toLowerCase()}${parsed.path}`;
  return {
    origin: parsed.origin,
    relayUrl: parsed.relayUrl,
    publicKey: parsed.publicKey,
    connectUrl: parsed.connectUrl,
    path: parsed.path,
    url: canonicalUrl,
  };
}
