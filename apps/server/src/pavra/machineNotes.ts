// oxlint-disable effecttsgo/node-builtin-import -- Machine notes use O_NOFOLLOW, mode 0o600, and atomic rename with directory fsync.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { PAVRA_MEMORY_CHARS, PAVRA_MEMORY_LINES } from "@t3tools/contracts";
import {
  AssistantFileError,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";

export const PAVRA_MACHINE_NOTES_FILE = "machine-notes.md";

export interface MachineNotesSnapshot {
  readonly content: string;
  readonly revision: string;
  readonly conflict: boolean;
}

const HEX_64 = /^[a-f0-9]{64}$/;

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
      await ensureLocalDirectory(root);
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
    const before = await read();
    if (expectedRevision !== undefined && expectedRevision !== before.revision) {
      return { ...before, conflict: true };
    }
    await ensureLocalDirectory(root, true);
    if (validated !== before.content) {
      await replacePrivateFile(filePath, validated, { syncDir: true });
    }
    return notesSnapshot(validated);
  }

  return { filePath, read, write };
}
