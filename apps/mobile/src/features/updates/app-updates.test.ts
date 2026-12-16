import { AppState } from "react-native";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createAppUpdateDeferral,
  installAppUpdateChecks,
  isAppUpdateCheckAvailable,
  runAppUpdateCheck,
  type AppUpdateCheckState,
  type AppUpdateClient,
  type AppUpdateEnvironment,
} from "./app-updates";
import { createPavraApkUpdater, findPavraApkUpdate } from "./pavra-apk";

vi.mock("expo-updates", () => ({
  isEnabled: true,
  checkForUpdateAsync: vi.fn(),
  fetchUpdateAsync: vi.fn(),
  reloadAsync: vi.fn(),
}));

vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));

function makeUpdateClient(overrides: Partial<AppUpdateClient> = {}): AppUpdateClient {
  return {
    isEnabled: true,
    checkForUpdateAsync: vi.fn(async () => ({
      isAvailable: false,
      isRollBackToEmbedded: false,
    })),
    fetchUpdateAsync: vi.fn(async () => ({
      isNew: true,
      isRollBackToEmbedded: false,
    })),
    reloadAsync: vi.fn(async () => {}),
    ...overrides,
  };
}

function makeUpdateEnvironment(overrides: Partial<AppUpdateEnvironment> = {}): {
  readonly backgroundCallbacks: Array<() => void>;
  readonly environment: AppUpdateEnvironment;
  readonly foregroundStayCallbacks: Array<() => void>;
} {
  const backgroundCallbacks: Array<() => void> = [];
  const foregroundStayCallbacks: Array<() => void> = [];
  return {
    backgroundCallbacks,
    foregroundStayCallbacks,
    environment: {
      confirmInstallNow: vi.fn(async () => true),
      flushPendingWrites: vi.fn(async () => {}),
      isSafeToRestartInBackground: vi.fn(async () => true),
      onNextBackground: vi.fn((apply: () => void, _includeCurrent: boolean) => {
        backgroundCallbacks.push(apply);
      }),
      onForegroundStay: vi.fn((apply: () => void) => {
        foregroundStayCallbacks.push(apply);
      }),
      ...overrides,
    },
  };
}

function makeAvailableUpdateClient(overrides: Partial<AppUpdateClient> = {}): AppUpdateClient {
  return makeUpdateClient({
    checkForUpdateAsync: vi.fn(async () => ({
      isAvailable: true,
      isRollBackToEmbedded: false,
    })),
    ...overrides,
  });
}

describe("Pavra APK releases", () => {
  const url = "https://github.com/Oldpan/pavra/releases/download/pavra-v2.6.0/pavra-arm64.apk";
  const release = {
    schema: 1,
    packageName: "com.oldpan.pavranext",
    version: "2.6.0",
    versionCode: 3,
    tag: "pavra-v2.6.0",
    assets: { arm64: { name: "pavra-arm64.apk", size: 100, sha256: "a".repeat(64), url } },
  };

  it("offers the exact APK for a newer Android build and never offers a downgrade", async () => {
    using request = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json(release));
    expect(await findPavraApkUpdate("2.5.0", 2)).toEqual({
      version: "2.6.0",
      versionCode: 3,
      url,
      size: 100,
      sha256: "a".repeat(64),
    });
    expect(request).toHaveBeenCalledWith(
      "https://github.com/Oldpan/pavra/releases/latest/download/update.json",
      expect.objectContaining({ credentials: "omit" }),
    );
    expect(await findPavraApkUpdate("2.6.0", 3)).toBeNull();
    expect(await findPavraApkUpdate("2.5.0", 4)).toBeNull();
    expect(await findPavraApkUpdate("2.7.0", 2)).toBeNull();
  });

  it("rejects other packages, mismatched tags and off-repository APK links", async () => {
    using request = vi.spyOn(globalThis, "fetch");
    for (const mismatch of [
      { packageName: "com.oldpan.pavranext.dev" },
      { tag: "pavra-v2.6.1" },
      { assets: { arm64: { ...release.assets.arm64, size: 2 ** 32 } } },
      { assets: { arm64: { ...release.assets.arm64, sha256: "not-a-checksum" } } },
      {
        assets: { arm64: { ...release.assets.arm64, url: "https://example.org/pavra-arm64.apk" } },
      },
    ]) {
      request.mockResolvedValueOnce(Response.json({ ...release, ...mismatch }));
      await expect(findPavraApkUpdate("2.5.0", 2)).rejects.toThrow();
    }
    request.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(findPavraApkUpdate("2.5.0", 2)).rejects.toThrow();
  });

  it("keeps one accepted offer and never invokes Android after a cancelled download", async () => {
    using _request = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json(release));
    const transfer = Promise.withResolvers<void>();
    const install = vi.fn(async () => "current" as const);
    const updater = createPavraApkUpdater({
      download: async (_apk, _signal, progress) => {
        progress(50);
        await transfer.promise;
      },
      requestPermission: async () => true,
      flush: async () => {},
      install,
    });
    await updater.check("2.5.0", 2);
    const running = updater.update();
    expect(updater.snapshot()).toMatchObject({ status: "downloading", bytes: 50 });
    const secondTap = updater.update();
    await updater.check("2.6.0", 3);
    updater.cancel();
    transfer.resolve();
    await Promise.all([running, secondTap]);
    expect(updater.snapshot()).toMatchObject({ status: "available", apk: { version: "2.6.0" } });
    expect(install).not.toHaveBeenCalled();
  });

  it("resumes only the selected update after permission and preserves unsaved drafts", async () => {
    using request = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json(release));
    const permission = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const flush = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("disk full"));
    const install = vi
      .fn()
      .mockResolvedValueOnce("permission")
      .mockResolvedValueOnce("ready")
      .mockResolvedValueOnce("current");
    const updater = createPavraApkUpdater({
      download: async () => {},
      requestPermission: permission,
      flush,
      install,
    });
    await updater.check("2.5.0", 2);
    await updater.update();
    expect(updater.snapshot().status).toBe("permission");
    await updater.update();
    expect(updater.snapshot().status).toBe("permission");
    await updater.update();
    expect(updater.snapshot().status).toBe("saveFailed");
    expect(install).toHaveBeenCalledOnce();
    await updater.update();
    expect(updater.snapshot()).toMatchObject({ status: "ready", apk: { versionCode: 3, url } });
    // Cancelling the system dialog must keep the accepted release pinned on the next attempt.
    await updater.update();
    expect(updater.snapshot()).toEqual({ status: "current" });
    expect(request).toHaveBeenCalledOnce();
    expect(install).toHaveBeenLastCalledWith(
      expect.objectContaining({ versionCode: 3, url, sha256: "a".repeat(64) }),
    );
  });
});

