import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { describe, expect, it } from "vite-plus/test";

import indexHtml from "../index.html?raw";
import { APP_BASE_NAME, APP_VERSION } from "./branding";
import {
  formatAppDisplayName,
  resolveServerBackedAppDisplayName,
  resolveWebAppStageLabel,
} from "./branding.logic";
import { clientPresentationMetadata } from "./connection/clientMetadata";

describe("Pavra web branding", () => {
  it("uses Pavra as the default app base name and client metadata labels", () => {
    expect(APP_BASE_NAME).toBe(PAVRA.name);
    expect(APP_VERSION).toBe(PAVRA.version);
    const identity = {
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/135.0",
      platform: "MacIntel",
      maxTouchPoints: 0,
    };
    expect(
      clientPresentationMetadata({
        appVersion: PAVRA.version,
        hosted: false,
        identity,
        desktopBridge: undefined,
      }).label,
    ).toBe(`${PAVRA.name} Web`);
    expect(
      clientPresentationMetadata({
        appVersion: PAVRA.version,
        hosted: false,
        identity,
        desktopBridge: { getClientPlatform: () => "darwin" },
      }).label,
    ).toBe(`${PAVRA.name} Desktop`);
  });

  it("resolves Latest/Dev/Nightly web stage labels and display names without Beta", () => {
    const prodStage = resolveWebAppStageLabel({ hostedAppChannel: null, development: false });
    const devStage = resolveWebAppStageLabel({ hostedAppChannel: null, development: true });
    const nightlyStage = resolveWebAppStageLabel({
      hostedAppChannel: "nightly",
      development: false,
    });

    expect(prodStage).toBe("Latest");
    expect(devStage).toBe("Dev");
    expect(nightlyStage).toBe("Nightly");
    expect(formatAppDisplayName({ baseName: PAVRA.name, stageLabel: prodStage })).toBe("Pavra");
    expect(formatAppDisplayName({ baseName: PAVRA.name, stageLabel: devStage })).toBe(
      "Pavra (Dev)",
    );
    expect(formatAppDisplayName({ baseName: PAVRA.name, stageLabel: nightlyStage })).toBe(
      "Pavra (Nightly)",
    );
    expect(
      resolveServerBackedAppDisplayName({
        baseName: PAVRA.name,
        fallbackDisplayName: PAVRA.name,
        fallbackStageLabel: prodStage,
        primaryServerVersion: PAVRA.version,
      }),
    ).toBe("Pavra");
    expect(
      resolveServerBackedAppDisplayName({
        baseName: PAVRA.name,
        fallbackDisplayName: PAVRA.name,
        fallbackStageLabel: prodStage,
        primaryServerVersion: `${PAVRA.version}-nightly.20270102.1`,
      }),
    ).toBe("Pavra (Nightly)");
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
