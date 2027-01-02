import { assert, describe, it } from "@effect/vitest";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, vi } from "vite-plus/test";

const { electronAppState, getSystemLocaleMock, getUserDefaultMock, getVersionMock } = vi.hoisted(
  () => ({
    electronAppState: {
      isPackaged: false,
    },
    getSystemLocaleMock: vi.fn(() => "en-GB"),
    getUserDefaultMock: vi.fn((_key: string) => false),
    getVersionMock: vi.fn(() => "0.1.18"),
  }),
);

vi.mock("electron", () => ({
  app: {
    getVersion: getVersionMock,
    getAppPath: () => "/Applications/Pavra.app/Contents/Resources/app.asar",
    get isPackaged() {
      return electronAppState.isPackaged;
    },
    runningUnderARM64Translation: false,
    getSystemLocale: getSystemLocaleMock,
  },
  systemPreferences: {
    getUserDefault: getUserDefaultMock,
  },
}));

import { resolveDesktopAppBranding } from "../app/DesktopEnvironment.ts";
import * as ElectronApp from "./ElectronApp.ts";

describe("ElectronApp", () => {
  beforeEach(() => {
    vi.stubEnv("APP_VERSION", "");
    electronAppState.isPackaged = false;
    getVersionMock.mockReset().mockReturnValue("0.1.18");
    getSystemLocaleMock.mockReset();
    getUserDefaultMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps the macOS region override and hour cycle in the locale tag", () => {
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_GB"), "en-GB");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-US@rg=nlzzzz", "h12"), "en-NL-u-hc-h12");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_US@rg=nlzzzz"), "en-NL");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-GB", "h23"), "en-GB-u-hc-h23");
  });

  it.effect(
    "reports resolveDesktopVersion() when unpackaged even if Electron.app.getVersion() is upstream 0.1.18",
    () =>
      Effect.gen(function* () {
        electronAppState.isPackaged = false;
        getVersionMock.mockReturnValue("0.1.18");

        const metadata = yield* ElectronApp.make.metadata;
        assert.strictEqual(metadata.appVersion, PAVRA.version);
        assert.strictEqual(metadata.appPath, "/Applications/Pavra.app/Contents/Resources/app.asar");
        assert.isFalse(metadata.isPackaged);
        assert.strictEqual(getVersionMock.mock.calls.length, 0);
      }),
  );

  it.effect(
    "reports Electron.app.getVersion() when packaged, preserving stable and Nightly branding",
    () =>
      Effect.gen(function* () {
        electronAppState.isPackaged = true;
        getVersionMock.mockReturnValue("2.19.0");

        const stableMetadata = yield* ElectronApp.make.metadata;
        assert.strictEqual(stableMetadata.appVersion, "2.19.0");
        assert.isTrue(stableMetadata.isPackaged);
        assert.deepStrictEqual(
          resolveDesktopAppBranding({
            isDevelopment: false,
            appVersion: stableMetadata.appVersion,
          }),
          {
            baseName: PAVRA.name,
            stageLabel: "Latest",
            displayName: PAVRA.name,
          },
        );

        getVersionMock.mockReturnValue("2.19.0-nightly.20270102.1");
        const nightlyMetadata = yield* ElectronApp.make.metadata;
        assert.strictEqual(nightlyMetadata.appVersion, "2.19.0-nightly.20270102.1");
        assert.isTrue(nightlyMetadata.isPackaged);
        assert.deepStrictEqual(
          resolveDesktopAppBranding({
            isDevelopment: false,
            appVersion: nightlyMetadata.appVersion,
          }),
          {
            baseName: PAVRA.name,
            stageLabel: "Nightly",
            displayName: `${PAVRA.name} (Nightly)`,
          },
        );
      }),
  );

  it.effect("wraps Electron.app.getVersion() errors when packaged", () =>
    Effect.gen(function* () {
      electronAppState.isPackaged = true;
      getVersionMock.mockImplementation(() => {
        throw new Error("version unavailable");
      });

      const error = yield* Effect.flip(ElectronApp.make.metadata);
      assert.instanceOf(error, ElectronApp.ElectronAppMetadataReadError);
      assert.strictEqual(error.property, "app-version");
    }),
  );
});
