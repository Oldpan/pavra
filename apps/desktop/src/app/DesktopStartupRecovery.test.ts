import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopState from "./DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";

import { createInitialDesktopUpdateState } from "../updates/updateMachine.ts";
import { listen, resolveStartupRecoveryOffer } from "./DesktopStartupRecovery.ts";

const updateState = (patch: Partial<DesktopUpdateState>): DesktopUpdateState => ({
  ...createInitialDesktopUpdateState(
    "0.1.3",
    { hostArch: "arm64", appArch: "arm64", runningUnderArm64Translation: false },
    "latest",
  ),
  enabled: true,
  ...patch,
});

describe("resolveStartupRecoveryOffer", () => {
  it("disables update and upstream release offers by default for Pavra", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({ status: "available", availableVersion: "0.1.4" }),
        "generic",
      ),
    ).toEqual({ _tag: "Disabled" });
    expect(
      resolveStartupRecoveryOffer(
        updateState({ status: "downloaded", downloadedVersion: "0.1.4" }),
        "incompatible-database",
      ),
    ).toEqual({ _tag: "Disabled" });
    expect(
      resolveStartupRecoveryOffer(updateState({ status: "up-to-date" }), "managed-policy"),
    ).toEqual({ _tag: "ManagedPolicy" });
  });

  it("does not offer a downgrade after a startup failure when updates are enabled", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({ status: "downloaded", downloadedVersion: "0.1.2" }),
        "generic",
        true,
      ),
    ).toEqual({ _tag: "Releases" });
    expect(
      resolveStartupRecoveryOffer(
        updateState({ status: "downloading", availableVersion: "0.1.2", downloadPercent: 40 }),
        "incompatible-database",
        true,
      ),
    ).toEqual({ _tag: "Releases" });
    expect(
      resolveStartupRecoveryOffer(
        updateState({
          status: "available",
          availableVersion: "0.1.4",
          notAppliedVersion: "0.1.4",
        }),
        "generic",
        true,
      ),
    ).toEqual({ _tag: "Releases" });
  });

  it("offers a newer version when updates are enabled", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({ status: "available", availableVersion: "0.1.4" }),
        "incompatible-database",
        true,
      ),
    ).toEqual({ _tag: "Update", version: "0.1.4" });
  });
});

