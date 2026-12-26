// oxlint-disable effecttsgo/node-builtin-import -- Machine notes use O_NOFOLLOW, mode 0o600, and atomic rename with directory fsync.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { PAVRA_MEMORY_CHARS, PAVRA_MEMORY_LINES } from "@t3tools/contracts/pavraAssistant";
import {
  AssistantFileError,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";

export const PAVRA_MACHINE_NOTES_FILE = "machine-notes.md";
export const EMPTY_MACHINE_NOTES_REVISION = NodeCrypto.createHash("sha256")
  .update("")
  .digest("hex");

export interface MachineNotesSnapshot {
  readonly content: string;
  readonly revision: string;
  readonly conflict: boolean;
}

const HEX_64 = /^[a-f0-9]{64}$/;
const MAX_RECOVERY_READ_BYTES = 1024 * 1024;

function validateMachineNotes(content: string): string {
  if (
    content.length > PAVRA_MEMORY_CHARS ||
    content.trimEnd().split(/\r\n?|\n/).length > PAVRA_MEMORY_LINES
  ) {
    throw new AssistantFileError({
      message: `Machine notes exceed the limit of ${PAVRA_MEMORY_LINES} lines or ${PAVRA_MEMORY_CHARS.toLocaleString()} characters.`,
    });
  }
  return content;
}

function hashNotes(content: string): string {
  return NodeCrypto.createHash("sha256").update(content).digest("hex");
}

function notesSnapshot(content: string, conflict = false): MachineNotesSnapshot {
  return {
    content,
    revision: hashNotes(content),
    conflict,
  };
}

/**
 * Pure-data per-machine notes (`userdata/pavra/machine-notes.md`).
 * Stores host-specific paths, proxy ports, repo aliases, preferences, and troubleshooting notes.
 * Never stores credentials, dreaming state, briefings, or goals.
 */
export function machineNotesStore(stateDir: string) {
  const root = NodePath.join(stateDir, "pavra");
  const filePath = NodePath.join(root, PAVRA_MACHINE_NOTES_FILE);

  async function read(): Promise<MachineNotesSnapshot> {
    try {
      await ensureLocalDirectory(root, false, { privateMode: true });
      const raw = await readPrivateFile(filePath, {
        maxBytes: PAVRA_MEMORY_CHARS * 4,
        privateMode: true,
      });
      return notesSnapshot(validateMachineNotes(raw));
    } catch (cause) {
      if (isMissingFileError(cause)) {
        return notesSnapshot("");
      }
      throw cause;
    }
  }

  async function write(content: string, expectedRevision?: string): Promise<MachineNotesSnapshot> {
    const validated = validateMachineNotes(content);
    if (expectedRevision !== undefined && !HEX_64.test(expectedRevision)) {
      throw new AssistantFileError({ message: "Invalid machine notes revision." });
    }
    await ensureLocalDirectory(root, true, { privateMode: true });

    // Inspect target via lstat + O_NOFOLLOW without choking on a pre-existing oversized or
    // bad-mode regular file owned by this user so explicit writes can recover cleanly.
    let existingStat: NodeFS.Stats | null = null;
    try {
      existingStat = await NodeFSP.lstat(filePath);
    } catch (cause) {
      if (!isMissingFileError(cause)) throw cause;
    }

    if (existingStat === null) {
      if (expectedRevision !== undefined && expectedRevision !== EMPTY_MACHINE_NOTES_REVISION) {
        return notesSnapshot("", true);
      }
      if (validated.length > 0) {
        await replacePrivateFile(filePath, validated, { syncDir: true });
      }
      return notesSnapshot(validated);
    }

    if (
      existingStat.isSymbolicLink() ||
      !existingStat.isFile() ||
      existingStat.nlink !== 1 ||
      (process.getuid !== undefined && existingStat.uid !== process.getuid())
    ) {
      throw new AssistantFileError({
        message: "Machine notes must be a regular file owned by this user.",
      });
    }

    const modeOk = process.getuid === undefined || (existingStat.mode & 0o077) === 0;
    const handle = await NodeFSP.open(
      filePath,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    let currentRaw: string | null = null;
    let currentRevision: string | null = null;
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        (process.getuid !== undefined && info.uid !== process.getuid())
      ) {
        throw new AssistantFileError({
          message: "Machine notes must be a regular file owned by this user.",
        });
      }
      if (info.size <= MAX_RECOVERY_READ_BYTES) {
        currentRaw = await handle.readFile("utf8");
        currentRevision = hashNotes(currentRaw);
      }
    } finally {
      await handle.close();
    }

    if (expectedRevision !== undefined) {
      if (currentRevision === null || expectedRevision !== currentRevision) {
        const safeConflictContent =
          currentRaw !== null &&
          currentRaw.length <= PAVRA_MEMORY_CHARS &&
          currentRaw.trimEnd().split(/\r\n?|\n/).length <= PAVRA_MEMORY_LINES
            ? currentRaw
            : "";
        return {
          content: safeConflictContent,
          revision: currentRevision ?? EMPTY_MACHINE_NOTES_REVISION,
          conflict: true,
        };
      }
    }

    if (!modeOk || currentRaw !== validated) {
      await replacePrivateFile(filePath, validated, { syncDir: true });
    }
    return notesSnapshot(validated);
  }

  return { filePath, read, write };
}
