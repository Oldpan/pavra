// oxlint-disable effecttsgo/node-builtin-import -- Creates temporary fixture directories and symlinks to verify read-only host probes.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { afterEach, describe, expect, it } from "@effect/vitest";

import { collectMachineProbe, readGitBranchReadOnly } from "./machineProbe.ts";

describe("machineProbe", () => {
  const dirs: string[] = [];

  async function makeTempDir() {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-machine-probe-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("reads branches from regular .git dirs, worktree .git files, and detached HEAD while rejecting symlinks", async () => {
    const base = await makeTempDir();

    const regular = NodePath.join(base, "regular");
    await NodeFSP.mkdir(NodePath.join(regular, ".git"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(regular, ".git", "HEAD"),
      "ref: refs/heads/pavra/main\n",
      "utf8",
    );
    expect(await readGitBranchReadOnly(regular)).toBe("pavra/main");

    const realGitDir = NodePath.join(base, "real-git-dir");
    await NodeFSP.mkdir(realGitDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(realGitDir, "HEAD"),
      "ref: refs/heads/feat/direct-workers\n",
      "utf8",
    );
    const worktree = NodePath.join(base, "worktree");
    await NodeFSP.mkdir(worktree, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(worktree, ".git"), `gitdir: ${realGitDir}\n`, "utf8");
    expect(await readGitBranchReadOnly(worktree)).toBe("feat/direct-workers");

    const detached = NodePath.join(base, "detached");
    await NodeFSP.mkdir(NodePath.join(detached, ".git"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(detached, ".git", "HEAD"),
      "32cb1510b285834d9055f52e2188e6a2c65dbd41\n",
      "utf8",
    );
    expect(await readGitBranchReadOnly(detached)).toBe("detached@32cb1510");

    const symlinkRepo = NodePath.join(base, "symlink-repo");
    await NodeFSP.mkdir(symlinkRepo, { recursive: true });
    await NodeFSP.symlink(NodePath.join(regular, ".git"), NodePath.join(symlinkRepo, ".git"));
    expect(await readGitBranchReadOnly(symlinkRepo)).toBeNull();
  });

  it("collects bounded host facts without leaking environment secrets", async () => {
    const base = await makeTempDir();
    const repo = NodePath.join(base, "app");
    await NodeFSP.mkdir(NodePath.join(repo, ".git"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

    const providers: ServerProvider[] = [
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-20T00:00:00.000Z",
        models: [
          {
            slug: "gpt-5.4",
            name: "GPT-5.4",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      },
      {
        instanceId: ProviderInstanceId.make("disabled-one"),
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: false,
        installed: false,
        version: null,
        status: "disabled",
        auth: { status: "unauthenticated" },
        checkedAt: "2026-12-20T00:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      },
    ];

    const result = await collectMachineProbe({
      machineId: "a".repeat(64),
      machineName: "Spark",
      role: "coordinator",
      os: "linux",
      arch: "arm64",
      authorizedProjects: [
        {
          projectId: ProjectId.make("proj-1"),
          title: "Pavra",
          workspaceRoot: repo,
        },
      ],
      providers,
    });

    expect(result.machineName).toBe("Spark");
    expect(result.role).toBe("coordinator");
    expect(result.platform.os).toBe("linux");
    expect(result.platform.arch).toBe("arm64");
    expect(result.cpus).toBeGreaterThanOrEqual(1);
    expect(result.memory.totalBytes).toBeGreaterThan(0);
    expect(result.projects).toEqual([
      {
        projectId: ProjectId.make("proj-1"),
        title: "Pavra",
        branch: "main",
      },
    ]);
    expect(result.providers).toEqual([
      {
        instanceId: "codex",
        driver: "codex",
        available: true,
        models: ["gpt-5.4"],
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("API_KEY");
  });
});
