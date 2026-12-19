// oxlint-disable effecttsgo/node-builtin-import -- Profile-scoped AES-256-GCM key file requires O_NOFOLLOW and strict mode checks.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { checkPavraDirectory, checkPavraProfile } from "@t3tools/shared/pavraProfile";

const MAGIC = Buffer.from("PVSS1", "ascii");
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_FILENAME = "desktop-safe-storage-key.bin";

const isEnoent = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

const isEexist = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "EEXIST";

const readValidatedKey = (keyPath: string): Buffer => {
  const fd = NodeFS.openSync(
    keyPath,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const info = NodeFS.fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size !== KEY_BYTES ||
      (process.getuid !== undefined && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
    ) {
      throw new Error("Insecure Pavra desktop safe-storage key file.");
    }
    const key = NodeFS.readFileSync(fd);
    if (key.byteLength !== KEY_BYTES) {
      throw new Error("Invalid Pavra desktop safe-storage key length.");
    }
    return key;
  } finally {
    NodeFS.closeSync(fd);
  }
};

export interface ProfileSafeStorageBackend {
  readonly isEncryptionAvailable: () => boolean;
  readonly encryptString: (value: string) => Uint8Array;
  readonly decryptString: (value: Uint8Array) => string;
}

/**
 * Isolated AES-256-GCM safe storage for Pavra's sandboxed source launcher, where HOME is redirected
 * into the profile directory so macOS Keychain has no user login keychain.
 */
export function createProfileSafeStorage(pavraHome: string): ProfileSafeStorageBackend {
  if (!pavraHome || !NodePath.isAbsolute(pavraHome)) {
    throw new Error("PAVRA_HOME must be an absolute path for profile safe storage.");
  }
  const home = NodePath.resolve(pavraHome);
  const secretsDir = NodePath.join(home, "userdata", "secrets");
  const keyPath = NodePath.join(secretsDir, KEY_FILENAME);

  const ensureProfilePaths = (): void => {
    checkPavraProfile(home, false);
    checkPavraDirectory(secretsDir);
  };

  const loadOrCreateKey = (): Buffer => {
    ensureProfilePaths();
    try {
      return readValidatedKey(keyPath);
    } catch (error) {
      if (!isEnoent(error)) {
        throw error;
      }
    }
    NodeFS.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    const freshKey = NodeCrypto.randomBytes(KEY_BYTES);
    try {
      NodeFS.writeFileSync(keyPath, freshKey, { mode: 0o600, flag: "wx", flush: true });
      return readValidatedKey(keyPath);
    } catch (error) {
      if (isEexist(error)) {
        return readValidatedKey(keyPath);
      }
      throw error;
    }
  };

  return {
    isEncryptionAvailable: () => {
      try {
        ensureProfilePaths();
        if (NodeFS.lstatSync(keyPath, { throwIfNoEntry: false }) !== undefined) {
          readValidatedKey(keyPath);
        }
        return true;
      } catch {
        return false;
      }
    },
    encryptString: (value: string) => {
      const key = loadOrCreateKey();
      const iv = NodeCrypto.randomBytes(IV_BYTES);
      const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(MAGIC);
      const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([MAGIC, iv, tag, ciphertext]);
    },
    decryptString: (value: Uint8Array) => {
      const payload = Buffer.from(value);
      if (
        payload.byteLength < MAGIC.byteLength + IV_BYTES + TAG_BYTES ||
        !payload.subarray(0, MAGIC.byteLength).equals(MAGIC)
      ) {
        throw new Error("Unsupported or truncated Pavra safe-storage payload.");
      }
      ensureProfilePaths();
      const key = readValidatedKey(keyPath);
      const ivStart = MAGIC.byteLength;
      const tagStart = ivStart + IV_BYTES;
      const dataStart = tagStart + TAG_BYTES;
      const iv = payload.subarray(ivStart, tagStart);
      const tag = payload.subarray(tagStart, dataStart);
      const ciphertext = payload.subarray(dataStart);
      const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(MAGIC);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    },
  };
}
