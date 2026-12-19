// oxlint-disable t3code/no-global-process-runtime -- Standalone Pavra CLI shim installer.
// oxlint-disable effecttsgo/node-builtin-import -- Zero-dependency Node script usable from any checkout or staged runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

export const PAVRA_CLI_MARKER = "Written by Pavra: runs the Pavra CLI.";

const DEFAULT_CLI_NAME = "pavra";
const CLI_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;

const REPO_ROOT = NodeURL.fileURLToPath(new URL("../", import.meta.url));

const shellWord = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;

const assertNoNul = (label: string, value: string): void => {
  if (value.includes("\0")) {
    throw new Error(`${label} cannot contain NUL bytes.`);
  }
};

const expandHomePath = (raw: string, homeDir: string): string => {
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/")) return NodePath.join(homeDir, raw.slice(2));
  return raw;
};

const resolveUserPath = (raw: string, homeDir: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("Path cannot be empty.");
  }
  assertNoNul("Path", trimmed);
  return NodePath.resolve(expandHomePath(trimmed, homeDir));
};

export interface RenderPavraCliShimInput {
  readonly nodePath: string;
  readonly entryPath: string;
  readonly shimPath: string;
  readonly pavraHome?: string | undefined;
}

export function renderPavraCliShim(input: RenderPavraCliShimInput): string {
  for (const [label, value] of [
    ["nodePath", input.nodePath],
    ["entryPath", input.entryPath],
    ["shimPath", input.shimPath],
    ...(input.pavraHome !== undefined ? ([["pavraHome", input.pavraHome]] as const) : []),
  ] as const) {
    assertNoNul(label, value);
    if (!NodePath.isAbsolute(value)) {
      throw new Error(`${label} must be an absolute path.`);
    }
  }

  const lines = [
    "#!/bin/sh",
    `# ${PAVRA_CLI_MARKER}`,
    "unset T3CODE_HOME T3CODE_PORT T3CODE_HOST T3CODE_MODE T3CODE_LAN T3CODE_CLI_PATH",
    `export PAVRA_CLI_PATH=${shellWord(input.shimPath)}`,
  ];

  if (input.pavraHome !== undefined) {
    lines.push(`home=${shellWord(input.pavraHome)}`, 'export PAVRA_HOME="${PAVRA_HOME:-$home}"');
  }

  lines.push(
    `node=${shellWord(input.nodePath)}`,
    `entry=${shellWord(input.entryPath)}`,
    'if [ ! -x "$node" ]; then',
    '  echo "Pavra CLI cannot find its Node runtime at $node. Reinstall with pnpm run pavra:install-cli." >&2',
    "  exit 127",
    "fi",
    'if [ ! -f "$entry" ]; then',
    '  echo "Pavra CLI cannot find $entry. Build apps/server or reinstall with pnpm run pavra:install-cli." >&2',
    "  exit 127",
    "fi",
    'exec "$node" "$entry" "$@"',
    "",
  );
  return lines.join("\n");
}

export function resolveDefaultPavraHome(options: {
  readonly explicitHome?: string | undefined;
  readonly noDefaultHome?: boolean | undefined;
  readonly envHome?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly repoRoot?: string | undefined;
  readonly homeDir?: string | undefined;
}): string | undefined {
  if (options.noDefaultHome) {
    return undefined;
  }
  const homeDir = options.homeDir ?? NodeOS.homedir();
  if (options.explicitHome !== undefined && options.explicitHome.trim().length > 0) {
    return resolveUserPath(options.explicitHome, homeDir);
  }
  if (options.envHome !== undefined && options.envHome.trim().length > 0) {
    return resolveUserPath(options.envHome, homeDir);
  }
  if ((options.platform ?? process.platform) === "darwin") {
    return NodePath.join(options.repoRoot ?? REPO_ROOT, ".pavra-next", "mac");
  }
  return undefined;
}

export interface InstallPavraCliInput {
  readonly binDir: string;
  readonly name?: string | undefined;
  readonly nodePath: string;
  readonly entryPath: string;
  readonly pavraHome?: string | undefined;
  readonly force?: boolean | undefined;
  readonly dryRun?: boolean | undefined;
}

export interface InstallPavraCliResult {
  readonly shimPath: string;
  readonly content: string;
  readonly updated: boolean;
  readonly entryExists: boolean;
}

const validateCliName = (name: string): string => {
  if (!CLI_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid CLI name "${name}". Use lowercase letters, digits, ".", "_", or "-".`);
  }
  return name;
};

export function installPavraCli(input: InstallPavraCliInput): InstallPavraCliResult {
  const name = validateCliName(input.name ?? DEFAULT_CLI_NAME);
  if (!NodePath.isAbsolute(input.binDir)) {
    throw new Error("binDir must be an absolute path.");
  }
  const binDir = NodePath.resolve(input.binDir);
  const shimPath = NodePath.join(binDir, name);
  const content = renderPavraCliShim({
    nodePath: NodePath.resolve(input.nodePath),
    entryPath: NodePath.resolve(input.entryPath),
    shimPath,
    pavraHome: input.pavraHome !== undefined ? NodePath.resolve(input.pavraHome) : undefined,
  });
  const entryExists = NodeFS.existsSync(input.entryPath);

  if (input.dryRun) {
    return { shimPath, content, updated: false, entryExists };
  }

  const existingStat = NodeFS.lstatSync(shimPath, { throwIfNoEntry: false });
  let existingContent: string | undefined;
  if (existingStat !== undefined) {
    if (existingStat.isDirectory()) {
      throw new Error(`Refusing to overwrite directory at ${shimPath}.`);
    }
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      if (!input.force) {
        throw new Error(
          `Refusing to overwrite existing non-Pavra entry at ${shimPath}. Pass --force to replace it.`,
        );
      }
    } else {
      existingContent = NodeFS.readFileSync(shimPath, "utf8");
      if (!existingContent.includes(PAVRA_CLI_MARKER) && !input.force) {
        throw new Error(
          `Refusing to overwrite existing command not written by Pavra at ${shimPath}. Pass --force to replace it.`,
        );
      }
    }
  }

  if (existingContent === content) {
    NodeFS.chmodSync(shimPath, 0o755);
    return { shimPath, content, updated: false, entryExists };
  }

  NodeFS.mkdirSync(binDir, { recursive: true });
  const staging = `${shimPath}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    NodeFS.writeFileSync(staging, content, { mode: 0o755, flag: "wx", flush: true });
    NodeFS.renameSync(staging, shimPath);
  } finally {
    NodeFS.rmSync(staging, { force: true });
  }
  return { shimPath, content, updated: true, entryExists };
}

