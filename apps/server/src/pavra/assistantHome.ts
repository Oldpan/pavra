// oxlint-disable effecttsgo/node-builtin-import -- The memory file is also edited by agents. Open the actual file with O_NOFOLLOW.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_ASSISTANT_PROJECT_PREFIX,
  PAVRA_ASSISTANT_THREAD_PREFIX,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  PAVRA_WORKER_PROJECT_PREFIX,
  PAVRA_WORKER_THREAD_PREFIX,
  PAVRA_MEMORY_CHARS,
  PAVRA_MEMORY_LINES,
} from "@t3tools/contracts/pavraAssistant";
import { PAVRA_SIDE_CHAT_PREFIX } from "@t3tools/contracts/pavraWorkspace";
import { withStateDirRevocationWrite } from "./memoryWriteCoordinator.ts";

const Binding = Schema.Struct({
  version: Schema.Literal(1),
  launched: Schema.Boolean,
  id: Schema.String.check(Schema.isUUID()),
  projectId: ProjectId,
  threadId: ThreadId,
});
export type Binding = typeof Binding.Type;
const parseBinding = Schema.decodeUnknownSync(Schema.fromJsonString(Binding));

export class AssistantFileError extends Schema.TaggedError<AssistantFileError>()(
  "AssistantFileError",
  { message: Schema.String },
) {}
export const isAssistantFileError = Schema.is(AssistantFileError);

const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));

export function isMissingFileError(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "ENOENT";
}

function validateMemory(content: string): string {
  if (
    content.length > PAVRA_MEMORY_CHARS ||
    content.trimEnd().split(/\r\n?|\n/).length > PAVRA_MEMORY_LINES
  ) {
    throw new AssistantFileError({
      message:
        "Memory exceeds the limit of 200 lines or 16,000 characters. Move details into notes/.",
    });
  }
  return content;
}

export async function ensureLocalDirectory(
  path: string,
  create = false,
  options?: { readonly privateMode?: boolean },
): Promise<void> {
  if (create) await NodeFSP.mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await NodeFSP.lstat(path);
  if (!stat.isDirectory())
    throw new AssistantFileError({
      message: "The assistant home must be a local directory, not a link.",
    });
  if (
    options?.privateMode === true &&
    process.getuid !== undefined &&
    (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)
  ) {
    throw new AssistantFileError({
      message: "The directory must be owner-only (mode 0700).",
    });
  }
}

export async function readPrivateFile(
  path: string,
  options?: { readonly maxBytes?: number; readonly privateMode?: boolean },
): Promise<string> {
  const maxBytes = options?.maxBytes ?? PAVRA_MEMORY_CHARS * 4;
  const file = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > maxBytes ||
      (options?.privateMode === true &&
        process.getuid !== undefined &&
        (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
    ) {
      throw new AssistantFileError({
        message: "The assistant file must be a small, private file within its home.",
      });
    }
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

// Same-directory rename replaces a link rather than writing through its target.
export async function replacePrivateFile(
  path: string,
  contents: string,
  options?: { readonly syncDir?: boolean },
): Promise<void> {
  const temporary = path + "." + NodeCrypto.randomUUID() + ".tmp";
  try {
    await NodeFSP.writeFile(temporary, contents, { mode: 0o600, flag: "wx", flush: true });
    await NodeFSP.rename(temporary, path);
    if (options?.syncDir && process.getuid !== undefined) {
      const dir = await NodeFSP.open(
        NodePath.dirname(path),
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY,
      );
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    }
  } finally {
    await NodeFSP.rm(temporary, { force: true });
  }
}

export function workspacePaths(stateDir: string, bindingId: string) {
  if (!isUuid(bindingId)) {
    throw new AssistantFileError({ message: "Invalid assistant binding identifier." });
  }
  const root = NodePath.join(stateDir, "pavra");
  const directory = NodePath.join(root, "workspaces");
  const file = NodePath.join(directory, `${bindingId}.json`);
  return { root, directory, file };
}

export function sideChatProjectId(binding: Pick<Binding, "id">, threadId: ThreadId) {
  return ProjectId.make(
    PAVRA_ASSISTANT_PROJECT_PREFIX +
      "side-" +
      binding.id +
      "-" +
      threadId.slice(PAVRA_SIDE_CHAT_PREFIX.length),
  );
}

const sideChatHomeLocks = new Map<string, Promise<void>>();

async function withSideChatOwnerLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = sideChatHomeLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  sideChatHomeLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (sideChatHomeLocks.get(key) === chained) {
      sideChatHomeLocks.delete(key);
    }
  }
}

