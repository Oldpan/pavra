// oxlint-disable effecttsgo/node-builtin-import -- Verifies 0o600 permissions, O_NOFOLLOW symlink rejection, and atomic writes directly on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { PAVRA_MEMORY_CHARS, PAVRA_MEMORY_LINES } from "@t3tools/contracts/pavraAssistant";
import { afterEach, describe, expect, it } from "@effect/vitest";

import { machineNotesStore, PAVRA_MACHINE_NOTES_FILE } from "./machineNotes.ts";

describe("machineNotesStore", () => {
  const dirs: string[] = [];

  async function makeStateDir() {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-machine-notes-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("reads empty notes when absent and persists atomic 0o600 notes with SHA-256 revisions", async () => {
    const stateDir = await makeStateDir();
    const store = machineNotesStore(stateDir);
    expect(store.filePath).toBe(NodePath.join(stateDir, "pavra", PAVRA_MACHINE_NOTES_FILE));

    const initial = await store.read();
    expect(initial.content).toBe("");
    expect(initial.conflict).toBe(false);
    expect(initial.revision).toMatch(/^[a-f0-9]{64}$/);

    const saved = await store.write("# Mac\n- proxy: http://127.0.0.1:7897\n", initial.revision);
    expect(saved.conflict).toBe(false);
    expect(saved.content).toContain("7897");
    expect(saved.revision).not.toBe(initial.revision);

    const stat = await NodeFSP.lstat(store.filePath);
    expect(stat.isFile()).toBe(true);
    if (NodePath.sep === "/") {
      expect(stat.mode & 0o777).toBe(0o600);
    }

    const reread = await store.read();
    expect(reread).toEqual(saved);
  });

  it("returns conflict snapshot without overwriting when expectedRevision is stale", async () => {
    const stateDir = await makeStateDir();
    const store = machineNotesStore(stateDir);
    const v0 = await store.read();
    const v1 = await store.write("line 1", v0.revision);
    const v2 = await store.write("line 1\nline 2", v1.revision);

    const stale = await store.write("stale overwrite", v1.revision);
    expect(stale.conflict).toBe(true);
    expect(stale.content).toBe("line 1\nline 2");
    expect(stale.revision).toBe(v2.revision);

    const after = await store.read();
    expect(after.content).toBe("line 1\nline 2");
  });

  it("rejects line limits, character limits, invalid revisions, and symlinks (O_NOFOLLOW)", async () => {
    const stateDir = await makeStateDir();
    const store = machineNotesStore(stateDir);

    const tooManyLines = Array.from({ length: PAVRA_MEMORY_LINES + 1 }, (_, i) => `l${i}`).join(
      "\n",
    );
    await expect(store.write(tooManyLines)).rejects.toThrow(/200 lines/);

    const tooManyChars = "x".repeat(PAVRA_MEMORY_CHARS + 1);
    await expect(store.write(tooManyChars)).rejects.toThrow(/16,000|exceed/);

    await expect(store.write("ok", "not-a-sha256")).rejects.toThrow(/Invalid machine notes/);

    const outside = NodePath.join(stateDir, "outside.txt");
    await NodeFSP.writeFile(outside, "secret", "utf8");
    await NodeFSP.mkdir(NodePath.dirname(store.filePath), { recursive: true, mode: 0o700 });
    await NodeFSP.symlink(outside, store.filePath);

    await expect(store.read()).rejects.toThrow();
    await expect(store.write("attempt")).rejects.toThrow();
  });

  it("allows owner write recovery on pre-existing bad-mode or oversized regular files while rejecting hardlinks and directories", async () => {
    const stateDir = await makeStateDir();
    const store = machineNotesStore(stateDir);
    await NodeFSP.mkdir(NodePath.dirname(store.filePath), { recursive: true, mode: 0o700 });

    // Pre-existing regular file with loose permissions and oversized contents.
    await NodeFSP.writeFile(store.filePath, "y".repeat(PAVRA_MEMORY_CHARS + 500), { mode: 0o644 });
    if (NodePath.sep === "/") {
      await NodeFSP.chmod(store.filePath, 0o644);
    }

    // Read still rejects the unsafe/oversized file, while explicit owner write recovers cleanly to 0o600.
    await expect(store.read()).rejects.toThrow();
    const recovered = await store.write("# Recovered\n- host: ok\n");
    expect(recovered.conflict).toBe(false);
    expect(recovered.content).toBe("# Recovered\n- host: ok\n");
    const recoveredStat = await NodeFSP.lstat(store.filePath);
    if (NodePath.sep === "/") {
      expect(recoveredStat.mode & 0o777).toBe(0o600);
    }
    expect(await store.read()).toEqual(recovered);

    // Hardlinks remain rejected on both read and write.
    const hardlinkAlias = NodePath.join(stateDir, "hardlink-alias.md");
    await NodeFSP.link(store.filePath, hardlinkAlias);
    await expect(store.read()).rejects.toThrow();
    await expect(store.write("should fail")).rejects.toThrow();
    await NodeFSP.unlink(hardlinkAlias);

    // Directories at target path remain rejected.
    await NodeFSP.unlink(store.filePath);
    await NodeFSP.mkdir(store.filePath, { mode: 0o700 });
    await expect(store.read()).rejects.toThrow();
    await expect(store.write("should fail")).rejects.toThrow();
  });
});
