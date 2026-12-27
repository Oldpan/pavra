import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_SIDE_CHAT_PREFIX,
  PAVRA_WORKSPACE_LIMITS,
  PavraWorkspace,
  type PavraSource,
  type PavraWorkspaceChange,
} from "@t3tools/contracts/pavraWorkspace";
import * as Schema from "effect/Schema";
import {
  AssistantFileError,
  type Binding,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
  workspacePaths,
} from "./assistantHome.ts";

import { updateGoals, validGoalTree } from "./goalTracking.ts";
import { StoredResults, validResults } from "./goalResults.ts";
import { recordGoalChange, StoredActivity } from "./goalActivity.ts";
import {
  advanceChatWatchesAfterUnarchive,
  pruneTrackingForGoalChange,
  StoredTracking,
  validTracking,
} from "./goalChecks.ts";
import { withBindingRevocationWrite } from "./memoryWriteCoordinator.ts";

const MAX_WORKSPACE_BYTES = 4 * 1024 * 1024;

const utf8Encoder = new TextEncoder();
const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));

const StoredWorkspaceSchema = Schema.Struct({
  version: PavraWorkspace.fields.version,
  bindingId: Schema.String.check(Schema.isUUID()),
  revision: PavraWorkspace.fields.revision,
  displayName: PavraWorkspace.fields.displayName,
  preferences: PavraWorkspace.fields.preferences,
  reactions: PavraWorkspace.fields.reactions,
  // A client can reuse a space UUID after deletion. Never reattach its old page or editor.
  spaces: Schema.Array(
    Schema.Struct({
      ...PavraWorkspace.fields.spaces.value.fields,
      generation: Schema.optionalKey(PavraWorkspace.fields.revision),
      // A broken editor can be replaced without changing the page or losing its history.
      editorGeneration: Schema.optionalKey(PavraWorkspace.fields.revision),
    }),
  ).check(Schema.isMaxLength(PAVRA_WORKSPACE_LIMITS.spaces)),
  chats: PavraWorkspace.fields.chats,
  goals: PavraWorkspace.fields.goals,
  saved: PavraWorkspace.fields.saved,
  results: Schema.optionalKey(StoredResults),
  planning: Schema.optionalKey(StoredActivity),
  tracking: Schema.optionalKey(StoredTracking),
});
export type StoredWorkspace = typeof StoredWorkspaceSchema.Type;

const decodeStoredWorkspace = Schema.decodeUnknownSync(
  Schema.fromJsonString(StoredWorkspaceSchema),
);
const encodeStoredWorkspace = Schema.encodeSync(Schema.fromJsonString(StoredWorkspaceSchema));

export const sameWorkspace = Schema.toEquivalence(PavraWorkspace);

export function isValidSideChatId(threadId: ThreadId): boolean {
  return (
    threadId.startsWith(PAVRA_SIDE_CHAT_PREFIX) &&
    isUuid(threadId.slice(PAVRA_SIDE_CHAT_PREFIX.length))
  );
}

export function sideChatThreadId(id: string): ThreadId {
  return ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + id.toLowerCase());
}

function sameSource(left: PavraSource, right: PavraSource): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "task" && right.kind === "task") return left.taskId === right.taskId;
  if (left.kind === "message" && right.kind === "message") {
    return left.threadId === right.threadId && left.messageId === right.messageId;
  }
  return false;
}

export function sameOptionalSource(left: PavraSource | null, right: PavraSource | null): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return sameSource(left, right);
}

function sourceKey(source: PavraSource): string {
  return source.kind === "task"
    ? `task:${source.taskId}`
    : `message:${JSON.stringify([source.threadId, source.messageId])}`;
}

function defaultWorkspace(bindingId: string): StoredWorkspace {
  return {
    version: 1,
    bindingId,
    revision: 0,
    displayName: "Pavra",
    preferences: "",
    reactions: [],
    spaces: [],
    chats: [],
    goals: [],
    saved: [],
  };
}

