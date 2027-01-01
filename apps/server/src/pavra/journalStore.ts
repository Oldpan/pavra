// oxlint-disable effecttsgo/node-builtin-import -- Journal data must stay outside the agent's working directory, with private, atomic files.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type PavraFeedBrief,
  PavraJournal,
  type PavraProactiveBudget,
  PavraSpacePage,
} from "@t3tools/contracts/pavraJournal";
import { pavraNewsUrl } from "@t3tools/shared/pavra/news";
import * as DateTime from "effect/DateTime";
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
import { sideChatThreadId, type StoredWorkspace } from "./assistantWorkspace.ts";
import { projectBriefing, validStoredBriefing } from "./briefing.ts";
import { projectMuseFeedAndIdeas, type StoredFeedTaste } from "./feedTasteStore.ts";
import type { StoredIdeaExecutions } from "./ideaExecutionsStore.ts";
import { taskKey } from "./taskLedger.ts";

const id = Schema.String.check(Schema.isUUID());
const token = PavraJournal.fields.revision;
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const metadata = { version: Schema.Literal(1), bindingId: id, sequence: count };
const { notes, shared, topics, preferences, feed, ideas, reminders, briefing } =
  PavraJournal.fields;

const Conversation = Schema.Struct({
  ...metadata,
  threadId: ThreadId,
  preferences,
  notes,
  topics,
  feed,
  ideas,
  reminders,
  briefing,
  // Cursors are private. Reopening the app, regenerating a digest, or unpausing must
  // not resurrect a forgotten note or an acknowledged item.
  processedAt: Schema.NullOr(IsoDateTime),
  notesAfter: Schema.optionalKey(IsoDateTime),
  briefsAfter: Schema.optionalKey(IsoDateTime),
  ignored: Schema.Array(token).check(Schema.isMaxLength(256)),
  acknowledged: Schema.Array(token).check(Schema.isMaxLength(128)),
  refresh: Schema.Array(id).check(Schema.isMaxLength(8)),
});
export type Conversation = typeof Conversation.Type;

const Shared = Schema.Struct({ ...metadata, shared });
export type Shared = typeof Shared.Type;

const Page = Schema.Struct({
  ...metadata,
  spaceId: id,
  generation: count,
  lastResponse: Schema.NullOr(token),
  proposal: PavraSpacePage.fields.proposal,
  versions: PavraSpacePage.fields.versions,
});
export type Page = typeof Page.Type;
export type Space = StoredWorkspace["spaces"][number];

const directoryName = "journals";
const maxBytes = 512 * 1024;
const bytes = new TextEncoder();
const invalidFile = () => new AssistantFileError({ message: "Invalid private assistant data." });

function codec<A>(schema: Schema.Codec<A, unknown>) {
  const asJson = Schema.fromJsonString(schema);
  return { encode: Schema.encodeSync(asJson), decode: Schema.decodeUnknownSync(asJson) };
}
const perChat = codec(Conversation);
const perAssistant = codec(Shared);
const perSpace = codec(Page);

function file<A>(
  stateDir: string,
  binding: Binding,
  name: string,
  encoding: ReturnType<typeof codec<A>>,
  initial: A,
  valid: (record: A) => boolean,
) {
  const { root } = workspacePaths(stateDir, binding.id);
  const directory = NodePath.join(root, directoryName);
  const owner = NodePath.join(directory, binding.id);
  const path = NodePath.join(owner, name + ".json");
  const check = async (create: boolean) => {
    for (const folder of [root, directory, owner]) await ensureLocalDirectory(folder, create);
  };
  return {
    async read(): Promise<A> {
      try {
        await check(false);
        const raw = await readPrivateFile(path, { maxBytes, privateMode: true });
        if (bytes.encode(raw).length > maxBytes) throw invalidFile();
        const record = encoding.decode(raw);
        if (!valid(record)) throw invalidFile();
        return record;
      } catch (cause) {
        if (isMissingFileError(cause)) return initial;
        // A schema error may contain the note or an excerpt. Keep it off the wire and out of logs.
        throw invalidFile();
      }
    },
    async write(record: A) {
      if (!valid(record)) throw invalidFile();
      const raw = encoding.encode(record);
      if (bytes.encode(raw).length > maxBytes) throw invalidFile();
      await check(true);
      await replacePrivateFile(path, raw, { syncDir: true });
    },
    async remove() {
      try {
        await check(false);
        await NodeFSP.unlink(path);
      } catch (cause) {
        if (!isMissingFileError(cause)) throw cause;
      }
    },
  };
}

export function conversationFile(stateDir: string, binding: Binding, threadId: ThreadId) {
  return file<Conversation>(
    stateDir,
    binding,
    "chat-" + taskKey(threadId),
    perChat,
    {
      version: 1,
      bindingId: binding.id,
      threadId,
      sequence: 0,
      preferences: {
        autoNotes: true,
        autoBriefs: true,
        importantReminders: false,
        quietFrom: 22 * 60,
        quietUntil: 8 * 60,
      },
      notes: [],
      topics: [],
      feed: [],
      ideas: [],
      reminders: [],
      processedAt: null,
      ignored: [],
      acknowledged: [],
      refresh: [],
    },
    (data) =>
      data.bindingId === binding.id &&
      data.threadId === threadId &&
      data.notes.every(({ source }) => source.kind === "message" && source.threadId === threadId) &&
      new Set(data.topics.map((item) => item.id)).size === data.topics.length &&
      [...data.feed, ...data.ideas].every(({ source, reason }) => {
        if (source.kind === "news") {
          return (
            data.topics.some((item) => item.id === source.topicId && item.enabled) &&
            pavraNewsUrl(source.url) === source.url
          );
        }
        return source.kind !== "message" || source.threadId === threadId || reason === "saved";
      }) &&
      validStoredBriefing(data),
  );
}