describe("runAppUpdateCheck", () => {
  it("disables official OTA update checks by default when PAVRA.updates is false", async () => {
    const client = makeAvailableUpdateClient();
    expect(isAppUpdateCheckAvailable(client)).toBe(false);

    await runAppUpdateCheck({ client, deferral: createAppUpdateDeferral() });
    const dispose = installAppUpdateChecks(client, createAppUpdateDeferral());
    dispose();

    expect(client.checkForUpdateAsync).not.toHaveBeenCalled();
    expect(client.fetchUpdateAsync).not.toHaveBeenCalled();
    expect(client.reloadAsync).not.toHaveBeenCalled();
  });

  it("flushes pending writes before restarting", async () => {
    const client = makeAvailableUpdateClient();
    const { environment } = makeUpdateEnvironment();

    await runAppUpdateCheck({
      applyMode: "immediate",
      client,
      deferral: createAppUpdateDeferral(),
      environment,
      updatesEnabled: true,
    });

    const flushOrder = vi.mocked(environment.flushPendingWrites).mock.invocationCallOrder[0]!;
    const reloadOrder = vi.mocked(client.reloadAsync).mock.invocationCallOrder[0]!;
    expect(flushOrder).toBeLessThan(reloadOrder);
  });

  it("restarts into an already-downloaded update when the user asks to install", async () => {
    const client = makeUpdateClient();
    const { environment } = makeUpdateEnvironment();
    const deferral = createAppUpdateDeferral();
    deferral.pendingInstall = true;

    await runAppUpdateCheck({
      applyMode: "immediate",
      client,
      deferral,
      environment,
      updatesEnabled: true,
    });

    expect(client.checkForUpdateAsync).not.toHaveBeenCalled();
    expect(client.reloadAsync).toHaveBeenCalledOnce();
  });

  it("restarts into the embedded bundle for a rollback directive", async () => {
    const client = makeUpdateClient({
      checkForUpdateAsync: vi.fn(async () => ({
        isAvailable: false,
        isRollBackToEmbedded: true,
      })),
      fetchUpdateAsync: vi.fn(async () => ({
        isNew: false,
        isRollBackToEmbedded: true,
      })),
    });
    const { environment } = makeUpdateEnvironment();

    await runAppUpdateCheck({
      client,
      deferral: createAppUpdateDeferral(),
      environment,
      updatesEnabled: true,
    });

    expect(client.fetchUpdateAsync).toHaveBeenCalledOnce();
    expect(environment.confirmInstallNow).not.toHaveBeenCalled();
    expect(client.reloadAsync).toHaveBeenCalledOnce();
  });

  it("coalesces overlapping launch and manual checks", async () => {
    let resolveCheck!: (result: {
      readonly isAvailable: boolean;
      readonly isRollBackToEmbedded: boolean;
    }) => void;
    const checkResult = new Promise<{
      readonly isAvailable: boolean;
      readonly isRollBackToEmbedded: boolean;
    }>((resolve) => {
      resolveCheck = resolve;
    });
    const client = makeUpdateClient({
      checkForUpdateAsync: vi.fn(() => checkResult),
    });
    const manualStates: AppUpdateCheckState[] = [];

    const launchCheck = runAppUpdateCheck({ client, updatesEnabled: true });
    const manualCheck = runAppUpdateCheck({
      client,
      onStateChange: (state) => manualStates.push(state),
      updatesEnabled: true,
    });

    expect(client.checkForUpdateAsync).toHaveBeenCalledOnce();
    expect(manualStates).toEqual(["checking"]);

    resolveCheck({
      isAvailable: false,
      isRollBackToEmbedded: false,
    });
    await Promise.all([launchCheck, manualCheck]);

    expect(manualStates).toEqual(["checking", "current"]);

    await runAppUpdateCheck({ client, updatesEnabled: true });
    expect(client.checkForUpdateAsync).toHaveBeenCalledTimes(2);
  });
});

describe("installAppUpdateChecks", () => {
  it("checks once at launch and stops listening for foregrounds when disposed", () => {
    const remove = vi.fn();
    vi.mocked(AppState.addEventListener).mockReturnValueOnce({ remove });
    const client = makeUpdateClient();

    const dispose = installAppUpdateChecks(client, createAppUpdateDeferral(), true);
    expect(client.checkForUpdateAsync).toHaveBeenCalledOnce();
    dispose();

    expect(remove).toHaveBeenCalledOnce();
  });
});
