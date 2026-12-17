import * as Base64Url from "effect/encoding/Base64Url";
import { describe, expect, it } from "vite-plus/test";

import { pavraRelayOrigin } from "./pavra/relay.ts";
import {
  buildPairingAppLink,
  getPairingTokenFromUrl,
  readHostedPairingRequest,
  readPairingAppLink,
  RemoteBackendUrlInvalidError,
  RemotePairingUrlInvalidError,
  resolveRemotePairingTarget,
} from "./remote.ts";

const PAVRA_ORIGIN = pavraRelayOrigin("wss://relay.example.test", new Uint8Array(32).fill(9));
const FAMILY_KEY_BODY = Base64Url.encode(
  new TextEncoder().encode(
    JSON.stringify({
      origin: PAVRA_ORIGIN,
      key: "f".repeat(64),
      kind: "join",
      expiresAt: "2026-12-18T00:00:00Z",
    }),
  ),
);
const FAMILY_KEY = `PAVRA-FAMILY-1.${FAMILY_KEY_BODY}`;
const FAMILY_CONFIRM_CODE = "48291037";
const FAMILY_CONFIRM_QR = `PAVRA-FAMILY-CODE-1.${FAMILY_CONFIRM_CODE}`;

function expectRejectedWithoutEcho(
  input: Parameters<typeof resolveRemotePairingTarget>[0],
  expected: typeof RemotePairingUrlInvalidError | typeof RemoteBackendUrlInvalidError,
) {
  let error: unknown;
  try {
    resolveRemotePairingTarget(input);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(expected);
  expect(error).not.toHaveProperty("cause", expect.anything());
  expect(error).not.toHaveProperty("protocol", expect.anything());
  const serialized = String(error) + JSON.stringify(error);
  expect(serialized).not.toMatch(/pavra-family-/i);
  expect(serialized).not.toContain(FAMILY_KEY_BODY);
  expect(serialized).not.toContain(FAMILY_CONFIRM_CODE);
}

describe("remote", () => {
  it("derives backend urls and token from a pairing url", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("accepts pairing urls that still use a query token", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair?token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("derives backend urls from hosted app pairing links", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl:
          "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%3A44342%2F#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://desktop.tailnet.ts.net:44342/",
      wsBaseUrl: "wss://desktop.tailnet.ts.net:44342/",
    });
  });

  it("derives backend urls from a host and pairing code", () => {
    expect(
      resolveRemotePairingTarget({
        host: "https://remote.example.com",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("preserves host ports when normalizing a bare host input", () => {
    expect(
      resolveRemotePairingTarget({
        host: "myserver.com:3000",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://myserver.com:3000/",
      wsBaseUrl: "wss://myserver.com:3000/",
    });
  });

  it("round-trips pairing urls through app links on every channel scheme", () => {
    const pairingUrl = "https://vps.example.com/pair#token=ABC123";
    const appLink = buildPairingAppLink(pairingUrl);
    expect(appLink.startsWith("pavra-next://pair?")).toBe(true);
    expect(readPairingAppLink(appLink)).toBe(pairingUrl);
    expect(readPairingAppLink(appLink.replace("pavra-next:", "pavra-next-dev:"))).toBe(pairingUrl);
    expect(readPairingAppLink(appLink.replace("pavra-next:", "t3code:"))).toBeNull();
    expect(readPairingAppLink(appLink.replace("pavra-next:", "pavra:"))).toBeNull();
    expect(readPairingAppLink("pavra-next://pair")).toBeNull();
    expect(readPairingAppLink(appLink.replace("//pair?", "//pair/other?"))).toBeNull();
    expect(
      readPairingAppLink(`pavra-next://threads?pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
    expect(
      readPairingAppLink(`https://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
  });

  it("keeps valid Pavra relay pairing links and hosted labels working", () => {
    const pavraPairingUrl = `${PAVRA_ORIGIN}/pair#token=pairing-token`;
    expect(readPairingAppLink(buildPairingAppLink(pavraPairingUrl))).toBe(pavraPairingUrl);
    expect(resolveRemotePairingTarget({ pairingUrl: pavraPairingUrl })).toEqual({
      credential: "pairing-token",
      httpBaseUrl: `${PAVRA_ORIGIN}/`,
      wsBaseUrl: `${PAVRA_ORIGIN.replace("https://", "wss://")}/`,
    });
    expect(
      resolveRemotePairingTarget({
        pairingUrl:
          "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%3A44342%2F&label=Pavra-Family-Home#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://desktop.tailnet.ts.net:44342/",
      wsBaseUrl: "wss://desktop.tailnet.ts.net:44342/",
    });
  });

  it("rejects family keys in the address, code and nested pairing links before exchanging them", () => {
    const origin = "https://remote.example.com";
    for (const payload of [
      FAMILY_KEY,
      `  ${FAMILY_KEY}\n`,
      FAMILY_KEY.toLowerCase(),
      FAMILY_CONFIRM_QR,
      `PAVRA-FAMILY-CONFIRM:${FAMILY_CONFIRM_CODE}`,
      FAMILY_KEY.replace("PAVRA-", "%2550AVRA%252D"),
    ]) {
      const value = encodeURIComponent(payload);
      const tokenUrl = `${origin}/pair#token=${value}`;
      for (const host of [payload, `https://${payload}`, tokenUrl]) {
        expectRejectedWithoutEcho({ host }, RemoteBackendUrlInvalidError);
        expectRejectedWithoutEcho({ host, pairingCode: "token" }, RemoteBackendUrlInvalidError);
      }
      for (const host of [origin, PAVRA_ORIGIN]) {
        expectRejectedWithoutEcho({ host, pairingCode: payload }, RemotePairingUrlInvalidError);
      }
      for (const pairingUrl of [
        payload,
        `https://bad host/pair#token=${payload}`,
        `https://${payload}/pair`,
        `https://${payload}/pair#token=ordinary`,
        tokenUrl,
        `${origin}/pair?token=${value}`,
        `${origin}/pair?token=ordinary#token=${value}`,
        `${PAVRA_ORIGIN}/pair#token=${value}`,
        `https://app.t3.codes/pair?host=${encodeURIComponent(origin)}#token=${value}`,
        `https://app.t3.codes/pair?host=${value}#token=ordinary`,
      ]) {
        expectRejectedWithoutEcho({ pairingUrl }, RemotePairingUrlInvalidError);
        if (URL.canParse(pairingUrl)) {
          const url = new URL(pairingUrl);
          expect(getPairingTokenFromUrl(url)).toBeNull();
          expect(readHostedPairingRequest(url)).toBeNull();
        }
      }
      expect(readPairingAppLink(buildPairingAppLink(payload))).toBeNull();
      expect(readPairingAppLink(buildPairingAppLink(tokenUrl))).toBeNull();
    }
  });
});
