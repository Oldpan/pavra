import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { resolveDesktopVersion, resolveRuntimeDesktopVersion } from "./desktopVersion.ts";

describe("desktop version resolution", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("defaults to PAVRA.version and honors build and APP_VERSION overrides", () => {
    vi.stubEnv("APP_VERSION", "");
    expect(resolveDesktopVersion()).toBe(PAVRA.version);
    expect(resolveDesktopVersion(undefined, " 2.20.0 ")).toBe("2.20.0");
    expect(resolveDesktopVersion(" 2.21.0 ", "2.20.0")).toBe("2.21.0");
    expect(resolveDesktopVersion("   ", "   ")).toBe(PAVRA.version);
  });

  it("uses Electron.app.getVersion() when packaged, including Nightly builds", () => {
    vi.stubEnv("APP_VERSION", "");
    expect(
      resolveRuntimeDesktopVersion({
        isPackaged: true,
        getVersion: () => "2.19.0",
      }),
    ).toBe("2.19.0");
    expect(
      resolveRuntimeDesktopVersion({
        isPackaged: true,
        getVersion: () => "2.19.0-nightly.20270102.1",
      }),
    ).toBe("2.19.0-nightly.20270102.1");
    expect(
      resolveRuntimeDesktopVersion({
        isPackaged: true,
        getVersion: () => "   ",
      }),
    ).toBe(PAVRA.version);
  });

  it("ignores upstream Electron.app.getVersion() when unpackaged", () => {
    vi.stubEnv("APP_VERSION", "");
    const getVersion = vi.fn(() => "0.1.18");

    expect(
      resolveRuntimeDesktopVersion({
        isPackaged: false,
        getVersion,
      }),
    ).toBe(PAVRA.version);
    expect(getVersion).not.toHaveBeenCalled();

    vi.stubEnv("APP_VERSION", "2.19.1-nightly.20270102.1");
    expect(
      resolveRuntimeDesktopVersion({
        isPackaged: false,
        getVersion,
      }),
    ).toBe("2.19.1-nightly.20270102.1");
    expect(getVersion).not.toHaveBeenCalled();
  });
});
