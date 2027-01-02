import { PAVRA } from "@t3tools/shared/pavraIdentity";

declare const __PAVRA_BUILD_VERSION__: string | undefined;

export function resolveDesktopVersion(
  buildVersion: string | undefined = typeof __PAVRA_BUILD_VERSION__ === "undefined"
    ? undefined
    : __PAVRA_BUILD_VERSION__,
  envVersion: string | undefined = process.env.APP_VERSION,
): string {
  return buildVersion?.trim() || envVersion?.trim() || PAVRA.version;
}

export function resolveRuntimeDesktopVersion(
  app: {
    readonly isPackaged: boolean;
    readonly getVersion: () => string;
  },
  buildVersion?: string,
  envVersion?: string,
): string {
  if (app.isPackaged) {
    return app.getVersion().trim() || resolveDesktopVersion(buildVersion, envVersion);
  }
  return resolveDesktopVersion(buildVersion, envVersion);
}