export function uninstallPavraCli(input: {
  readonly binDir: string;
  readonly name?: string | undefined;
}): { readonly shimPath: string; readonly removed: boolean } {
  const name = validateCliName(input.name ?? DEFAULT_CLI_NAME);
  if (!NodePath.isAbsolute(input.binDir)) {
    throw new Error("binDir must be an absolute path.");
  }
  const shimPath = NodePath.join(NodePath.resolve(input.binDir), name);
  const existingStat = NodeFS.lstatSync(shimPath, { throwIfNoEntry: false });
  if (existingStat === undefined) {
    return { shimPath, removed: false };
  }
  if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
    throw new Error(`Refusing to remove non-Pavra entry at ${shimPath}.`);
  }
  const content = NodeFS.readFileSync(shimPath, "utf8");
  if (!content.includes(PAVRA_CLI_MARKER)) {
    throw new Error(`Refusing to remove command not written by Pavra at ${shimPath}.`);
  }
  NodeFS.unlinkSync(shimPath);
  return { shimPath, removed: true };
}

const isDirOnPath = (dir: string, pathEnv: string | undefined): boolean => {
  if (!pathEnv) return false;
  const target = NodePath.resolve(dir);
  return pathEnv
    .split(NodePath.delimiter)
    .filter((entry) => entry.length > 0)
    .some((entry) => NodePath.resolve(entry) === target);
};

const USAGE = [
  "Usage:",
  "  node scripts/pavra-cli.ts install [--home <dir> | --no-default-home] [--entry <bin.mjs>] [--node <node>] [--bin-dir <dir>] [--name <cmd>] [--force] [--print]",
  "  node scripts/pavra-cli.ts uninstall [--bin-dir <dir>] [--name <cmd>]",
].join("\n");

function main(): void {
  const parsed = NodeUtil.parseArgs({
    allowPositionals: true,
    options: {
      home: { type: "string" },
      "no-default-home": { type: "boolean", default: false },
      entry: { type: "string" },
      node: { type: "string" },
      "bin-dir": { type: "string" },
      name: { type: "string" },
      force: { type: "boolean", default: false },
      print: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  const action = parsed.positionals[0] ?? "install";
  if (parsed.values.help || parsed.positionals.length > 1) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const homeDir = NodeOS.homedir();
  const binDir = parsed.values["bin-dir"]
    ? resolveUserPath(parsed.values["bin-dir"], homeDir)
    : NodePath.join(homeDir, ".local", "bin");
  const name = parsed.values.name ?? DEFAULT_CLI_NAME;

  if (action === "uninstall") {
    const result = uninstallPavraCli({ binDir, name });
    process.stdout.write(
      result.removed
        ? `Removed Pavra CLI shim at ${result.shimPath}.\n`
        : `No Pavra CLI shim found at ${result.shimPath}.\n`,
    );
    return;
  }

  if (action !== "install") {
    throw new Error(`Unknown action "${action}".\n${USAGE}`);
  }

  const nodePath = parsed.values.node
    ? resolveUserPath(parsed.values.node, homeDir)
    : NodePath.resolve(process.execPath);
  const entryPath = parsed.values.entry
    ? resolveUserPath(parsed.values.entry, homeDir)
    : NodePath.join(REPO_ROOT, "apps", "server", "dist", "bin.mjs");
  const pavraHome = resolveDefaultPavraHome({
    explicitHome: parsed.values.home,
    noDefaultHome: parsed.values["no-default-home"],
    envHome: process.env.PAVRA_HOME,
    platform: process.platform,
    repoRoot: REPO_ROOT,
    homeDir,
  });

  const result = installPavraCli({
    binDir,
    name,
    nodePath,
    entryPath,
    pavraHome,
    force: parsed.values.force,
    dryRun: parsed.values.print,
  });

  if (parsed.values.print) {
    process.stdout.write(result.content);
    return;
  }

  const status = result.updated ? "Installed" : "Verified";
  process.stdout.write(`${status} Pavra CLI at ${result.shimPath}\n`);
  if (pavraHome !== undefined) {
    process.stdout.write(`  Default PAVRA_HOME: ${pavraHome}\n`);
  }
  process.stdout.write(`  Server entry:       ${entryPath}\n`);
  if (!result.entryExists) {
    process.stderr.write(
      `Note: ${entryPath} does not exist yet. Build apps/server before running \`${name}\`.\n`,
    );
  }
  if (!isDirOnPath(binDir, process.env.PATH)) {
    process.stdout.write(`Add ${binDir} to PATH to run \`${name}\` from any directory:\n`);
    process.stdout.write(`  export PATH="${binDir}:$PATH"\n`);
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
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