export async function sideChatHome(
  stateDir: string,
  binding: Pick<Binding, "id">,
  threadId: ThreadId,
  create = false,
) {
  const id = threadId.slice(PAVRA_SIDE_CHAT_PREFIX.length);
  if (!threadId.startsWith(PAVRA_SIDE_CHAT_PREFIX) || !isUuid(id) || !isUuid(binding.id)) {
    throw new AssistantFileError({ message: "Invalid side chat identifier." });
  }
  const root = NodePath.join(stateDir, "pavra");
  const chats = NodePath.join(root, "side-chats");
  const owner = NodePath.join(chats, binding.id);

  return withSideChatOwnerLock(owner, async () => {
    const legacyDirectory = NodePath.join(owner, id);
    const isolatedSuffix = NodeCrypto.createHash("sha256")
      .update(threadId)
      .digest("hex")
      .slice(0, 12);
    const isolatedDirectory = NodePath.join(owner, `${id}-${isolatedSuffix}`);

    // 1. If an isolated collision-proof directory already exists for this exact threadId, keep using it.
    let useIsolated = false;
    try {
      const isoStat = await NodeFSP.lstat(isolatedDirectory);
      if (isoStat.isDirectory()) {
        useIsolated = true;
      }
    } catch (cause) {
      if (!isMissingFileError(cause)) throw cause;
    }

    // 2. Check existing directory entries under `owner` for a case-colliding sibling with different casing.
    let exactLegacyExists = false;
    if (!useIsolated) {
      try {
        const entries = await NodeFSP.readdir(owner, { encoding: "utf8" });
        const lowerId = id.toLowerCase();
        for (const entry of entries) {
          if (entry === id) {
            exactLegacyExists = true;
          } else if (entry.toLowerCase() === lowerId) {
            useIsolated = true;
          }
        }
      } catch (cause) {
        if (!isMissingFileError(cause)) throw cause;
      }
    }

    // 3. Also inspect registered workspace chats (best-effort) so if two legacy case variants exist
    // in `workspaces/<bindingId>.json`, any later sibling deterministically gets its own isolated
    // directory even if called before the first sibling creates its directory.
    if (!useIsolated && !exactLegacyExists) {
      try {
        const rawWs = await readPrivateFile(workspacePaths(stateDir, binding.id).file, {
          maxBytes: 2 * 1024 * 1024,
        });
        const parsed = JSON.parse(rawWs) as {
          readonly chats?: ReadonlyArray<{ readonly threadId?: unknown }>;
        };
        if (Array.isArray(parsed.chats)) {
          const lowerTid = threadId.toLowerCase();
          for (const chat of parsed.chats) {
            if (typeof chat?.threadId !== "string") continue;
            if (chat.threadId === threadId) break;
            if (chat.threadId.toLowerCase() === lowerTid) {
              useIsolated = true;
              break;
            }
          }
        }
      } catch {
        // Ignore missing/unreadable workspace file; disk-entry collision check still governs.
      }
    }

    const directory = useIsolated ? isolatedDirectory : legacyDirectory;
    for (const path of [root, chats, owner, directory]) await ensureLocalDirectory(path, create);
    return directory;
  });
}

/**
 * Returns existing validated side-chat root directories for `threadId` (isolated and/or legacy
 * `<owner>/<id>`) so upgraded v2.16.0 side chats stay resolvable after sibling isolation.
 */
export async function sideChatAllowedRoots(
  stateDir: string,
  binding: Pick<Binding, "id">,
  threadId: ThreadId,
): Promise<readonly string[]> {
  const id = threadId.slice(PAVRA_SIDE_CHAT_PREFIX.length);
  if (!threadId.startsWith(PAVRA_SIDE_CHAT_PREFIX) || !isUuid(id) || !isUuid(binding.id)) {
    throw new AssistantFileError({ message: "Invalid side chat identifier." });
  }
  const root = NodePath.join(stateDir, "pavra");
  const chats = NodePath.join(root, "side-chats");
  const owner = NodePath.join(chats, binding.id);
  for (const path of [root, chats, owner]) await ensureLocalDirectory(path, false);

  const legacyDirectory = NodePath.join(owner, id);
  const isolatedSuffix = NodeCrypto.createHash("sha256")
    .update(threadId)
    .digest("hex")
    .slice(0, 12);
  const isolatedName = `${id}-${isolatedSuffix}`;
  const isolatedDirectory = NodePath.join(owner, isolatedName);

  // Use exact directory-entry names from `readdir(owner)` so case-insensitive filesystems (APFS)
  // never treat a differently cased sibling directory as a valid root for this threadId. When an
  // isolated collision-proof root exists for this exact threadId, accept ONLY that isolated root.
  let exactEntries: Set<string>;
  try {
    exactEntries = new Set(await NodeFSP.readdir(owner, { encoding: "utf8" }));
  } catch (cause) {
    if (isMissingFileError(cause)) return [];
    throw cause;
  }

  if (exactEntries.has(isolatedName)) {
    await ensureLocalDirectory(isolatedDirectory, false);
    return [isolatedDirectory];
  }
  if (exactEntries.has(id)) {
    await ensureLocalDirectory(legacyDirectory, false);
    return [legacyDirectory];
  }
  return [];
}

