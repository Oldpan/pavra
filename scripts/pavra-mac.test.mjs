import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { describe, expect, it } from "vite-plus/test";

import { resolveMacAppBundleContents, resolveRepoCommitHash } from "./pavra-mac.mjs";

const repoRoot = NodeURL.fileURLToPath(new URL("../", import.meta.url));

describe("scripts/pavra-mac.mjs", () => {
  it("targets Pavra.app without the legacy Beta suffix", () => {
    const contents = resolveMacAppBundleContents("/repo/apps/desktop");
    expect(contents).toBe(
      NodePath.join("/repo/apps/desktop", ".electron-runtime", `${PAVRA.name}.app`, "Contents"),
    );
    expect(contents).not.toContain("(Beta)");
  });

  it("resolves a 12-character repo commit hash and returns undefined outside git", () => {
    const commitHash = resolveRepoCommitHash(repoRoot);
    expect(commitHash).toMatch(/^[0-9a-f]{12}$/);

    const nonGitDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pavra-mac-nongit-"));
    try {
      expect(resolveRepoCommitHash(nonGitDir)).toBeUndefined();
    } finally {
      NodeFS.rmSync(nonGitDir, { recursive: true, force: true });
    }
  });
});