function validateWorkspaceIntegrity(
  workspace: StoredWorkspace,
  expectedBindingId: string,
): StoredWorkspace {
  if (workspace.bindingId !== expectedBindingId) {
    throw new AssistantFileError({
      message: "This workspace file belongs to a different assistant binding.",
    });
  }
  const spaceIds = new Set<string>();
  for (const space of workspace.spaces) {
    if (spaceIds.has(space.id)) {
      throw new AssistantFileError({
        message: "The assistant workspace contains duplicate spaces.",
      });
    }
    spaceIds.add(space.id);
  }
  const chatIds = new Set<string>();
  for (const chat of workspace.chats) {
    if (!isValidSideChatId(chat.threadId) || chatIds.has(chat.threadId)) {
      throw new AssistantFileError({
        message: "The assistant workspace contains invalid side chats.",
      });
    }
    if (chat.spaceId !== null && !spaceIds.has(chat.spaceId)) {
      throw new AssistantFileError({
        message: "The assistant workspace references an unknown space.",
      });
    }
    chatIds.add(chat.threadId);
  }
  if (!validGoalTree(workspace.goals) || !validTracking(workspace.tracking, workspace.goals)) {
    throw new AssistantFileError({
      message: "The assistant workspace contains invalid goal tracking data.",
    });
  }
  const goalIds = new Set<string>();
  for (const goal of workspace.goals) {
    if (goalIds.has(goal.id)) {
      throw new AssistantFileError({
        message: "The assistant workspace contains duplicate goals.",
      });
    }
    if (goal.spaceId !== null && !spaceIds.has(goal.spaceId)) {
      throw new AssistantFileError({
        message: "The assistant workspace references an unknown space.",
      });
    }
    goalIds.add(goal.id);
  }
  if (
    new Set(workspace.reactions.map((row) => sourceKey(row.source))).size !==
    workspace.reactions.length
  ) {
    throw new AssistantFileError({
      message: "The assistant workspace contains duplicate reactions.",
    });
  }
  if (workspace.results && !validResults(workspace.results, goalIds)) {
    throw new AssistantFileError({
      message: "The assistant workspace contains invalid private results.",
    });
  }
  const savedKeys = new Set<string>();
  for (const entry of workspace.saved) {
    const key = sourceKey(entry.source);
    if (savedKeys.has(key)) {
      throw new AssistantFileError({
        message: "The assistant workspace contains duplicate saved items.",
      });
    }
    savedKeys.add(key);
  }
  return workspace;
}

/** Personal workspace metadata lives beside assistant.json, outside the agent's working folder. */
export function assistantWorkspaceStore(stateDir: string) {
  async function read(binding: Pick<Binding, "id">): Promise<StoredWorkspace> {
    const paths = workspacePaths(stateDir, binding.id);
    try {
      await ensureLocalDirectory(paths.root);
      await ensureLocalDirectory(paths.directory);
      const raw = await readPrivateFile(paths.file, {
        maxBytes: MAX_WORKSPACE_BYTES,
        privateMode: true,
      });
      let decoded: StoredWorkspace;
      try {
        decoded = decodeStoredWorkspace(raw);
      } catch {
        throw new AssistantFileError({
          message: "The assistant workspace file is corrupted or unsupported.",
        });
      }
      return validateWorkspaceIntegrity(decoded, binding.id);
    } catch (cause) {
      if (isMissingFileError(cause)) return defaultWorkspace(binding.id);
      throw cause;
    }
  }

  async function write(binding: Pick<Binding, "id">, workspace: StoredWorkspace): Promise<void> {
    return withBindingRevocationWrite(stateDir, binding.id, async () => {
      validateWorkspaceIntegrity(workspace, binding.id);
      const paths = workspacePaths(stateDir, binding.id);
      const body = encodeStoredWorkspace(workspace) + "\n";
      if (utf8Encoder.encode(body).byteLength > MAX_WORKSPACE_BYTES) {
        throw new AssistantFileError({
          message: "The assistant workspace exceeds the storage size limit.",
        });
      }
      await ensureLocalDirectory(paths.root, true);
      await ensureLocalDirectory(paths.directory, true);
      await replacePrivateFile(paths.file, body, { syncDir: true });
    });
  }

  return { read, write };
}

