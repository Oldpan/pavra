import { parsePavraRelayUrl } from "@t3tools/shared/pavra/relay";
import {
  getPairingTokenFromUrl,
  isPavraFamilyPairingPayload,
  readHostedPairingRequest,
  readPairingAppLink,
} from "@t3tools/shared/remote";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";

const MOBILE_PAIRING_URL_PARAM = "pairingUrl";
const HTTP_PROTOCOLS = new Set(["http:", "https:"]);
const SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//u;
const PAVRA_VIRTUAL_DOMAIN_PATTERN = /\.pavra\.invalid(?:$|[/:?#.\s])/i;

function isIpLiteral(host: string): boolean {
  try {
    const hostname = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, "");
    if (hostname.includes(":")) return true;

    const octets = hostname.split(".");
    return (
      octets.length === 4 &&
      octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
    );
  } catch {
    return false;
  }
}

function unwrapPavraPairingAppLink(value: string): {
  readonly candidate: string;
  readonly fromAppLink: boolean;
  readonly rejected: boolean;
} {
  const unwrapped = readPairingAppLink(value);
  if (unwrapped === null) {
    return { candidate: value, fromAppLink: false, rejected: false };
  }
  try {
    const outer = new URL(value);
    if (
      outer.searchParams.getAll(MOBILE_PAIRING_URL_PARAM).length !== 1 ||
      outer.searchParams.has("host") ||
      outer.searchParams.has("token") ||
      outer.hash.length > 0
    ) {
      return { candidate: "", fromAppLink: true, rejected: true };
    }
  } catch {
    return { candidate: "", fromAppLink: true, rejected: true };
  }
  return { candidate: unwrapped, fromAppLink: true, rejected: false };
}

function parseHttpPairingUrl(candidate: string): {
  readonly url: URL;
  readonly synthesizedScheme: boolean;
} | null {
  if (!candidate || candidate.startsWith("/")) return null;
  if (SCHEME_PREFIX.test(candidate)) {
    try {
      const url = new URL(candidate);
      if (!HTTP_PROTOCOLS.has(url.protocol) || url.username || url.password) {
        return null;
      }
      return { url, synthesizedScheme: false };
    } catch {
      return null;
    }
  }
  const authority = candidate.split(/[/?#]/, 1)[0] ?? "";
  if (!authority) return null;
  if (
    authority.includes(":") &&
    !/^\[[^\]]+\](?::\d+)?$/u.test(authority) &&
    !/^[^:]+:\d+$/u.test(authority)
  ) {
    return null;
  }
  const scheme = isIpLiteral(authority) ? "http" : "https";
  try {
    const url = new URL(`${scheme}://${candidate}`);
    if (!HTTP_PROTOCOLS.has(url.protocol) || url.username || url.password) {
      return null;
    }
    return { url, synthesizedScheme: true };
  } catch {
    return null;
  }
}

function targetsPavraVirtualHost(rawValue: string): boolean {
  if (PAVRA_VIRTUAL_DOMAIN_PATTERN.test(rawValue)) return true;
  const parsed = parseHttpPairingUrl(rawValue);
  if (parsed === null) return false;
  try {
    return parsePavraRelayUrl(parsed.url) !== null;
  } catch {
    return true;
  }
}

export class PairingQrPayloadEmptyError extends Schema.TaggedError<PairingQrPayloadEmptyError>()(
  "PairingQrPayloadEmptyError",
  {},
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Scanned QR code did not contain a pairing URL.")];
  }
}

export function buildPairingUrl(host: string, code: string): string {
  const h = host.trim();
  const c = code.trim();
  if (!h || isPavraFamilyPairingPayload(h) || isPavraFamilyPairingPayload(c)) {
    return "";
  }

  const unwrapped = unwrapPavraPairingAppLink(h);
  if (unwrapped.rejected) return "";
  if (!c) {
    const parsed = parsePairingUrl(h);
    if (parsed.host && parsed.code) {
      return buildPairingUrl(parsed.host, parsed.code);
    }
    const candidate = parseHttpPairingUrl(unwrapped.candidate);
    if (
      candidate === null ||
      candidate.url.searchParams.has("host") ||
      candidate.url.searchParams.has(MOBILE_PAIRING_URL_PARAM)
    ) {
      return "";
    }
    try {
      if (parsePavraRelayUrl(candidate.url) !== null && candidate.url.protocol !== "https:") {
        return "";
      }
    } catch {
      return "";
    }
    return unwrapped.fromAppLink ? candidate.url.origin : h;
  }

  const parsedHost = parseHttpPairingUrl(unwrapped.candidate);
  if (parsedHost === null) {
    return "";
  }
  const { url } = parsedHost;
  if (url.searchParams.has(MOBILE_PAIRING_URL_PARAM)) {
    return "";
  }
  const hostParam = url.searchParams.get("host")?.trim() ?? "";
  if (hostParam && (unwrapped.fromAppLink || targetsPavraVirtualHost(hostParam))) {
    return "";
  }
  try {
    const pavraRelay = parsePavraRelayUrl(url);
    if (pavraRelay !== null && (url.protocol !== "https:" || hostParam.length > 0)) {
      return "";
    }
  } catch {
    return "";
  }

  // The code goes to the address shown, so a query cannot name another destination.
  url.search = "";
  url.hash = new URLSearchParams([["token", c]]).toString();
  return url.toString();
}

export function parsePairingUrl(url: string): { host: string; code: string } {
  const trimmed = url.trim();
  if (!trimmed || isPavraFamilyPairingPayload(trimmed)) return { host: "", code: "" };

  const unwrapped = unwrapPavraPairingAppLink(trimmed);
  if (unwrapped.rejected) {
    return { host: "", code: "" };
  }

  const parsed = parseHttpPairingUrl(unwrapped.candidate);
  if (parsed === null) {
    return { host: "", code: "" };
  }
  const { url: candidateUrl, synthesizedScheme } = parsed;
  if (candidateUrl.searchParams.has(MOBILE_PAIRING_URL_PARAM)) {
    return { host: "", code: "" };
  }

  let pavraRelay: ReturnType<typeof parsePavraRelayUrl>;
  try {
    pavraRelay = parsePavraRelayUrl(candidateUrl);
  } catch {
    return { host: "", code: "" };
  }

  if (pavraRelay !== null) {
    // Synthetic *.pavra.invalid links are direct HTTPS relay targets and never redirect via ?host=.
    if (candidateUrl.protocol !== "https:" || candidateUrl.searchParams.has("host")) {
      return { host: "", code: "" };
    }
    return {
      host: pavraRelay.origin,
      code: getPairingTokenFromUrl(candidateUrl) ?? "",
    };
  }

  const hostedPairingRequest = readHostedPairingRequest(candidateUrl);
  if (hostedPairingRequest) {
    if (unwrapped.fromAppLink || targetsPavraVirtualHost(hostedPairingRequest.host)) {
      return { host: "", code: "" };
    }
    const hostedTarget = parseHttpPairingUrl(hostedPairingRequest.host);
    if (hostedTarget === null) {
      return { host: "", code: "" };
    }
    return {
      host: hostedTarget.url.origin,
      code: hostedPairingRequest.token,
    };
  }

  const code = getPairingTokenFromUrl(candidateUrl) ?? "";
  if (synthesizedScheme && !code && !unwrapped.fromAppLink) {
    return { host: trimmed, code: "" };
  }
  return { host: candidateUrl.origin, code };
}

export function extractPairingUrlFromQrPayload(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed) {
    throw new PairingQrPayloadEmptyError({});
  }
  if (isPavraFamilyPairingPayload(trimmed)) {
    return "";
  }

  const unwrapped = unwrapPavraPairingAppLink(trimmed);
  if (unwrapped.rejected || isPavraFamilyPairingPayload(unwrapped.candidate)) {
    return "";
  }

  return unwrapped.candidate;
}
