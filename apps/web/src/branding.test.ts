import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { describe, expect, it } from "vite-plus/test";

import indexHtml from "../index.html?raw";
import { APP_BASE_NAME } from "./branding";
import { clientPresentationMetadata } from "./connection/clientMetadata";

describe("Pavra web branding", () => {
  it("uses Pavra as the default app base name and client metadata labels", () => {
    expect(APP_BASE_NAME).toBe(PAVRA.name);
    const identity = {
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/135.0",
      platform: "MacIntel",
      maxTouchPoints: 0,
    };
    expect(
      clientPresentationMetadata({
        appVersion: "0.1.0",
        hosted: false,
        identity,
        desktopBridge: undefined,
      }).label,
    ).toBe(`${PAVRA.name} Web`);
    expect(
      clientPresentationMetadata({
        appVersion: "0.1.0",
        hosted: false,
        identity,
        desktopBridge: { getClientPlatform: () => "darwin" },
      }).label,
    ).toBe(`${PAVRA.name} Desktop`);
  });

  it("brands index.html title, splash screen, and icons as Pavra", () => {
    expect(indexHtml).toContain(`<title>${PAVRA.name}</title>`);
    expect(indexHtml).toContain(`aria-label="${PAVRA.name} splash screen"`);
    expect(indexHtml).toContain(`src="/pavra-icon.png" alt="${PAVRA.name}"`);
    expect(indexHtml).toContain('href="/pavra-icon.png"');
    expect(indexHtml).not.toContain("<title>T3 Code</title>");
    expect(indexHtml).not.toContain("apple-touch-icon.png");
    expect(indexHtml).not.toContain("favicon.ico");
  });
});
