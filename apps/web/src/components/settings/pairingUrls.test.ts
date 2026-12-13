import { pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { resolveDesktopPairingUrl, resolveHostedPairingUrl } from "./pairingUrls";

describe("settings pairing URL helpers", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("uses direct backend pairing URLs for HTTP endpoints", () => {
    expect(resolveHostedPairingUrl("http://192.168.1.44:3773", "PAIRCODE")).toBeNull();
    expect(resolveDesktopPairingUrl("http://192.168.1.44:3773", "PAIRCODE")).toBe(
      "http://192.168.1.44:3773/pair#token=PAIRCODE",
    );
  });

  it("falls back to direct pairing URLs for HTTPS endpoints when no hosted app URL is configured", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "");

    expect(
      resolveHostedPairingUrl("https://host.tailnet.example.ts.net:3773", "PAIRCODE"),
    ).toBeNull();
  });

  it("uses hosted pairing URLs for HTTPS endpoints", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");

    expect(resolveHostedPairingUrl("https://host.tailnet.example.ts.net:3773", "PAIRCODE")).toBe(
      "https://preview.t3.codes/pair?host=https%3A%2F%2Fhost.tailnet.example.ts.net%3A3773#token=PAIRCODE",
    );
  });

  it("never wraps synthetic *.pavra.invalid origins in a hosted app pairing URL", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");
    const relayOrigin = pavraRelayOrigin("wss://relay.example.test", new Uint8Array(32).fill(7));

    expect(resolveHostedPairingUrl(relayOrigin, "PAIRCODE")).toBeNull();
    expect(resolveHostedPairingUrl("https://malformed.pavra.invalid", "PAIRCODE")).toBeNull();
    expect(resolveDesktopPairingUrl(relayOrigin, "PAIRCODE")).toBe(
      `${relayOrigin}/pair#token=PAIRCODE`,
    );
  });
});