export function sharedFile(stateDir: string, binding: Binding) {
  return file<Shared>(
    stateDir,
    binding,
    "shared",
    perAssistant,
    {
      version: 1,
      bindingId: binding.id,
      sequence: 0,
      shared: [],
    },
    (data) =>
      data.bindingId === binding.id &&
      new Set(data.shared.map((item) => item.id)).size === data.shared.length,
  );
}

export function pageFile(stateDir: string, binding: Binding, space: Space) {
  const generation = space.generation ?? 0;
  return file<Page>(
    stateDir,
    binding,
    "space-" + taskKey(space.id, String(generation)),
    perSpace,
    {
      version: 1,
      bindingId: binding.id,
      sequence: 0,
      spaceId: space.id,
      generation,
      proposal: null,
      versions: [],
      lastResponse: null,
    },
    (data) =>
      data.bindingId === binding.id &&
      data.spaceId === space.id &&
      data.generation === generation &&
      data.versions.every(
        (row, index) => index === 0 || row.version === data.versions[index - 1]!.version - 1,
      ),
  );
}

// Stable across a crash between launching the chat and returning its page to the client.
// The id is only a lookup key. Every use also requires a registered, associated side chat.
export function editorId(binding: Binding, space: Space) {
  const hash = taskKey(
    "page-editor",
    binding.id,
    space.id,
    String(space.generation ?? 0),
    ...(space.editorGeneration ? [String(space.editorGeneration)] : []),
  );
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    "8" + hash.slice(13, 16),
    "a" + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join("-");
}

export function editorChat(binding: Binding, workspace: StoredWorkspace, space: Space) {
  const threadId = sideChatThreadId(editorId(binding, space));
  return workspace.chats.find((chat) => chat.spaceId === space.id && chat.threadId === threadId);
}

export function pageForEditor(binding: Binding, workspace: StoredWorkspace, threadId: ThreadId) {
  const chat = workspace.chats.find((item) => item.threadId === threadId);
  if (!chat?.spaceId || chat.archived) return undefined;
  const space = workspace.spaces.find((item) => item.id === chat.spaceId);
  return space && sideChatThreadId(editorId(binding, space)) === threadId ? space : undefined;
}

export function pageView(
  binding: Binding,
  workspace: StoredWorkspace,
  space: Space,
  page: Page,
): PavraSpacePage {
  const chat = editorChat(binding, workspace, space);
  return {
    spaceId: space.id,
    revision: taskKey(
      editorId(binding, space),
      String(page.sequence),
      chat ? String(chat.archived) : "absent",
    ),
    editorThreadId: chat?.threadId ?? null,
    editorArchived: chat?.archived ?? false,
    // The editor may have been replaced. Never link an old suggestion to a new thread.
    proposal:
      chat && page.proposal && page.lastResponse === taskKey(chat.threadId, page.proposal.messageId)
        ? page.proposal
        : null,
    versions: page.versions,
  };
}

export function journalView(
  local: Conversation,
  common: Shared,
  feedBrief?: PavraFeedBrief,
  options?: {
    readonly taste?: StoredFeedTaste | undefined;
    readonly isMainChat?: boolean | undefined;
    readonly nowIso?: string | undefined;
    readonly proactiveBudget?: PavraProactiveBudget | undefined;
    readonly ideaExecutions?: StoredIdeaExecutions | undefined;
  },
): PavraJournal {
  const projected = options?.taste
    ? projectMuseFeedAndIdeas({
        bindingId: local.bindingId,
        threadId: local.threadId,
        feed: local.feed,
        ideas: local.ideas,
        taste: options.taste,
        ignored: local.ignored,
        isMainChat: options.isMainChat ?? false,
        nowIso: options.nowIso ?? DateTime.formatIso(DateTime.nowUnsafe()),
        ...(options.ideaExecutions ? { ideaExecutions: options.ideaExecutions.entries } : {}),
      })
    : { feed: local.feed, ideas: local.ideas };
  return {
    threadId: local.threadId,
    revision: taskKey(
      local.bindingId,
      local.threadId,
      String(local.sequence),
      String(common.sequence),
      ...(feedBrief?.updatedAt ? [feedBrief.updatedAt] : []),
      ...(options?.taste && options.taste.sequence > 0 ? [`taste:${options.taste.sequence}`] : []),
      ...(options?.ideaExecutions && options.ideaExecutions.sequence > 0
        ? [`idea-exec:${options.ideaExecutions.sequence}`]
        : []),
    ),
    preferences: local.preferences,
    notes: local.notes,
    shared: common.shared,
    topics: local.topics.map((topic) =>
      local.refresh.includes(topic.id) ? { ...topic, refreshing: true as const } : topic,
    ),
    feed: projected.feed,
    ideas: projected.ideas,
    ...(options?.taste && options.taste.customOrderIds.length > 0
      ? { feedOrder: options.taste.customOrderIds }
      : {}),
    reminders: local.reminders.filter((id) => projected.feed.some((item) => item.id === id)),
    briefing: projectBriefing(
      local,
      new Set([...projected.feed, ...projected.ideas].map((item) => item.id)),
    ),
    ...(feedBrief ? { feedBrief } : {}),
    ...(options?.proactiveBudget ? { proactiveBudget: options.proactiveBudget } : {}),
  };
}
