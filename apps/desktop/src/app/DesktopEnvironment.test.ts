import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { PAVRA_RENDERER_URL: "http://localhost:24874" },
      );
      const production = yield* makeEnvironment();
      const nightly = yield* makeEnvironment({
        appVersion: "2.19.0-nightly.20270102.1",
      });

      assert.equal(development.stateDir, "/Users/alice/.pavra-next/dev");
      assert.equal(production.stateDir, "/Users/alice/.pavra-next/userdata");
      assert.deepEqual(development.branding, {
        baseName: "Pavra",
        stageLabel: "Dev",
        displayName: "Pavra (Dev)",
      });
      assert.deepEqual(production.branding, {
        baseName: "Pavra",
        stageLabel: "Latest",
        displayName: "Pavra",
      });
      assert.deepEqual(nightly.branding, {
        baseName: "Pavra",
        stageLabel: "Nightly",
        displayName: "Pavra (Nightly)",
      });
      assert.equal(development.displayName, "Pavra (Dev)");
      assert.equal(production.displayName, "Pavra");
      assert.equal(nightly.displayName, "Pavra (Nightly)");
      assert.equal(development.appUserModelId, "com.oldpan.pavranext.desktop.dev");
      assert.equal(production.appUserModelId, "com.oldpan.pavranext.desktop");
    }),
  );

  it.effect("ignores inherited T3CODE_* startup env vars and honors PAVRA_HOME/PAVRA_PORT", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment(
        {},
        {
          T3CODE_HOME: "/Users/alice/.t3",
          T3CODE_PORT: "3773",
          T3CODE_DESKTOP_APP_USER_MODEL_ID: "com.t3tools.t3code",
          PAVRA_HOME: "/tmp/pavra-next-isolated",
          PAVRA_PORT: "24873",
        },
      );

      assert.equal(environment.baseDir, "/tmp/pavra-next-isolated");
      assert.equal(environment.stateDir, "/tmp/pavra-next-isolated/userdata");
      assert.equal(Option.getOrUndefined(environment.configuredBackendPort), 24873);
      assert.equal(environment.appUserModelId, "com.oldpan.pavranext.desktop");
    }),
  );

  it.effect.each(["/Users/alice/.t3", "/Users/alice/.pavra", "/Users/alice/.paseo"])(
    "refuses foreign profile PAVRA_HOME=%s",
    (foreignHome) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(makeEnvironment({}, { PAVRA_HOME: foreignHome }));
        assert.isTrue(Exit.isFailure(exit));
      }),
  );

  it("sanitizes foreign T3/Paseo/OTEL process env while keeping dev server URL and telemetry off", () => {
    const env: Record<string, string | undefined> = {
      PATH: "/usr/bin",
      PAVRA_HOME: "/tmp/pavra-next-home",
      PAVRA_PORT: "24873",
      PAVRA_RENDERER_URL: "http://127.0.0.1:24874",
      VITE_OTHER: "strip-me",
      VITE_DEV_SERVER_URL: "http://127.0.0.1:3773",
      T3CODE_HOME: "/Users/alice/.t3",
      T3CODE_PORT: "3773",
      T3_SERVICE_LAUNCHER_CONTEXT: "1",
      PASEO_HOME: "/Users/alice/.paseo",
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://evil.example",
    };

    DesktopConfig.sanitizeDesktopProcessEnv(env);

    assert.equal(env.PATH, "/usr/bin");
    assert.equal(env.PAVRA_HOME, "/tmp/pavra-next-home");
    assert.equal(env.PAVRA_PORT, "24873");
    assert.equal(env.PAVRA_RENDERER_URL, "http://127.0.0.1:24874");
    assert.equal(env.T3CODE_TELEMETRY_ENABLED, "false");
    assert.equal(env.T3CODE_DISABLE_AUTO_UPDATE, "1");
    assert.isUndefined(env.VITE_OTHER);
    assert.isUndefined(env.VITE_DEV_SERVER_URL);
    assert.isUndefined(env.T3CODE_HOME);
    assert.isUndefined(env.T3CODE_PORT);
    assert.isUndefined(env.T3_SERVICE_LAUNCHER_CONTEXT);
    assert.isUndefined(env.PASEO_HOME);
    assert.isUndefined(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  });

  it.effect("disables legacy V1 T3 Code localStorage import", () =>
    Effect.gen(function* () {
      const legacy = yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage;
      yield* legacy.load("/tmp/pavra-next-userdata");
      assert.isTrue(Option.isNone(yield* legacy.take));
      yield* legacy.complete;
    }).pipe(Effect.provide(DesktopLegacyLocalStorage.layer)),
  );
});
