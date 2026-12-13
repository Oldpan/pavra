// oxlint-disable effecttsgo/node-builtin-import -- The memory file is also edited by agents. Open the actual file with O_NOFOLLOW.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import {
  PAVRA_ASSISTANT_PROJECT_PREFIX,
  PAVRA_ASSISTANT_THREAD_PREFIX,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  PAVRA_MEMORY_CHARS,
  PAVRA_MEMORY_LINES,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";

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

function missing(cause: unknown): boolean {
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

async function directoryAt(path: string, create = false): Promise<void> {
  if (create) await NodeFSP.mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await NodeFSP.lstat(path);
  if (!stat.isDirectory())
    throw new AssistantFileError({
      message: "The assistant home must be a local directory, not a link.",
    });
}

async function readPrivateFile(path: string): Promise<string> {
  const file = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > PAVRA_MEMORY_CHARS * 4) {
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
async function replace(path: string, contents: string): Promise<void> {
  const temporary = path + "." + NodeCrypto.randomUUID() + ".tmp";
  try {
    await NodeFSP.writeFile(temporary, contents, { mode: 0o600, flag: "wx", flush: true });
    await NodeFSP.rename(temporary, path);
  } finally {
    await NodeFSP.rm(temporary, { force: true });
  }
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
      await directoryAt(root);
      return parseBinding(await readPrivateFile(metadata));
    } catch (cause) {
      if (missing(cause)) return null;
      throw cause;
    }
  }
  async function storeBinding(binding: Binding) {
    await directoryAt(root, true);
    await replace(metadata, JSON.stringify(binding) + "\n");
    return binding;
  }
  async function checkDirectories(binding: Binding, create = false) {
    await directoryAt(root, create);
    await directoryAt(assistants, create);
    await directoryAt(directory(binding), create);
  }
  async function initialize() {
    const binding = (await readBinding()) ?? (await storeBinding(newBinding(undefined, role)));
    await checkDirectories(binding, true);
    for (const name of ["notes", "playbooks"]) {
      await directoryAt(NodePath.join(directory(binding), name), true);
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
    if (content !== before.content) await replace(memoryPath(binding), validateMemory(content));
    return memorySnapshot(content);
  }
  return { readBinding, storeBinding, initialize, directory, readMemory, saveMemory };
}
