import { PAVRA } from "@t3tools/shared/pavraIdentity";

declare const __PAVRA_BUILD_VERSION__: string | undefined;

export function resolveServerVersion(
  buildVersion: string | undefined = typeof __PAVRA_BUILD_VERSION__ === "undefined"
    ? undefined
    : __PAVRA_BUILD_VERSION__,
  envVersion: string | undefined = process.env.APP_VERSION,
): string {
  return buildVersion?.trim() || envVersion?.trim() || PAVRA.version;
}
