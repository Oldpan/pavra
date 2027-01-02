// oxlint-disable t3code/no-global-process-runtime -- Standalone, foreground macOS launcher.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { PAVRA } from "../packages/shared/src/pavraIdentity.ts";
import { checkPavraDirectory, checkPavraProfile } from "../packages/shared/src/pavraProfile.ts";
import { installPavraCli } from "./pavra-cli.ts";

const root = NodeURL.fileURLToPath(new URL("../", import.meta.url));
const desktop = NodePath.join(root, "apps/desktop");
const profile = NodePath.join(root, PAVRA.home, "mac");
const home = NodePath.join(profile, "home");
const userData = NodePath.join(home, "Library/Application Support", PAVRA.slug);
const localBin = NodePath.join(root, "node_modules/.bin");
const vp = NodePath.join(localBin, "vp");

const COMMIT_HASH_PATTERN = /^[0-9a-f]{7,40}$/i;

export function resolveMacAppBundleContents(desktopDir) {
  return NodePath.join(desktopDir, ".electron-runtime", `${PAVRA.name}.app`, "Contents");
}

export function resolveRepoCommitHash(repoRoot, env = process.env) {
  try {
    const output = NodeChildProcess.execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return COMMIT_HASH_PATTERN.test(output) ? output.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

function main() {
  const build = process.argv[2] === "--prepare";

  if (NodeOS.platform() !== "darwin" || process.argv.length > (build ? 3 : 2)) {
    throw new Error("Use node scripts/pavra-mac.mjs [--prepare] on macOS.");
  }
  for (const dir of [
    NodePath.dirname(profile),
    profile,
    home,
    userData,
    NodePath.join(profile, "tmp"),
    NodePath.join(desktop, ".electron-runtime"),
  ]) {
    checkPavraDirectory(dir);
  }
  checkPavraProfile(profile, true);
  for (const dir of [userData, NodePath.join(profile, "tmp")]) {
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // No inherited endpoint, login shell, proxy, provider key, launch agent, or installed CLI.
  const env = {
    HOME: home,
    TMPDIR: NodePath.join(profile, "tmp") + "/",
    PATH: [
      NodePath.dirname(process.execPath),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ].join(":"),
    SHELL: "/bin/zsh",
    LANG: process.env.LANG ?? "en_US.UTF-8",
    PAVRA_HOME: profile,
    PAVRA_PROFILE_SAFE_STORAGE: "1",
    PAVRA_SKIP_PROTOCOL_REGISTRATION: "1",
    PAVRA_HOST: "127.0.0.1",
    PAVRA_NO_BROWSER: "1",
    VP_TELEMETRY_DISABLED: "1",
    DO_NOT_TRACK: "1",
  };
  const commitHash = resolveRepoCommitHash(root, env);
  if (commitHash !== undefined) {
    env.PAVRA_COMMIT_HASH = commitHash;
  }

  if (build) {
    const run = (cwd, command, args) =>
      NodeChildProcess.execFileSync(command, args, {
        cwd: NodePath.join(root, cwd),
        env: { ...env, PATH: localBin + ":" + env.PATH },
        stdio: "inherit",
      });
    run("apps/server", vp, ["pack"]);
    run("apps/web", vp, ["build"]);
    NodeFS.cpSync(
      NodePath.join(root, "apps/web/dist"),
      NodePath.join(root, "apps/server/dist/client"),
      { recursive: true },
    );
    run("apps/desktop", process.execPath, ["scripts/build-preview-annotation-css.mjs"]);
    run("apps/desktop", vp, ["pack"]);
    run("apps/desktop", process.execPath, [
      "--input-type=module",
      "-e",
      'import { resolveElectronLaunchCommand } from "./scripts/electron-launcher.mjs"; resolveElectronLaunchCommand();',
    ]);
  }
  const contents = resolveMacAppBundleContents(desktop);
  const executable = NodePath.join(contents, "MacOS/Electron");
  for (const file of [
    executable,
    NodePath.join(desktop, "dist-electron/boot.cjs"),
    NodePath.join(root, "apps/server/dist/bin.mjs"),
    NodePath.join(root, "apps/server/dist/client/index.html"),
  ]) {
    if (!NodeFS.existsSync(file))
      throw new Error("Run node scripts/pavra-mac.mjs --prepare first.");
  }
  const identifier = NodeChildProcess.execFileSync(
    "/usr/bin/plutil",
    ["-extract", "CFBundleIdentifier", "raw", NodePath.join(contents, "Info.plist")],
    { env, encoding: "utf8" },
  ).trim();
  if (identifier !== PAVRA.desktopId) throw new Error("Refusing to run a different desktop app.");
  if (build) {
    if (process.env.PAVRA_SKIP_CLI_INSTALL !== "1") {
      try {
        const cliResult = installPavraCli({
          binDir: NodePath.join(NodeOS.homedir(), ".local", "bin"),
          nodePath: process.execPath,
          entryPath: NodePath.join(root, "apps/server/dist/bin.mjs"),
          pavraHome: profile,
        });
        console.log(`Pavra CLI ready at ${cliResult.shimPath}`);
      } catch (error) {
        console.warn(
          `Warning: could not update Pavra CLI shim: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    console.log("Pavra is ready. Run node scripts/pavra-mac.mjs to open it.");
  } else {
    // Leave the port unset so DesktopApp checks availability before selecting the backend port.
    const child = NodeChildProcess.spawn(executable, [`--user-data-dir=${userData}`, desktop], {
      cwd: home,
      env,
      stdio: "inherit",
    });
    child.on("error", (error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
    child.on("exit", (code) => {
      process.exitCode = code ?? 1;
    });
  }
}

const isDirectExecution = (() => {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return (
      NodeFS.realpathSync(invoked) === NodeFS.realpathSync(NodeURL.fileURLToPath(import.meta.url))
    );
  } catch {
    return NodePath.resolve(invoked) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));
  }
})();

if (isDirectExecution) {
  main();
}