type WorkspaceChangeOutcome =
  | { readonly ok: true; readonly changed: boolean; readonly next: StoredWorkspace }
  | { readonly ok: false; readonly message: string };

export function applyWorkspaceChange(
  current: StoredWorkspace,
  change: Exclude<
    PavraWorkspaceChange,
    {
      action:
        | "decidePlan"
        | "goalTask"
        | "setGoalWatch"
        | "controlGoalWatch"
        | "saveResult"
        | "linkResult"
        | "removeResult"
        | "setWorkerHandoffMode"
        | "markChatSeen"
        | "pinChat"
        | "deleteChat"
        | "setGoalMeta";
    }
  >,
  now: string,
  threadId: ThreadId,
): WorkspaceChangeOutcome {
  switch (change.action) {
    case "rename": {
      const preferences = change.preferences?.trim() ?? current.preferences;
      if (change.displayName === current.displayName && preferences === current.preferences) {
        return { ok: true, changed: false, next: current };
      }
      return {
        ok: true,
        changed: true,
        next: {
          ...current,
          revision: current.revision + 1,
          displayName: change.displayName,
          preferences,
        },
      };
    }
    case "space": {
      const existing = current.spaces.find((entry) => entry.id === change.id);
      if (existing) {
        if (existing.title === change.title && existing.projectId === change.projectId) {
          return { ok: true, changed: false, next: current };
        }
        return {
          ok: true,
          changed: true,
          next: {
            ...current,
            revision: current.revision + 1,
            spaces: current.spaces.map((entry) =>
              entry.id === change.id
                ? {
                    ...entry,
                    title: change.title,
                    projectId: change.projectId,
                    updatedAt: now,
                  }
                : entry,
            ),
          },
        };
      }
      if (current.spaces.length >= PAVRA_WORKSPACE_LIMITS.spaces) {
        return { ok: false, message: "Workspace space limit reached." };
      }
      return {
        ok: true,
        changed: true,
        next: {
          ...current,
          revision: current.revision + 1,
          spaces: [
            ...current.spaces,
            {
              id: change.id,
              title: change.title,
              projectId: change.projectId,
              updatedAt: now,
              generation: current.revision + 1,
            },
          ],
        },
      };
    }
    case "removeSpace": {
      const hasSpace = current.spaces.some((entry) => entry.id === change.id);
      const hasChatRef = current.chats.some((entry) => entry.spaceId === change.id);
      const hasGoalRef = current.goals.some((entry) => entry.spaceId === change.id);
      if (!hasSpace && !hasChatRef && !hasGoalRef) {
        return { ok: true, changed: false, next: current };
      }
      return {
        ok: true,
        changed: true,
        next: {
          ...current,
          revision: current.revision + 1,
          spaces: current.spaces.filter((entry) => entry.id !== change.id),
          chats: hasChatRef
            ? current.chats.map((entry) =>
                entry.spaceId === change.id ? { ...entry, spaceId: null, updatedAt: now } : entry,
              )
            : current.chats,
          goals: hasGoalRef
            ? current.goals.map((entry) =>
                entry.spaceId === change.id ? { ...entry, spaceId: null, updatedAt: now } : entry,
              )
            : current.goals,
        },
      };
    }
    case "reorderGoal": {
      const result = updateGoals(current.goals, change, threadId, now);
      if (!result.ok) return result;
      if (result.goals === current.goals) return { ok: true, changed: false, next: current };
      return {
        ok: true,
        changed: true,
        next: {
          ...current,
          revision: current.revision + 1,
          goals: result.goals,
        },
      };
    }
    case "goal":
    case "planGoal":
    case "goalReminder":
    case "removeGoal": {
      if (
        "spaceId" in change &&
        change.spaceId !== null &&
        !current.spaces.some((entry) => entry.id === change.spaceId)
      ) {
        return { ok: false, message: "Unknown workspace space." };
      }
      const result = updateGoals(current.goals, change, threadId, now);
      if (!result.ok) return result;
      if (result.goals === current.goals) return { ok: true, changed: false, next: current };
      const withActivity = recordGoalChange(
        current,
        { ...current, revision: current.revision + 1, goals: result.goals },
        threadId,
        change,
        now,
      );
      const tracking = pruneTrackingForGoalChange(withActivity.tracking, change);
      return {
        ok: true,
        changed: true,
        next: {
          ...withActivity,
          ...(tracking && { tracking }),
          ...(change.action === "removeGoal" &&
            withActivity.results && {
              results: withActivity.results.map((row) =>
                row.goalId === change.id ? { ...row, goalId: null } : row,
              ),
            }),
        },
      };
    }
    case "react":
    case "unreact": {
      const previous = current.reactions.find((entry) => sameSource(entry.source, change.source));
      if (previous?.reaction === (change.action === "react" ? change.reaction : undefined))
        return { ok: true, changed: false, next: current };
      const reactions = current.reactions.filter(
        (entry) => !sameSource(entry.source, change.source),
      );
      if (change.action === "react") {
        if (reactions.length >= PAVRA_WORKSPACE_LIMITS.reactions)
          return { ok: false, message: "Workspace reaction limit reached." };
        reactions.push({ source: change.source, reaction: change.reaction });
      }
      return {
        ok: true,
        changed: true,
        next: { ...current, revision: current.revision + 1, reactions },
      };
    }
    case "save":
    case "unsave": {
      const previous = current.saved.find((entry) => sameSource(entry.source, change.source));
      if (previous?.text === (change.action === "save" ? change.text : undefined))
        return { ok: true, changed: false, next: current };
      const saved = current.saved.filter((entry) => !sameSource(entry.source, change.source));
      if (change.action === "save") {
        if (saved.length >= PAVRA_WORKSPACE_LIMITS.saved)
          return { ok: false, message: "Workspace saved items limit reached." };
        saved.push({ source: change.source, text: change.text, updatedAt: now });
      }
      return {
        ok: true,
        changed: true,
        next: { ...current, revision: current.revision + 1, saved },
      };
    }
    case "newChat": {
      if (change.spaceId !== null && !current.spaces.some((entry) => entry.id === change.spaceId)) {
        return { ok: false, message: "Unknown workspace space." };
      }
      const threadId = sideChatThreadId(change.id);
      const existing = current.chats.find(
        (entry) => entry.threadId.toLowerCase() === threadId.toLowerCase(),
      );
      if (existing) {
        if (
          existing.title === change.title &&
          existing.spaceId === change.spaceId &&
          !existing.archived
        ) {
          return { ok: true, changed: false, next: current };
        }
        return { ok: false, message: "A side chat with that ID already exists." };
      }
      if (current.chats.length >= PAVRA_WORKSPACE_LIMITS.chats) {
        return { ok: false, message: "Workspace side chat limit reached." };
      }
      return {
        ok: true,
        changed: true,
        next: {
          ...current,
          revision: current.revision + 1,
          chats: [
            ...current.chats,
            {
              threadId,
              title: change.title,
              spaceId: change.spaceId,
              archived: false,
              updatedAt: now,
            },
          ],
        },
      };
    }
    case "chat": {
      if (change.spaceId !== null && !current.spaces.some((entry) => entry.id === change.spaceId)) {
        return { ok: false, message: "Unknown workspace space." };
      }
      const existing = current.chats.find((entry) => entry.threadId === change.threadId);
      if (!existing) {
        return { ok: false, message: "Unknown workspace side chat." };
      }
      if (
        existing.title === change.title &&
        existing.spaceId === change.spaceId &&
        existing.archived === change.archived
      ) {
        return { ok: true, changed: false, next: current };
      }
      const tracking =
        existing.archived && !change.archived
          ? advanceChatWatchesAfterUnarchive(current.tracking, change.threadId, now)
          : current.tracking;
      return {
        ok: true,
        changed: true,
        next: {
          ...current,
          revision: current.revision + 1,
          ...(tracking ? { tracking } : {}),
          chats: current.chats.map((entry) =>
            entry.threadId === change.threadId
              ? {
                  threadId: change.threadId,
                  title: change.title,
                  spaceId: change.spaceId,
                  archived: change.archived,
                  updatedAt: now,
                }
              : entry,
          ),
        },
      };
    }
  }
}
