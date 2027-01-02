/** Keep OS and storage identities distinct from both upstream and the earlier Pavra app. */
export const PAVRA = {
  name: "Pavra",
  version: "2.19.0",
  build: 19,
  slug: "pavra-next",
  home: ".pavra-next",
  desktopId: "com.oldpan.pavranext.desktop",
  // Electron displays the PNG directly in the Dock, including its transparent margins.
  macIconPng: "assets/pavra/icon-macos.png",
  mobileId: "com.oldpan.pavranext",
  releases: "https://github.com/Oldpan/pavra/releases",
  androidApk: "pavra-arm64.apk",
  scheme: "pavra-next",
  service: "com.oldpan.pavranext.server",
  port: 24873,
  webPort: 24874,
  metroPort: 24875,
  updates: false,
  systemServices: false,
  sshBootstrap: false,
} as const;

export function pavraAndroidRelease(version: string) {
  const tag = `pavra-v${version}`;
  return {
    tag,
    page: `${PAVRA.releases}/tag/${tag}`,
    url: `${PAVRA.releases}/download/${tag}/${PAVRA.androidApk}`,
  };
}

/** A terminal opened by another host inherits its live credentials, launcher and target URLs. */
export function pavraEnvironment(
  inherited: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(inherited).filter(
      ([key]) => !/^(?:T3CODE_|T3_|VITE_|EXPO_PUBLIC_|OTEL_|PASEO_)/i.test(key),
    ),
  );
}

export function isForeignProfile(path: string): boolean {
  return /(?:^|[\\/])(?:\.t3|\.t3code|\.paseo|\.pavra-paseo|\.pavra|t3code(?:-dev|-v2)?|T3 Code(?: \(\w+\))?|Pavra)(?:[\\/]|$)/i.test(
    path,
  );
}
