import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";

import { PAVRA } from "@t3tools/shared/pavraIdentity";
import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const defaultEnvironmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: PAVRA.version,
  appPath: "/Applications/Pavra.app/Contents/Resources/app.asar",
  isPackaged: true,
  resourcesPath: "/Applications/Pavra.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

type TestEnvironmentInput = Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> & {
  readonly env?: Record<string, string | undefined>;
};

interface ElectronAppCalls {
  readonly setAboutPanelOptions: Array<Electron.AboutPanelOptionsOptions>;
  readonly setDockIcon: string[];
  readonly setName: string[];
}

const layerElectronApp = (calls: ElectronAppCalls) =>
  Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    systemLocale: Effect.succeed("en-US"),
    preferredSystemLanguages: Effect.succeed(["en-US"]),
    whenReady: Effect.void,
    requestSingleInstanceLock: () => Effect.succeed(true),
    quit: Effect.void,
    exit: () => Effect.void,
    relaunch: () => Effect.void,
    setPath: () => Effect.void,
    setName: (name) =>
      Effect.sync(() => {
        calls.setName.push(name);
      }),
    setAboutPanelOptions: (options) =>
      Effect.sync(() => {
        calls.setAboutPanelOptions.push(options);
      }),
    setAppUserModelId: () => Effect.void,
    getAppMetrics: Effect.succeed([]),
    setDockIcon: (iconPath) =>
      Effect.sync(() => {
        calls.setDockIcon.push(iconPath);
      }),
    appendCommandLineSwitch: () => Effect.void,
    onBeforeQuitForUpdate: () => Effect.void,
    removeCommandLineSwitch: () => Effect.void,
    on: () => Effect.void,
  } satisfies ElectronApp.ElectronApp["Service"]);

const layerEnvironment = (overrides: TestEnvironmentInput = {}) => {
  const { env, ...environmentOverrides } = overrides;
  return DesktopEnvironment.layer({
    ...defaultEnvironmentInput,
    ...environmentOverrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodePath.layerPosix,
        DesktopConfig.layerTest({
          ...env,
        }),
      ),
    ),
  );
};

const withIdentity = <A, E, R>(
  effect: Effect.Effect<
    A,
    E,
    | R
    | DesktopAppIdentity.DesktopAppIdentity
    | DesktopEnvironment.DesktopEnvironment
    | FileSystem.FileSystem
  >,
  input: {
    readonly calls?: ElectronAppCalls;
    readonly environment?: TestEnvironmentInput;
    readonly legacyPathExists?: boolean;
    readonly legacyPathProbeError?: PlatformError.PlatformError;
    readonly packageJson?: string;
  } = {},
) => {
  const calls: ElectronAppCalls = input.calls ?? {
    setAboutPanelOptions: [],
    setDockIcon: [],
    setName: [],
  };

  return effect.pipe(
    Effect.provide(
      DesktopAppIdentity.layer.pipe(
        Layer.provide(NodePath.layerPosix),
        Layer.provideMerge(DesktopAssets.layer),
        Layer.provideMerge(
          FileSystem.layerNoop({
            exists: (path) =>
              input.legacyPathProbeError
                ? Effect.fail(input.legacyPathProbeError)
                : Effect.succeed(
                    path.startsWith("/repo/assets/") ||
                      (input.legacyPathExists === true && /T3 Code \((Alpha|Dev)\)/.test(path)),
                  ),
            readFileString: () =>
              Effect.succeed(input.packageJson ?? '{"t3codeCommitHash":"abcdef1234567890"}'),
          }),
        ),
        Layer.provideMerge(layerElectronApp(calls)),
        Layer.provideMerge(layerEnvironment(input.environment)),
      ),
    ),
  );
};

describe("DesktopAppIdentity", () => {
  it.effect("isolates the Pavra profile even when legacy T3 profiles exist", () =>
    withIdentity(
      Effect.gen(function* () {
        const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
        const userDataPath = yield* identity.resolveUserDataPath;

        assert.equal(userDataPath, "/Users/alice/Library/Application Support/pavra-next");
      }),
      { legacyPathExists: true },
    ),
  );

  it.effect.each([
    {
      stage: "Latest",
      expectedName: "Pavra",
      expectedDisplayName: "Pavra",
      environment: { isPackaged: true },
    },
    {
      stage: "Latest",
      expectedName: "Pavra",
      expectedDisplayName: "Pavra",
      environment: { isPackaged: false },
    },
    {
      stage: "Dev",
      expectedName: "Pavra Dev",
      expectedDisplayName: "Pavra (Dev)",
      environment: { isPackaged: false, env: { PAVRA_RENDERER_URL: "http://127.0.0.1:24874" } },
    },
    {
      stage: "Nightly",
      expectedName: "Pavra Nightly",
      expectedDisplayName: "Pavra (Nightly)",
      environment: { isPackaged: true, appVersion: "2.19.0-nightly.20270102.1" },
    },
  ])(
    "uses the Pavra name and Dock icon for $stage (packaged: $environment.isPackaged)",
    ({ expectedName, expectedDisplayName, environment }) => {
      const calls: ElectronAppCalls = {
        setAboutPanelOptions: [],
        setDockIcon: [],
        setName: [],
      };

      return withIdentity(
        Effect.gen(function* () {
          const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
          yield* identity.configure;

          const runtimeName = calls.setName[0];
          assert.isDefined(runtimeName);
          assert.equal(runtimeName, expectedName);
          assert.match(runtimeName.replaceAll(" ", ""), /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/);
          assert.equal(calls.setAboutPanelOptions[0]?.applicationName, expectedDisplayName);
          assert.equal(
            calls.setAboutPanelOptions[0]?.applicationVersion,
            environment.appVersion ?? PAVRA.version,
          );
          assert.deepEqual(
            calls.setDockIcon,
            environment.isPackaged ? [] : ["/repo/assets/pavra/icon-macos.png"],
          );
        }),
        { calls, environment },
      );
    },
  );

  it.effect("uses PAVRA_COMMIT_HASH when set and falls back to PAVRA.build otherwise", () => {
    const withCommitCalls: ElectronAppCalls = {
      setAboutPanelOptions: [],
      setDockIcon: [],
      setName: [],
    };
    const withoutCommitCalls: ElectronAppCalls = {
      setAboutPanelOptions: [],
      setDockIcon: [],
      setName: [],
    };

    return Effect.gen(function* () {
      yield* withIdentity(
        Effect.gen(function* () {
          const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
          yield* identity.configure;
        }),
        {
          calls: withCommitCalls,
          environment: {
            isPackaged: false,
            env: { PAVRA_COMMIT_HASH: "ABCDEF1234567890" },
          },
        },
      );
      assert.deepEqual(withCommitCalls.setAboutPanelOptions[0], {
        applicationName: PAVRA.name,
        applicationVersion: PAVRA.version,
        version: "abcdef123456",
      });

      yield* withIdentity(
        Effect.gen(function* () {
          const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
          yield* identity.configure;
        }),
        {
          calls: withoutCommitCalls,
          environment: { isPackaged: false },
          packageJson: "{}",
        },
      );
      assert.deepEqual(withoutCommitCalls.setAboutPanelOptions[0], {
        applicationName: PAVRA.name,
        applicationVersion: PAVRA.version,
        version: String(PAVRA.build),
      });
    });
  });
});
