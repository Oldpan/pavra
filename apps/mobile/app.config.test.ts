import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { afterEach, expect, it, vi } from "vite-plus/test";
import mobilePackage from "./package.json" with { type: "json" };

it("keeps native Expo metrics out of builds without an EAS project", () => {
  // The native module proxy initializes Observe before the first application import.
  expect(mobilePackage.expo.autolinking.exclude).toEqual(
    expect.arrayContaining(["expo-observe", "expo-app-metrics"]),
  );
});

const { loadRepoEnvMock } = vi.hoisted(() => ({
  loadRepoEnvMock: vi.fn(
    ({
      baseEnv = process.env,
    }: { readonly baseEnv?: Readonly<Record<string, string | undefined>> } = {}) => ({
      ...baseEnv,
      APP_VARIANT: process.env.APP_VARIANT,
    }),
  ),
}));

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: loadRepoEnvMock,
}));

afterEach(() => {
  loadRepoEnvMock.mockClear();
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, PAVRA.name, PAVRA.scheme, PAVRA.mobileId],
  ["production", PAVRA.name, PAVRA.scheme, PAVRA.mobileId],
  ["development", `${PAVRA.name} Dev`, `${PAVRA.scheme}-dev`, `${PAVRA.mobileId}.dev`],
  ["preview", `${PAVRA.name} Preview`, `${PAVRA.scheme}-preview`, `${PAVRA.mobileId}.preview`],
])(
  "resolves isolated Pavra identifiers for APP_VARIANT=%j",
  async (value, expectedName, expectedScheme, expectedId) => {
    const config = await loadConfig(value);
    expect(config.name).toBe(expectedName);
    expect(config.slug).toBe(PAVRA.slug);
    expect(config.scheme).toBe(expectedScheme);
    expect(config.ios?.bundleIdentifier).toBe(expectedId);
    expect(config.android?.package).toBe(expectedId);
    expect(config.version).toBe(PAVRA.version);
    expect(config.android?.versionCode).toBe(PAVRA.build);
    expect(
      config.android?.permissions?.includes("android.permission.REQUEST_INSTALL_PACKAGES") ?? false,
    ).toBe(expectedId === PAVRA.mobileId);
    expect(config.icon).toBe("../../assets/pavra/icon.png");
    expect(config.android?.icon).toBe("../../assets/pavra/icon.png");
    expect(config.android?.adaptiveIcon?.foregroundImage).toBe("../../assets/pavra/icon.png");
    expect(config.ios?.icon).toBe("../../assets/pavra/icon.png");
    expect(config.web?.favicon).toBe("../../assets/pavra/icon.png");
    expect(config.owner).toBeUndefined();
    expect(config.ios?.appleTeamId).toBeUndefined();
    expect(config.ios?.associatedDomains).toBeUndefined();
    expect(config.android?.intentFilters).toBeUndefined();
    expect(config.updates?.enabled).toBe(false);
    expect(config.updates?.url).toBeUndefined();
    expect(config.updates?.checkAutomatically).toBe("NEVER");
    expect(config.extra?.eas?.projectId).toBeUndefined();
    expect(config.extra?.eas?.observe?.endpointUrl).toBe("https://observe.invalid");
    expect(config.extra?.relay?.url).toBeNull();
    expect(config.extra?.clerk?.publishableKey).toBeNull();
    expect(config.extra?.clerk?.jwtTemplate).toBeNull();
    expect(config.extra?.observability).toEqual({
      tracesUrl: null,
      tracesDataset: null,
      tracesToken: null,
    });
    expect(config.extra?.pavraUpdates).toEqual({});
  },
);

it("ignores external T3CODE_* environment variables when building Pavra config", async () => {
  vi.stubEnv("T3CODE_RELAY_URL", "https://relay.t3.codes");
  vi.stubEnv("T3CODE_CLERK_PUBLISHABLE_KEY", "pk_live_upstream");
  vi.stubEnv("T3CODE_CLERK_JWT_TEMPLATE", "t3-relay");
  vi.stubEnv("T3CODE_MOBILE_UPDATES_ENABLED", "1");
  vi.stubEnv("T3CODE_MOBILE_VERSION", "9.9.9");
  vi.stubEnv("T3CODE_ANDROID_GOOGLE_SERVICES_FILE", "/tmp/upstream-google-services.json");
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM", "1");
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID", "com.t3tools.t3code.dev");
  vi.stubEnv("T3CODE_MOBILE_OTLP_TRACES_URL", "https://api.axiom.co/v1/traces");
  vi.stubEnv("T3CODE_UPDATE_MIRROR", "https://dl.upstream.example");
  vi.stubEnv("EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", "pk_live_leaked");
  vi.stubEnv("EXPO_PUBLIC_OTLP_TRACES_URL", "https://api.axiom.co/v1/traces");

  const config = await loadConfig("development");

  const passedBaseEnv = loadRepoEnvMock.mock.calls[0]?.[0]?.baseEnv ?? {};
  expect(Object.keys(passedBaseEnv).filter((key) => key.startsWith("T3CODE_"))).toEqual([]);
  expect(config.android?.package).toBe(`${PAVRA.mobileId}.dev`);
  expect(config.ios?.bundleIdentifier).toBe(`${PAVRA.mobileId}.dev`);
  expect(config.android?.googleServicesFile).toBeUndefined();
  expect(config.version).toBe(PAVRA.version);
  expect(config.updates?.enabled).toBe(false);
  expect(config.extra?.relay?.url).toBeNull();
  expect(config.extra?.clerk?.publishableKey).toBeNull();
  expect(config.extra?.clerk?.jwtTemplate).toBeNull();
  expect(config.extra?.observability?.tracesUrl).toBeNull();
  expect(config.extra?.pavraUpdates).toEqual({});
  expect(config.extra?.eas?.observe?.endpointUrl).toBe("https://observe.invalid");
});

it("forwards explicit PAVRA_UPDATE_MIRROR and PAVRA_UPDATE_MIRRORS strings without null placeholders", async () => {
  vi.stubEnv("PAVRA_UPDATE_MIRROR", " https://dl.example.com ");
  vi.stubEnv("PAVRA_UPDATE_MIRRORS", "");
  loadRepoEnvMock.mockImplementationOnce(({ baseEnv = process.env } = {}) => ({
    ...baseEnv,
    APP_VARIANT: process.env.APP_VARIANT,
    PAVRA_UPDATE_MIRROR: process.env.PAVRA_UPDATE_MIRROR,
    PAVRA_UPDATE_MIRRORS: process.env.PAVRA_UPDATE_MIRRORS,
  }));

  const config = await loadConfig("production");
  expect(config.extra?.pavraUpdates).toEqual({
    mirrorOrigin: "https://dl.example.com",
    accelerators: "",
  });
});
