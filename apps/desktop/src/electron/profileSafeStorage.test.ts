// oxlint-disable effecttsgo/node-builtin-import -- Tests verify key file permissions, symlinks, and profile isolation.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { createProfileSafeStorage } from "./profileSafeStorage.ts";

const withTempDir = (run: (dir: string) => void) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pavra-safe-storage-"));
  try {
    run(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
};

const makeOwnedProfile = (root: string, name = "profile"): string => {
  const home = NodePath.join(root, name);
  NodeFS.mkdirSync(NodePath.join(home, ".pavra-profile-v1"), { recursive: true, mode: 0o700 });
  return home;
};

describe("profileSafeStorage", () => {
  it("encrypts and decrypts UTF-8 payloads with an owner-only key file that persists across instances", () => {
    withTempDir((root) => {
      const home = makeOwnedProfile(root);
      const first = createProfileSafeStorage(home);
      expect(first.isEncryptionAvailable()).toBe(true);

      const plaintext = JSON.stringify({
        environments: [{ id: "spark", label: "Spark 协调机", token: "secret-123" }],
      });
      const encryptedA = first.encryptString(plaintext);
      const encryptedB = first.encryptString(plaintext);
      expect(Buffer.from(encryptedA).equals(Buffer.from(encryptedB))).toBe(false);
      expect(first.decryptString(encryptedA)).toBe(plaintext);

      const keyPath = NodePath.join(home, "userdata", "secrets", "desktop-safe-storage-key.bin");
      const stat = NodeFS.lstatSync(keyPath);
      expect(stat.isFile()).toBe(true);
      expect(stat.size).toBe(32);
      if (process.getuid !== undefined) {
        expect(stat.mode & 0o077).toBe(0);
      }

      const second = createProfileSafeStorage(home);
      expect(second.isEncryptionAvailable()).toBe(true);
      expect(second.decryptString(encryptedA)).toBe(plaintext);
      expect(second.decryptString(encryptedB)).toBe(plaintext);
    });
  });

  it("rejects tampered ciphertexts and foreign formats", () => {
    withTempDir((root) => {
      const home = makeOwnedProfile(root);
      const storage = createProfileSafeStorage(home);
      const encrypted = Uint8Array.from(storage.encryptString("hello-pavra"));
      encrypted[encrypted.length - 1] = (encrypted[encrypted.length - 1] ?? 0) ^ 0xff;
      expect(() => storage.decryptString(encrypted)).toThrow();
      expect(() => storage.decryptString(Buffer.from("v10not-pavra-ciphertext"))).toThrow();
    });
  });

  it("fails closed on unmarked foreign profiles, insecure permissions, and symlinked key files", () => {
    withTempDir((root) => {
      const foreign = NodePath.join(root, "foreign");
      NodeFS.mkdirSync(NodePath.join(foreign, "userdata"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(foreign, "userdata", "settings.json"), "{}\n");
      const foreignStorage = createProfileSafeStorage(foreign);
      expect(foreignStorage.isEncryptionAvailable()).toBe(false);
      expect(() => foreignStorage.encryptString("nope")).toThrow();

      if (process.getuid !== undefined) {
        const home = makeOwnedProfile(root, "bad-perms");
        const storage = createProfileSafeStorage(home);
        storage.encryptString("seed");
        const keyPath = NodePath.join(home, "userdata", "secrets", "desktop-safe-storage-key.bin");
        NodeFS.chmodSync(keyPath, 0o644);
        expect(storage.isEncryptionAvailable()).toBe(false);
        expect(() => storage.encryptString("nope")).toThrow();

        const symlinkHome = makeOwnedProfile(root, "symlink-key");
        const secretsDir = NodePath.join(symlinkHome, "userdata", "secrets");
        NodeFS.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
        const target = NodePath.join(root, "external.bin");
        NodeFS.writeFileSync(target, Buffer.alloc(32, 7), { mode: 0o600 });
        NodeFS.symlinkSync(target, NodePath.join(secretsDir, "desktop-safe-storage-key.bin"));
        const symlinkStorage = createProfileSafeStorage(symlinkHome);
        expect(symlinkStorage.isEncryptionAvailable()).toBe(false);
        expect(() => symlinkStorage.encryptString("nope")).toThrow();
      }
    });
  });
});
