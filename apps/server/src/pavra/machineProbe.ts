// oxlint-disable effecttsgo/node-builtin-import -- Deterministic read-only host probe uses OS syscalls and O_NOFOLLOW file reads with zero shell execution.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";

const MAX_PROJECTS = 32;
const MAX_DISK_ENTRIES = 8;
const MAX_PROVIDERS = 16;
const MAX_MODELS_PER_PROVIDER = 40;
const MAX_GIT_FILE_BYTES = 4096;
const UNSAFE_CHARS = /[\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]+/gu;

export interface MachineProbeDiskEntry {
  readonly label: string;
  readonly availableBytes: number;
  readonly totalBytes: number;
}

export interface MachineProbeProjectEntry {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly branch: string | null;
}

export interface MachineProbeProviderEntry {
  readonly instanceId: string;
  readonly driver: string;
  readonly available: boolean;
  readonly models: readonly string[];
}

export interface MachineProbeResult {
  readonly machineId: string;
  readonly machineName: string;
  readonly role: "coordinator" | "member";
  readonly platform: {
    readonly os: string;
    readonly arch: string;
    readonly release: string;
    readonly hostname: string;
  };
  readonly uptimeSeconds: number;
  readonly cpus: number;
  readonly memory: {
    readonly totalBytes: number;
    readonly freeBytes: number;
  };
  readonly disk: readonly MachineProbeDiskEntry[];
  readonly projects: readonly MachineProbeProjectEntry[];
  readonly providers: readonly MachineProbeProviderEntry[];
}

function sanitizeShortLabel(value: string, maxLen = 80): string {
  return value.replace(UNSAFE_CHARS, "").trim().slice(0, maxLen);
}

async function readSmallRegularFile(filePath: string): Promise<string | null> {
  const handle = await NodeFSP.open(
    filePath,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  ).catch(() => null);
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_GIT_FILE_BYTES) return null;
    return await handle.readFile("utf8");
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/**
 * Strictly read-only Git branch reader that inspects `.git/HEAD` without invoking `git`
 * or spawning any subprocess. Safe against repository hooks and config injection.
 */
export async function readGitBranchReadOnly(workspaceRoot: string): Promise<string | null> {
  const gitEntryPath = NodePath.join(workspaceRoot, ".git");
  const stat = await NodeFSP.lstat(gitEntryPath).catch(() => null);
  if (!stat || stat.isSymbolicLink()) return null;

  let gitDir: string | null = null;
  if (stat.isDirectory()) {
    gitDir = gitEntryPath;
  } else if (stat.isFile() && stat.size <= MAX_GIT_FILE_BYTES) {
    const pointer = await readSmallRegularFile(gitEntryPath);
    const match = pointer?.match(/^gitdir:\s*(.+)$/m);
    const rawTarget = match?.[1]?.trim();
    if (rawTarget) {
      gitDir = NodePath.isAbsolute(rawTarget)
        ? rawTarget
        : NodePath.resolve(workspaceRoot, rawTarget);
    }
  }
  if (!gitDir) return null;

  const headContent = await readSmallRegularFile(NodePath.join(gitDir, "HEAD"));
  if (!headContent) return null;
  const trimmed = headContent.trim();
  if (trimmed.startsWith("ref: refs/heads/")) {
    const branch = sanitizeShortLabel(trimmed.slice("ref: refs/heads/".length), 120);
    return branch || null;
  }
  if (trimmed.startsWith("ref: ")) {
    const refName = sanitizeShortLabel(trimmed.slice("ref: ".length), 120);
    return refName || null;
  }
  if (/^[0-9a-f]{7,64}$/i.test(trimmed)) {
    return `detached@${trimmed.slice(0, 8)}`;
  }
  return null;
}

async function readDiskStat(
  targetPath: string,
  label: string,
): Promise<{ readonly key: string; readonly entry: MachineProbeDiskEntry } | null> {
  if (typeof NodeFSP.statfs !== "function") return null;
  const info = await NodeFSP.statfs(targetPath).catch(() => null);
  if (!info) return null;
  const bsize = Number(info.bsize);
  const blocks = Number(info.blocks);
  const bavail = Number(info.bavail);
  if (
    !Number.isFinite(bsize) ||
    !Number.isFinite(blocks) ||
    !Number.isFinite(bavail) ||
    bsize <= 0
  ) {
    return null;
  }
  const totalBytes = Math.max(0, Math.round(bsize * blocks));
  const availableBytes = Math.max(0, Math.round(bsize * bavail));
  return {
    key: `${totalBytes}:${availableBytes}`,
    entry: {
      label: sanitizeShortLabel(label, 64) || "disk",
      availableBytes,
      totalBytes,
    },
  };
}

export async function collectMachineProbe(input: {
  readonly machineId: string;
  readonly machineName: string;
  readonly role: "coordinator" | "member";
  readonly os: string;
  readonly arch: string;
  readonly authorizedProjects: ReadonlyArray<{
    readonly projectId: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
  }>;
  readonly providers: ReadonlyArray<ServerProvider>;
}): Promise<MachineProbeResult> {
  const projects: MachineProbeProjectEntry[] = [];
  const disk: MachineProbeDiskEntry[] = [];
  const seenDiskKeys = new Set<string>();

  const homeStat = await readDiskStat(NodeOS.homedir(), "home");
  if (homeStat) {
    seenDiskKeys.add(homeStat.key);
    disk.push(homeStat.entry);
  }

  for (const project of input.authorizedProjects.slice(0, MAX_PROJECTS)) {
    const branch = await readGitBranchReadOnly(project.workspaceRoot);
    projects.push({
      projectId: project.projectId,
      title: sanitizeShortLabel(project.title, 120) || project.projectId,
      branch,
    });
    if (disk.length < MAX_DISK_ENTRIES) {
      const stat = await readDiskStat(project.workspaceRoot, project.title);
      if (stat && !seenDiskKeys.has(stat.key)) {
        seenDiskKeys.add(stat.key);
        disk.push(stat.entry);
      }
    }
  }

  const providers: MachineProbeProviderEntry[] = input.providers
    .filter((entry) => entry.enabled)
    .slice(0, MAX_PROVIDERS)
    .map((entry) => ({
      instanceId: entry.instanceId,
      driver: entry.driver,
      available:
        entry.installed && entry.auth.status !== "unauthenticated" && isProviderAvailable(entry),
      models: entry.models.slice(0, MAX_MODELS_PER_PROVIDER).map((model) => model.slug),
    }));

  return {
    machineId: input.machineId,
    machineName: sanitizeShortLabel(input.machineName, 64) || input.machineId.slice(0, 8),
    role: input.role,
    platform: {
      os: input.os,
      arch: input.arch,
      release: sanitizeShortLabel(NodeOS.release(), 64),
      hostname: sanitizeShortLabel(NodeOS.hostname(), 64),
    },
    uptimeSeconds: Math.max(0, Math.floor(NodeOS.uptime())),
    cpus: Math.max(1, NodeOS.cpus().length),
    memory: {
      totalBytes: NodeOS.totalmem(),
      freeBytes: NodeOS.freemem(),
    },
    disk,
    projects,
    providers,
  };
}
