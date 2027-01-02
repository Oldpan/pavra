import { assert, describe, it } from "@effect/vitest";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import * as Effect from "effect/Effect";
import { beforeEach, vi } from "vite-plus/test";

const { getSystemLocaleMock, getUserDefaultMock } = vi.hoisted(() => ({
  getSystemLocaleMock: vi.fn(() => "en-GB"),
  getUserDefaultMock: vi.fn((_key: string) => false),
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.1.18",
    getAppPath: () => "/Applications/Pavra.app/Contents/Resources/app.asar",
    isPackaged: false,
    runningUnderARM64Translation: false,
    getSystemLocale: getSystemLocaleMock,
  },
  systemPreferences: {
    getUserDefault: getUserDefaultMock,
  },
}));

import * as ElectronApp from "./ElectronApp.ts";

describe("ElectronApp", () => {
  beforeEach(() => {
    getSystemLocaleMock.mockReset();
    getUserDefaultMock.mockReset();
  });

  it("keeps the macOS region override and hour cycle in the locale tag", () => {
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_GB"), "en-GB");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-US@rg=nlzzzz", "h12"), "en-NL-u-hc-h12");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_US@rg=nlzzzz"), "en-NL");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-GB", "h23"), "en-GB-u-hc-h23");
  });

  it.effect("reports PAVRA.version in metadata instead of upstream package.json version", () =>
    Effect.gen(function* () {
      const metadata = yield* ElectronApp.make.metadata;
      assert.strictEqual(metadata.appVersion, PAVRA.version);
      assert.strictEqual(metadata.appPath, "/Applications/Pavra.app/Contents/Resources/app.asar");
      assert.isFalse(metadata.isPackaged);
    }),
  );
});
