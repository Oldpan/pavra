import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { printCliVersion } from "./cliVersion.ts";
import { resolveServerVersion } from "./serverVersion.ts";

describe("server and CLI version resolution", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("defaults to PAVRA.version and honors build and APP_VERSION overrides", () => {
    vi.stubEnv("APP_VERSION", "");
    expect(resolveServerVersion()).toBe(PAVRA.version);
    expect(resolveServerVersion(undefined, " 2.20.0 ")).toBe("2.20.0");
    expect(resolveServerVersion(" 2.21.0 ", "2.20.0")).toBe("2.21.0");
    expect(resolveServerVersion("   ", "   ")).toBe(PAVRA.version);
  });

  it("prints PAVRA.version from printCliVersion and respects APP_VERSION override", () => {
    vi.stubEnv("NO_COLOR", "1");
    vi.stubEnv("APP_VERSION", "");
    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write);

    printCliVersion();
    expect(chunks.join("")).toBe(`${PAVRA.slug} v${PAVRA.version}\n`);

    chunks.length = 0;
    vi.stubEnv("APP_VERSION", "2.19.1-nightly.20270102.1");
    printCliVersion();
    expect(chunks.join("")).toBe(`${PAVRA.slug} v2.19.1-nightly.20270102.1\n`);
  });
});
