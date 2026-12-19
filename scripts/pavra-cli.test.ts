// oxlint-disable t3code/no-global-process-runtime -- Tests exercise the generated POSIX shell shim directly.
// oxlint-disable effecttsgo/node-builtin-import -- CLI shim tests inspect temp files and execute the generated shell script.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  installPavraCli,
  PAVRA_CLI_MARKER,
  renderPavraCliShim,
  resolveDefaultPavraHome,
  uninstallPavraCli,
} from "./pavra-cli.ts";

const withTempDir = (run: (dir: string) => void) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pavra-cli-shim-"));
  try {
    run(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
};

describe("pavra CLI shim installer", () => {
  it("renders a POSIX shim that strips ambient T3CODE_* variables and respects caller PAVRA_HOME", () => {
    const content = renderPavraCliShim({
      nodePath: "/opt/node/bin/node",
      entryPath: "/srv/pavra/apps/server/dist/bin.mjs",
      shimPath: "/Users/alice/.local/bin/pavra",
      pavraHome: "/Users/alice/work/pavra's home/.pavra-next/mac",
    });

    expect(content).toContain(`# ${PAVRA_CLI_MARKER}`);
    expect(content).toContain(
      "unset T3CODE_HOME T3CODE_PORT T3CODE_HOST T3CODE_MODE T3CODE_LAN T3CODE_CLI_PATH",
    );
    expect(content).toContain("export PAVRA_CLI_PATH='/Users/alice/.local/bin/pavra'");
    expect(content).toContain(`home='/Users/alice/work/pavra'"'"'s home/.pavra-next/mac'`);
    expect(content).toContain('export PAVRA_HOME="${PAVRA_HOME:-$home}"');
    expect(content).toContain('exec "$node" "$entry" "$@"');

    const withoutDefaultHome = renderPavraCliShim({
      nodePath: "/opt/node/bin/node",
      entryPath: "/srv/pavra/apps/server/dist/bin.mjs",
      shimPath: "/Users/alice/.local/bin/pavra",
    });
    expect(withoutDefaultHome).not.toContain("export PAVRA_HOME=");
  });

  it("installs an executable shim that isolates env, forwards arguments, and fails cleanly when entry is removed", () => {
    if (process.platform === "win32") return;
    withTempDir((root) => {
      const binDir = NodePath.join(root, "bin");
      const defaultHome = NodePath.join(root, "profile with space");
      const entryPath = NodePath.join(root, "fake-entry.mjs");
      NodeFS.writeFileSync(
        entryPath,
        [
          "console.log(JSON.stringify({",
          "  argv: process.argv.slice(2),",
          "  pavraHome: process.env.PAVRA_HOME ?? null,",
          "  pavraCliPath: process.env.PAVRA_CLI_PATH ?? null,",
          "  t3Home: process.env.T3CODE_HOME ?? null,",
          "  t3Port: process.env.T3CODE_PORT ?? null,",
          "  t3CliPath: process.env.T3CODE_CLI_PATH ?? null,",
          "}));",
        ].join("\n"),
      );

      const first = installPavraCli({
        binDir,
        nodePath: process.execPath,
        entryPath,
        pavraHome: defaultHome,
      });
      expect(first.updated).toBe(true);
      expect(first.entryExists).toBe(true);
      expect(first.shimPath).toBe(NodePath.join(binDir, "pavra"));

      // Re-installing identical shim is idempotent.
      const second = installPavraCli({
        binDir,
        nodePath: process.execPath,
        entryPath,
        pavraHome: defaultHome,
      });
      expect(second.updated).toBe(false);

      // Default run strips ambient T3CODE_* and supplies default PAVRA_HOME + PAVRA_CLI_PATH.
      const defaultRun = JSON.parse(
        NodeChildProcess.execFileSync(first.shimPath, ["pair", "--local", "arg with spaces"], {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            T3CODE_HOME: "/tmp/t3-foreign",
            T3CODE_PORT: "3773",
            T3CODE_CLI_PATH: "/usr/local/bin/t3",
          },
        }),
      ) as {
        argv: Array<string>;
        pavraHome: string | null;
        pavraCliPath: string | null;
        t3Home: string | null;
        t3Port: string | null;
        t3CliPath: string | null;
      };
      expect(defaultRun).toEqual({
        argv: ["pair", "--local", "arg with spaces"],
        pavraHome: defaultHome,
        pavraCliPath: first.shimPath,
        t3Home: null,
        t3Port: null,
        t3CliPath: null,
      });

      // Caller PAVRA_HOME overrides baked default.
      const overrideHome = NodePath.join(root, "override-home");
      const overrideRun = JSON.parse(
        NodeChildProcess.execFileSync(first.shimPath, ["machine", "show"], {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            PAVRA_HOME: overrideHome,
          },
        }),
      ) as { pavraHome: string | null };
      expect(overrideRun.pavraHome).toBe(overrideHome);

      // Missing entry exits cleanly with 127.
      NodeFS.unlinkSync(entryPath);
      const missingResult = NodeChildProcess.spawnSync(first.shimPath, ["pair"], {
        encoding: "utf8",
        env: { PATH: process.env.PATH },
      });
      expect(missingResult.status).toBe(127);
      expect(missingResult.stderr).toContain("Pavra CLI cannot find");
    });
  });

  it("protects foreign commands from overwrite and removal unless forced", () => {
    withTempDir((root) => {
      const binDir = NodePath.join(root, "bin");
      NodeFS.mkdirSync(binDir, { recursive: true });
      const foreignShim = NodePath.join(binDir, "pavra");
      NodeFS.writeFileSync(foreignShim, "#!/bin/sh\necho foreign\n", { mode: 0o755 });

      expect(() =>
        installPavraCli({
          binDir,
          nodePath: process.execPath,
          entryPath: NodePath.join(root, "bin.mjs"),
        }),
      ).toThrow(/not written by Pavra/i);

      expect(() => uninstallPavraCli({ binDir })).toThrow(/not written by Pavra/i);
      expect(NodeFS.readFileSync(foreignShim, "utf8")).toContain("echo foreign");

      // --force replaces foreign file; subsequent uninstall removes Pavra-managed shim cleanly.
      const forced = installPavraCli({
        binDir,
        nodePath: process.execPath,
        entryPath: NodePath.join(root, "bin.mjs"),
        force: true,
      });
      expect(forced.updated).toBe(true);
      expect(NodeFS.readFileSync(foreignShim, "utf8")).toContain(PAVRA_CLI_MARKER);

      const removed = uninstallPavraCli({ binDir });
      expect(removed.removed).toBe(true);
      expect(NodeFS.existsSync(foreignShim)).toBe(false);
    });
  });

  it("resolves default PAVRA_HOME predictably across platforms", () => {
    expect(
      resolveDefaultPavraHome({
        explicitHome: "~/custom-pavra",
        platform: "linux",
        repoRoot: "/repo",
        homeDir: "/home/alice",
      }),
    ).toBe("/home/alice/custom-pavra");

    expect(
      resolveDefaultPavraHome({
        noDefaultHome: true,
        explicitHome: "/ignored",
        envHome: "/also-ignored",
        platform: "darwin",
        repoRoot: "/repo",
        homeDir: "/Users/alice",
      }),
    ).toBeUndefined();

    expect(
      resolveDefaultPavraHome({
        envHome: "/srv/pavra-profile",
        platform: "darwin",
        repoRoot: "/repo",
        homeDir: "/Users/alice",
      }),
    ).toBe("/srv/pavra-profile");

    expect(
      resolveDefaultPavraHome({
        platform: "darwin",
        repoRoot: "/Users/alice/pavra-t3",
        homeDir: "/Users/alice",
      }),
    ).toBe("/Users/alice/pavra-t3/.pavra-next/mac");

    expect(
      resolveDefaultPavraHome({
        platform: "linux",
        repoRoot: "/srv/pavra-t3",
        homeDir: "/home/alice",
      }),
    ).toBeUndefined();
  });
});