const HEX_64 = /^[a-f0-9]{64}$/;

export function workerProjectId(workerId: string): ProjectId {
  return ProjectId.make(PAVRA_WORKER_PROJECT_PREFIX + workerId);
}

export function workerThreadId(workerId: string): ThreadId {
  return ThreadId.make(PAVRA_WORKER_THREAD_PREFIX + workerId);
}

export function workerSandboxRoot(baseDir: string): string {
  return NodePath.join(baseDir, "pavra-workers");
}

/**
 * Isolated 0o700 working directory for a project-less ("sandbox") direct named worker thread.
 * Stored outside `stateDir` (`<baseDir>/pavra-workers/<workerId>`) so sandboxed workers never
 * sit adjacent to private assistant state, secrets, or SQLite databases.
 */
export async function workerHome(
  baseDir: string,
  workerId: string,
  create = false,
): Promise<string> {
  if (!HEX_64.test(workerId)) {
    throw new AssistantFileError({ message: "Invalid worker identifier." });
  }
  const workers = workerSandboxRoot(baseDir);
  const directory = NodePath.join(workers, workerId);
  for (const path of [workers, directory]) {
    await ensureLocalDirectory(path, create, { privateMode: true });
  }
  return directory;
}

function memorySnapshot(content: string) {
  return {
    content,
    revision: NodeCrypto.createHash("sha256").update(content).digest("hex"),
    conflict: false,
  };
}

export type AgentRole = "personal" | "supervisor";
export function newBinding(
  id: string = NodeCrypto.randomUUID(),
  role: AgentRole = "personal",
): Binding {
  return {
    version: 1,
    launched: false,
    id,
    projectId: ProjectId.make(PAVRA_ASSISTANT_PROJECT_PREFIX + NodeCrypto.randomUUID()),
    threadId: ThreadId.make(
      (role === "supervisor" ? PAVRA_SUPERVISOR_THREAD_PREFIX : PAVRA_ASSISTANT_THREAD_PREFIX) +
        NodeCrypto.randomUUID(),
    ),
  };
}

/** Only the assistant's working folder is a project. Its binding stays outside that folder. */
export function assistantHome(stateDir: string, role: AgentRole = "personal") {
  const root = NodePath.join(stateDir, "pavra");
  const metadata = NodePath.join(root, role === "personal" ? "assistant.json" : "supervisor.json");
  const assistants = NodePath.join(root, role === "personal" ? "assistants" : "supervisors");
  const directory = (binding: Binding) => NodePath.join(assistants, binding.id);
  const memoryPath = (binding: Binding) => NodePath.join(directory(binding), "MEMORY.md");

  async function readBinding(): Promise<Binding | null> {
    try {
      await ensureLocalDirectory(root);
      return parseBinding(await readPrivateFile(metadata));
    } catch (cause) {
      if (isMissingFileError(cause)) return null;
      throw cause;
    }
  }
  async function storeBinding(binding: Binding) {
    return withStateDirRevocationWrite(stateDir, async () => {
      await ensureLocalDirectory(root, true);
      await replacePrivateFile(metadata, JSON.stringify(binding) + "\n");
      return binding;
    });
  }
  async function checkDirectories(binding: Binding, create = false) {
    await ensureLocalDirectory(root, create);
    await ensureLocalDirectory(assistants, create);
    await ensureLocalDirectory(directory(binding), create);
  }
  async function initialize() {
    const binding = (await readBinding()) ?? (await storeBinding(newBinding(undefined, role)));
    await checkDirectories(binding, true);
    for (const name of ["notes", "playbooks"]) {
      await ensureLocalDirectory(NodePath.join(directory(binding), name), true);
    }
    try {
      await NodeFSP.writeFile(memoryPath(binding), "", { flag: "wx", mode: 0o600 });
    } catch (cause) {
      if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
    }
    return binding;
  }
  async function readMemory(binding: Binding) {
    await checkDirectories(binding);
    return memorySnapshot(validateMemory(await readPrivateFile(memoryPath(binding))));
  }
  async function saveMemory(binding: Binding, revision: string, content: string) {
    const before = await readMemory(binding);
    if (revision !== before.revision) return { ...before, conflict: true };
    if (content !== before.content)
      await replacePrivateFile(memoryPath(binding), validateMemory(content));
    return memorySnapshot(content);
  }
  return { readBinding, storeBinding, initialize, directory, readMemory, saveMemory };
}
