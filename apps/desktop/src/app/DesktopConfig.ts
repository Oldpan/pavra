import { OtlpHeadersFromString, OtlpProtocol } from "@t3tools/shared/observability";
import { pavraEnvironment } from "@t3tools/shared/pavraIdentity";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Option from "effect/Option";

const trimNonEmptyOption = (value: string): Option.Option<string> => {
  const trimmed = value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
};

export const trimmedString = (name: string) =>
  Config.String(name).pipe(Config.option, Config.map(Option.flatMap(trimNonEmptyOption)));

const optionalBoolean = (name: string) =>
  Config.Boolean(name).pipe(Config.option, Config.map(Option.getOrElse(() => false)));

const commaSeparatedStrings = (name: string) =>
  trimmedString(name).pipe(
    Config.map(
      Option.match({
        onNone: () => [],
        onSome: (value) =>
          value
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
      }),
    ),
  );

const compactEnv = (env: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

/** Strips inherited T3/Paseo/OTEL environment variables while keeping Pavra dev server routing. */
export function sanitizeDesktopProcessEnv(env: Record<string, string | undefined>): void {
  const clean = pavraEnvironment(env);
  for (const key of Object.keys(env)) {
    if (!Object.hasOwn(clean, key)) {
      delete env[key];
    }
  }
  env.T3CODE_TELEMETRY_ENABLED = "false";
  env.T3CODE_DISABLE_AUTO_UPDATE = "1";
}

export const DesktopConfig = Config.all({
  appDataDirectory: trimmedString("APPDATA"),
  xdgConfigHome: trimmedString("XDG_CONFIG_HOME"),
  xdgDataHome: trimmedString("XDG_DATA_HOME"),
  t3Home: trimmedString("PAVRA_HOME"),
  devServerUrl: Config.URL("PAVRA_RENDERER_URL").pipe(Config.option),
  /** Development only: its own profile, so side-by-side dev windows don't share one or its lock. */
  userDataDirectoryOverride: trimmedString("PAVRA_DESKTOP_USER_DATA_DIR"),
  appUserModelIdOverride: trimmedString("PAVRA_DESKTOP_APP_USER_MODEL_ID"),
  devRemoteT3ServerEntryPath: trimmedString("PAVRA_DEV_REMOTE_SERVER_ENTRY_PATH"),
  configuredBackendPort: Config.Port("PAVRA_PORT").pipe(Config.option),
  commitHashOverride: trimmedString("PAVRA_COMMIT_HASH"),
  desktopLanHostOverride: trimmedString("PAVRA_DESKTOP_LAN_HOST"),
  desktopHttpsEndpointUrls: commaSeparatedStrings("PAVRA_DESKTOP_HTTPS_ENDPOINTS"),
  otlpTracesUrl: trimmedString("PAVRA_OTLP_TRACES_URL"),
  otlpMetricsUrl: trimmedString("PAVRA_OTLP_METRICS_URL"),
  otlpLogsUrl: trimmedString("PAVRA_OTLP_LOGS_URL"),
  otlpExportIntervalMs: Config.Int("PAVRA_OTLP_EXPORT_INTERVAL_MS").pipe(
    Config.withDefault(10_000),
  ),
  otlpHeaders: Config.schema(OtlpHeadersFromString, "PAVRA_OTLP_HEADERS").pipe(Config.option),
  otlpProtocol: Config.schema(OtlpProtocol, "PAVRA_OTLP_PROTOCOL").pipe(
    Config.withDefault("http/json"),
  ),
  desktopLauncherPath: trimmedString("PAVRA_DESKTOP_LAUNCHER_PATH"),
  appImagePath: trimmedString("APPIMAGE"),
  disableAutoUpdate: optionalBoolean("PAVRA_DISABLE_AUTO_UPDATE"),
  mockUpdates: optionalBoolean("PAVRA_DESKTOP_MOCK_UPDATES"),
  mockUpdateServerPort: Config.Port("PAVRA_DESKTOP_MOCK_UPDATE_SERVER_PORT").pipe(
    Config.withDefault(3000),
  ),
});

export const layerTest = (env: Readonly<Record<string, string | undefined>>) =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: compactEnv(env) }));