it.effect.each([false, true])("shows a refusal after a crash (started: %s)", (started) =>
  Effect.scoped(
    Effect.gen(function* () {
      const mainSeen = yield* Queue.unbounded<void>();
      const closed = yield* Deferred.make<void>();
      const loaded = yield* Queue.unbounded<string>();
      let checkCalls = 0;
      const main = {
        isDestroyed: () => false,
        isVisible: () => true,
      } as unknown as Electron.BrowserWindow;
      const recovery = {
        isDestroyed: () => false,
        close: () => Deferred.doneUnsafe(closed, Effect.void),
        loadURL: (url: string) => {
          Queue.offerUnsafe(loaded, decodeURIComponent(url));
          return Promise.resolve();
        },
        once: () => {},
        webContents: { setWindowOpenHandler: () => {}, on: () => {} },
      } as unknown as Electron.BrowserWindow;
      const state = yield* DesktopState.DesktopState;
      if (started) yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
      yield* listen.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              appVersion: "0.1.3",
              logDir: "/task/logs",
            } as DesktopEnvironment.DesktopEnvironment["Service"]),
            Layer.succeed(ElectronApp.ElectronApp, {
              on: () => Effect.void,
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(
              ElectronShell.ElectronShell,
              {} as ElectronShell.ElectronShell["Service"],
            ),
            Layer.succeed(ElectronTheme.ElectronTheme, {
              shouldUseDarkColors: Effect.succeed(false),
            } as ElectronTheme.ElectronTheme["Service"]),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Queue.offer(mainSeen, undefined).pipe(Effect.as(Option.some(main))),
              create: () => Effect.succeed(recovery),
              reveal: () => Effect.void,
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              subscribe: Effect.succeed({
                latest: updateState({ status: "up-to-date" }),
                changes: Stream.empty,
              }),
              check: () =>
                Effect.sync(() => {
                  checkCalls += 1;
                }),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          ),
        ),
      );
      if (started) yield* Queue.take(mainSeen);
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "Server failed before readiness",
        kind: "generic",
        output: "Failure details",
      });
      yield* Queue.take(mainSeen);
      if (!started) {
        const genericHtml = yield* Queue.take(loaded);
        expect(genericHtml).toContain("Failure details");
        expect(genericHtml).toContain("Pavra could not start");
        expect(genericHtml).toContain("Pavra tries again in the background.");
        expect(genericHtml).not.toContain("T3 Code");
        expect(genericHtml).not.toContain("pingdotgg/t3code");
        expect(genericHtml).not.toContain("Open releases");
      }
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "Server refused startup",
        kind: "incompatible-database",
        output: "Conflicting migration",
      });
      const html = yield* Queue.take(loaded);
      expect(html).toContain("Conflicting migration");
      expect(html).toContain("Pavra could not start");
      expect(html).not.toContain("tries again");
      expect(html).not.toContain("pingdotgg/t3code");
      expect(html).not.toContain("Open releases");
      expect(html).not.toContain("Update to");
      yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
      yield* Deferred.await(closed);
      expect(checkCalls).toBe(0);
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect(
  "ignores update and release actions when Pavra updates are disabled and copies Pavra details",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const copied = yield* Deferred.make<string>();
        const shown = yield* Deferred.make<void>();
        let checkCalls = 0;
        let downloadCalls = 0;
        let installCalls = 0;
        let openExternalCalls = 0;
        let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
        const recovery = {
          isDestroyed: () => false,
          loadURL: () => Promise.resolve(),
          once: () => {},
          webContents: {
            setWindowOpenHandler: () => {},
            on: (_event: string, listener: typeof navigate) => {
              navigate = listener;
              Deferred.doneUnsafe(shown, Effect.void);
            },
          },
        } as unknown as Electron.BrowserWindow;
        const offered = updateState({ status: "available", availableVersion: "0.1.4" });
        const state = yield* DesktopState.DesktopState;
        yield* listen.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
                appVersion: "0.1.3",
                platform: "darwin",
                processArch: "arm64",
                logDir: "/task/logs",
              } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
              Layer.succeed(ElectronApp.ElectronApp, {
                on: () => Effect.void,
              } as unknown as ElectronApp.ElectronApp["Service"]),
              Layer.succeed(ElectronShell.ElectronShell, {
                openExternal: () =>
                  Effect.sync(() => {
                    openExternalCalls += 1;
                  }),
                copyText: (text: string) => Deferred.succeed(copied, text).pipe(Effect.asVoid),
              } as unknown as ElectronShell.ElectronShell["Service"]),
              Layer.succeed(ElectronTheme.ElectronTheme, {
                shouldUseDarkColors: Effect.succeed(false),
              } as ElectronTheme.ElectronTheme["Service"]),
              Layer.succeed(ElectronWindow.ElectronWindow, {
                main: Effect.succeedNone,
                create: () => Effect.succeed(recovery),
              } as unknown as ElectronWindow.ElectronWindow["Service"]),
              Layer.succeed(DesktopUpdates.DesktopUpdates, {
                subscribe: Effect.succeed({ latest: offered, changes: Stream.empty }),
                check: () =>
                  Effect.sync(() => {
                    checkCalls += 1;
                  }),
                getState: Effect.succeed(offered),
                download: Effect.sync(() => {
                  downloadCalls += 1;
                  return {
                    accepted: true,
                    completed: true,
                    state: updateState({ status: "downloaded", downloadedVersion: "0.1.5" }),
                  };
                }),
                installPrepared: () =>
                  Effect.sync(() => {
                    installCalls += 1;
                  }),
              } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
            ),
          ),
        );
        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "Server failed before readiness",
          kind: "incompatible-database",
          output: "Failure details",
        });
        yield* Deferred.await(shown);
        navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/update");
        navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/reinstall");
        navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/releases");
        navigate!({ preventDefault: () => {} }, "https://github.com/pingdotgg/t3code/releases");
        navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/copy");
        expect(yield* Deferred.await(copied)).toContain(
          "Pavra 0.1.3 (darwin arm64) could not start.",
        );
        expect(checkCalls).toBe(0);
        expect(downloadCalls).toBe(0);
        expect(installCalls).toBe(0);
        expect(openExternalCalls).toBe(0);
      }),
    ).pipe(Effect.provide(DesktopState.layer)),
);
