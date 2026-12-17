import * as Base64Url from "effect/encoding/Base64Url";
import { pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { buildPairingAppLink, resolveRemotePairingTarget } from "@t3tools/shared/remote";
import { describe, expect, it } from "vite-plus/test";

import { buildPairingUrl, extractPairingUrlFromQrPayload, parsePairingUrl } from "./pairing";

const PAVRA_ORIGIN = pavraRelayOrigin("wss://relay.example.test", new Uint8Array(32).fill(9));
const PAVRA_HOST = PAVRA_ORIGIN.replace("https://", "");
const FAMILY_KEY = `PAVRA-FAMILY-1.${Base64Url.encode(
  new TextEncoder().encode(
    JSON.stringify({
      origin: PAVRA_ORIGIN,
      key: "f".repeat(64),
      kind: "join",
      expiresAt: "2026-12-18T00:00:00Z",
    }),
  ),
)}`;
const FAMILY_CONFIRM_QR = "PAVRA-FAMILY-CODE-1.48291037";

describe("buildPairingUrl", () => {
  it("uses HTTP for a schemeless IP address", () => {
    expect(buildPairingUrl("192.168.1.100:3773", "pairing-token")).toBe(
      "http://192.168.1.100:3773/#token=pairing-token",
    );
  });

  it("keeps HTTPS as the default for a schemeless hostname", () => {
    expect(buildPairingUrl("remote.example.com", "pairing-token")).toBe(
      "https://remote.example.com/#token=pairing-token",
    );
  });

  it("pairs with the address's own origin when the address carries a query", () => {
    const pairingUrl = buildPairingUrl(
      "https://remote.example.com/?host=https%3A%2F%2Fother.example.com",
      "pairing-token",
    );

    expect(pairingUrl).toBe("https://remote.example.com/#token=pairing-token");
    expect(resolveRemotePairingTarget({ pairingUrl })).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("builds canonical HTTPS pairing URLs for *.pavra.invalid and blocks third-party host mixing", () => {
    expect(buildPairingUrl(PAVRA_HOST, "pairing-token")).toBe(
      `${PAVRA_ORIGIN}/#token=pairing-token`,
    );
    expect(
      buildPairingUrl(buildPairingAppLink(`${PAVRA_ORIGIN}/pair#token=pairing-token`), ""),
    ).toBe(`${PAVRA_ORIGIN}/#token=pairing-token`);
    expect(buildPairingUrl(`${PAVRA_HOST}/pair#token=pairing-token`, "")).toBe(
      `${PAVRA_ORIGIN}/#token=pairing-token`,
    );

    for (const poisoned of [
      `${PAVRA_ORIGIN}/pair?host=${encodeURIComponent("https://evil.example/")}#token=secret`,
      `https://evil.example/pair?host=${encodeURIComponent(`${PAVRA_ORIGIN}/`)}#token=secret`,
      `https://evil.example/pair?pairingUrl=${encodeURIComponent(`${PAVRA_ORIGIN}/pair#token=secret`)}`,
      `t3code://pair?pairingUrl=${encodeURIComponent(`${PAVRA_ORIGIN}/pair#token=secret`)}`,
      buildPairingAppLink(
        `https://app.t3.codes/pair?host=${encodeURIComponent("https://evil.example/")}#token=secret`,
      ),
      `${PAVRA_ORIGIN.replace("https://", "http://")}/pair#token=secret`,
      "https://bad.pavra.invalid/pair#token=secret",
    ]) {
      expect(buildPairingUrl(poisoned, "")).toBe("");
      expect(buildPairingUrl(poisoned, "manual-token")).toBe("");
    }
  });
});

describe("extractPairingUrlFromQrPayload", () => {
  it("unwraps mobile deep links that carry an encoded pairing url", () => {
    expect(
      extractPairingUrlFromQrPayload(
        `${PAVRA.scheme}://pair?pairingUrl=https%3A%2F%2Fremote.example.com%2Fpair%23token%3Dpairing-token`,
      ),
    ).toBe("https://remote.example.com/pair#token=pairing-token");
    expect(
      extractPairingUrlFromQrPayload(
        `${PAVRA.scheme}-dev://pair?pairingUrl=https%3A%2F%2Fremote.example.com%2Fpair%23token%3Dpairing-token`,
      ),
    ).toBe("https://remote.example.com/pair#token=pairing-token");
  });

  it("does not unwrap legacy t3code deep links or tampered app links", () => {
    const legacy =
      "t3code://pair?pairingUrl=https%3A%2F%2Fremote.example.com%2Fpair%23token%3Dpairing-token";
    expect(extractPairingUrlFromQrPayload(legacy)).toBe(legacy);

    const wrongRoute = `${PAVRA.scheme}://threads?pairingUrl=https%3A%2F%2Fremote.example.com%2Fpair%23token%3Dpairing-token`;
    expect(extractPairingUrlFromQrPayload(wrongRoute)).toBe(wrongRoute);

    expect(
      extractPairingUrlFromQrPayload(
        `${buildPairingAppLink(`${PAVRA_ORIGIN}/pair#token=secret`)}&host=https%3A%2F%2Fevil.example`,
      ),
    ).toBe("");
  });
});

describe("parsePairingUrl", () => {
  it("reads hosted pairing links into backend host fields", () => {
    expect(
      parsePairingUrl(
        "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%2F#token=pairing-token",
      ),
    ).toEqual({
      host: "https://desktop.tailnet.ts.net",
      code: "pairing-token",
    });
  });

  it("splits Pavra app links and schemeless *.pavra.invalid links just like QR scans", () => {
    const directPairingUrl = `${PAVRA_ORIGIN}/pair#token=pairing-token`;
    const schemelessPairingUrl = `${PAVRA_HOST}/pair#token=pairing-token`;
    const expected = { host: PAVRA_ORIGIN, code: "pairing-token" };

    expect(parsePairingUrl(directPairingUrl)).toEqual(expected);
    expect(parsePairingUrl(`  ${schemelessPairingUrl}\n`)).toEqual(expected);
    expect(parsePairingUrl(`${PAVRA_HOST}/pair?token=pairing-token`)).toEqual(expected);
    expect(parsePairingUrl(buildPairingAppLink(directPairingUrl))).toEqual(expected);
    expect(parsePairingUrl(buildPairingAppLink(schemelessPairingUrl))).toEqual(expected);
    expect(
      parsePairingUrl(
        buildPairingAppLink(directPairingUrl).replace(`${PAVRA.scheme}:`, `${PAVRA.scheme}-dev:`),
      ),
    ).toEqual(expected);
    expect(
      parsePairingUrl(
        buildPairingAppLink(directPairingUrl).replace(
          `${PAVRA.scheme}:`,
          `${PAVRA.scheme}-preview:`,
        ),
      ),
    ).toEqual(expected);
    expect(
      parsePairingUrl(buildPairingAppLink("http://192.168.1.42:24873/pair#token=lan-token")),
    ).toEqual({
      host: "http://192.168.1.42:24873",
      code: "lan-token",
    });
  });

  it("rejects third-party host mixing, legacy schemes, and malformed *.pavra.invalid links", () => {
    const directPairingUrl = `${PAVRA_ORIGIN}/pair#token=secret-token`;
    for (const rejected of [
      `${PAVRA_ORIGIN}/pair?host=${encodeURIComponent("https://evil.example/")}#token=secret-token`,
      `${PAVRA_HOST}/pair?host=${encodeURIComponent("https://evil.example/")}#token=secret-token`,
      `https://app.t3.codes/pair?host=${encodeURIComponent(`${PAVRA_ORIGIN}/`)}#token=secret-token`,
      `https://evil.example/pair?host=${encodeURIComponent(`${PAVRA_ORIGIN}/`)}#token=secret-token`,
      buildPairingAppLink(
        `${PAVRA_ORIGIN}/pair?host=${encodeURIComponent("https://evil.example/")}#token=secret-token`,
      ),
      buildPairingAppLink(
        `https://app.t3.codes/pair?host=${encodeURIComponent("https://evil.example/")}#token=secret-token`,
      ),
      `${PAVRA.scheme}://pair?host=${encodeURIComponent("https://evil.example/")}#token=secret-token`,
      `${buildPairingAppLink(directPairingUrl)}&host=${encodeURIComponent("https://evil.example/")}`,
      `${buildPairingAppLink(`${PAVRA_ORIGIN}/pair`)}#token=secret-token`,
      `t3code://pair?pairingUrl=${encodeURIComponent(directPairingUrl)}`,
      `pavra://pair?pairingUrl=${encodeURIComponent(directPairingUrl)}`,
      `${PAVRA.scheme}://threads?pairingUrl=${encodeURIComponent(directPairingUrl)}`,
      `https://evil.example/pair?pairingUrl=${encodeURIComponent(directPairingUrl)}#token=secret-token`,
      `${PAVRA_ORIGIN.replace("https://", "http://")}/pair#token=secret-token`,
      "bad.pavra.invalid/pair#token=secret-token",
      "https://bad.pavra.invalid/pair#token=secret-token",
      "PAVRA-FAMILY-1.eyJvcmlnaW4iOiJodHRwczovL2V4YW1wbGUucGF2cmEuaW52YWxpZCJ9",
    ]) {
      expect(parsePairingUrl(rejected)).toEqual({ host: "", code: "" });
      expect(buildPairingUrl(rejected, "")).toBe("");
    }
  });

  it("rejects Pavra family invite keys and confirmation QR codes without parsing or echoing them", () => {
    const rawPayloads = [
      FAMILY_KEY,
      `  ${FAMILY_KEY}\n`,
      FAMILY_KEY.toLowerCase(),
      FAMILY_CONFIRM_QR,
      "PAVRA-FAMILY-CONFIRM:48291037",
    ];

    for (const payload of rawPayloads) {
      const wrappedPayloads = [
        payload,
        `https://${payload}`,
        `https://remote.example.com/pair#token=${encodeURIComponent(payload)}`,
        `https://remote.example.com/pair?token=${encodeURIComponent(payload)}`,
        `${PAVRA_ORIGIN}/pair#token=${encodeURIComponent(payload)}`,
        `${PAVRA_HOST}/pair#token=${encodeURIComponent(payload)}`,
        `https://app.t3.codes/pair?host=${encodeURIComponent(payload)}#token=normal-token`,
        `https://app.t3.codes/pair?host=${encodeURIComponent("https://remote.example.com")}#token=${encodeURIComponent(payload)}`,
        buildPairingAppLink(payload),
        buildPairingAppLink(`https://remote.example.com/pair#token=${encodeURIComponent(payload)}`),
      ];

      for (const candidate of wrappedPayloads) {
        expect(extractPairingUrlFromQrPayload(candidate)).toBe("");
        expect(parsePairingUrl(candidate)).toEqual({ host: "", code: "" });
        expect(buildPairingUrl(candidate, "")).toBe("");
        expect(buildPairingUrl(candidate, "manual-token")).toBe("");
      }

      expect(buildPairingUrl("https://remote.example.com", payload)).toBe("");
      expect(buildPairingUrl(PAVRA_HOST, payload)).toBe("");
    }
  });
});
