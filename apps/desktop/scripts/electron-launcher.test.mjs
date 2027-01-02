import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { assert, it } from "vite-plus/test";

import { devAppPattern } from "./dev-app-cleanup.ts";
import {
  cleanupLegacyMacBetaBundle,
  makeDevelopmentEnvironmentScript,
  resolveMacBundleInfoPlistStrings,
} from "./electron-launcher.mjs";

it
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Native pgrep is unavailable on Windows.
  .skipIf(NodeOS.platform() === "win32")
  .each([
    "/tmp/t3-feature.one/apps/desktop",
    "/tmp/t3-feature.one [two](three)+?^${four}|back\\slash*/apps/desktop",
  ])("dev cleanup matches only the literal root argument: %s", async (desktopDir) => {
  const pattern = devAppPattern(desktopDir);
  const flag = `--pavra-next-dev-root=${desktopDir}`;
  const argvCases = [
    [flag],
    [flag, "main.cjs"],
    [flag.replace(".one", "Xone")],
    [`${flag}-two`],
    [`prefix${flag}`],
    [`--pavra-next-dev-root=/other${desktopDir}`],
  ];
  const children = [];
  try {
    for (const args of argvCases) {
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["-e", "process.send('ready'); setInterval(() => {}, 1000)", "--", ...args],
        { stdio: ["ignore", "ignore", "inherit", "ipc"] },
      );
      children.push(child);
      await Promise.race([
        NodeEvents.once(child, "message"),
        NodeEvents.once(child, "exit").then(() => {
          throw new Error("Fixture exited before readiness");
        }),
      ]);
    }
    // Use the native ERE engine, but never execute the launcher's signal-producing command.
    const result = NodeChildProcess.spawnSync(
      "pgrep",
      ["-P", String(process.pid), "-f", "--", pattern],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const matches = result.stdout.trim().split(/\s+/).map(Number);
    assert.sameMembers(
      matches,
      children.slice(0, 2).map((child) => child.pid),
    );
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = NodeEvents.once(child, "exit");
        child.kill("SIGTERM");
        await exited;
      }),
    );
  }
});

it("dev environment script carries the desktop user data override into link cold starts", () => {
  const script = makeDevelopmentEnvironmentScript({
    PAVRA_RENDERER_URL: "http://127.0.0.1:24874",
    PAVRA_DESKTOP_USER_DATA_DIR: "/tmp/side-by-side-profile",
  });
  assert.include(
    script,
    `if [ -z "\${PAVRA_DESKTOP_USER_DATA_DIR:-}" ]; then export PAVRA_DESKTOP_USER_DATA_DIR='/tmp/side-by-side-profile'; fi`,
  );
});

it("writes Pavra display name, version, and build number into macOS bundle plist strings", () => {
  const prodStrings = resolveMacBundleInfoPlistStrings("Electron", false);
  assert.equal(prodStrings.CFBundleDisplayName, PAVRA.name);
  assert.equal(prodStrings.CFBundleName, PAVRA.name);
  assert.equal(prodStrings.CFBundleIdentifier, PAVRA.desktopId);
  assert.equal(prodStrings.CFBundleShortVersionString, PAVRA.version);
  assert.equal(prodStrings.CFBundleVersion, String(PAVRA.build));
  assert.equal(prodStrings.CFBundleExecutable, "Electron");

  const devStrings = resolveMacBundleInfoPlistStrings("Pavra (Dev) Launcher", true);
  assert.equal(devStrings.CFBundleDisplayName, `${PAVRA.name} (Dev)`);
  assert.equal(devStrings.CFBundleName, `${PAVRA.name} (Dev)`);
  assert.isTrue(devStrings.CFBundleIdentifier.startsWith(`${PAVRA.desktopId}.dev.`));
  assert.equal(devStrings.CFBundleShortVersionString, PAVRA.version);
  assert.equal(devStrings.CFBundleVersion, String(PAVRA.build));
  assert.equal(devStrings.CFBundleExecutable, "Pavra (Dev) Launcher");
});

it("cleans up stale Pavra (Beta).app only when building production Pavra.app", () => {
  const runtimeDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pavra-launcher-test-"));
  try {
    const legacyBetaBundle = NodePath.join(runtimeDir, `${PAVRA.name} (Beta).app`);
    const targetBundle = NodePath.join(runtimeDir, `${PAVRA.name}.app`);
    const otherFile = NodePath.join(runtimeDir, "keep.txt");
    NodeFS.mkdirSync(legacyBetaBundle, { recursive: true });
    NodeFS.mkdirSync(targetBundle, { recursive: true });
    NodeFS.writeFileSync(otherFile, "keep");

    assert.isFalse(cleanupLegacyMacBetaBundle(runtimeDir, targetBundle, true));
    assert.isTrue(NodeFS.existsSync(legacyBetaBundle));

    assert.isTrue(cleanupLegacyMacBetaBundle(runtimeDir, targetBundle, false));
    assert.isFalse(NodeFS.existsSync(legacyBetaBundle));
    assert.isTrue(NodeFS.existsSync(targetBundle));
    assert.isTrue(NodeFS.existsSync(otherFile));
  } finally {
    NodeFS.rmSync(runtimeDir, { recursive: true, force: true });
  }
});
