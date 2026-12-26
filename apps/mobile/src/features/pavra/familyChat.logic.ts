import {
  familyMentionTargetKey,
  insertFamilyMention,
  type FamilyComposerMention,
  type FamilyComposerMentionDraft,
  type FamilyInsertMentionResult,
} from "@t3tools/client-runtime/pavra/familyMentions";
import type { FamilyChatResolvedRoom } from "@t3tools/client-runtime/pavra/familyChatStore";
import type { FamilyChatWebSocketLike } from "@t3tools/client-runtime/pavra/familyChatTransport";
import {
  PavraWebSocket,
  resolvePavraRelayUrl,
  type PavraOuterWebSocketConstructor,
  type PavraRandomBytes,
} from "@t3tools/client-runtime/pavra";
import type { AssistantMessage } from "@t3tools/client-runtime/pavra/workspace";
import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { PavraFamilyAvatar } from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_EXCERPT_LABEL_MAX_CHARS,
  PAVRA_FAMILY_EXCERPT_MAX_CHARS,
  PAVRA_FAMILY_MESSAGE_MAX_CHARS,
  PAVRA_FAMILY_ROOM_TITLE_MAX,
  PAVRA_FAMILY_SAFE_MULTILINE_PATTERN,
  PAVRA_FAMILY_SAFE_SINGLE_LINE_PATTERN,
  PAVRA_FAMILY_SEED_QUOTE_MAX_CHARS,
  PAVRA_FAMILY_SHARED_EXCERPTS_MAX,
  PAVRA_FAMILY_SHARED_FILE_MAX_BYTES,
  PAVRA_FAMILY_SHARED_FILE_MIME_TYPES,
  PAVRA_FAMILY_SHARED_FILES_MAX,
  type PavraFamilyDirectoryEntry,
  type PavraFamilyHumanActorId,
  type PavraFamilyMentionCandidate,
  type PavraFamilyMessage,
  type PavraFamilyRoomDetail,
  type PavraFamilyRoomKind,
  type PavraFamilyRoomSummary,
  type PavraFamilySharedExcerptInput,
  type PavraFamilyShareFileRef,
} from "@t3tools/contracts/pavraFamilyChat";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export type FamilyPresenceState = "unknown" | "none" | "saved";

export type FamilyMemberSessionState = "unknown" | "active" | "pending" | "offline" | "signedOut";

export type FamilyChatsFilter = "all" | "groups" | "topics";

export const FAMILY_SHARED_FILE_MIME_ALLOWLIST = new Set<string>(
  PAVRA_FAMILY_SHARED_FILE_MIME_TYPES,
);

const DISALLOWED_SINGLE_LINE_CHARS =
  /[\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/gu;
const DISALLOWED_MULTILINE_CHARS =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/gu;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function shouldWaitForFamilyPresenceOnLaunch(input: {
  readonly isSignedIn: boolean | undefined;
  readonly empty: boolean | undefined;
  readonly isLoaded: boolean;
  readonly familyPresence: FamilyPresenceState;
  readonly familyHydrated: boolean;
}): boolean {
  if (input.isSignedIn) return false;
  if (input.empty === undefined) return true;
  if (!input.empty) return false;
  if (!input.isLoaded) return true;
  return !input.familyHydrated && input.familyPresence === "unknown";
}

export function shouldPresentWelcomeOnLaunch(input: {
  readonly isSignedIn: boolean | undefined;
  readonly empty: boolean | undefined;
  readonly familyPresence: FamilyPresenceState;
}): boolean {
  return Boolean(input.empty) && !input.isSignedIn && input.familyPresence !== "saved";
}

export function shouldPresentWelcomeAfterSignOut(input: {
  readonly isSignedIn: boolean | undefined;
  readonly empty: boolean | undefined;
  readonly wasSignedIn: boolean;
  readonly familyPresence: FamilyPresenceState;
}): boolean {
  return (
    input.isSignedIn === false &&
    Boolean(input.empty) &&
    input.wasSignedIn &&
    input.familyPresence !== "saved"
  );
}

export function isUnpairedSavedFamilyMember(input: {
  readonly hasConnections: boolean;
  readonly familyPresence: FamilyPresenceState;
}): boolean {
  return !input.hasConnections && input.familyPresence === "saved";
}

export function shouldRenderFamilyMemberShell(input: {
  readonly hasConnections: boolean;
  readonly familyPresence: FamilyPresenceState;
  readonly paneRole: string | null;
}): boolean {
  return isUnpairedSavedFamilyMember(input) && input.paneRole !== "sidebar";
}

export function shouldShowFamilyMemberTabs(sessionState: FamilyMemberSessionState): boolean {
  return sessionState === "active";
}

export function canStartTopicFromRoom(
  room: Pick<PavraFamilyRoomSummary, "kind" | "readOnly"> | null,
): boolean {
  return room !== null && !room.readOnly && room.kind !== "direct-pavra";
}

export function normalizeSafeDownloadMimeType(mimeType: string): string {
  const base = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return FAMILY_SHARED_FILE_MIME_ALLOWLIST.has(base) ? base : "application/octet-stream";
}

export function filterPermittedFamilyMentionCandidates(
  candidates: readonly PavraFamilyMentionCandidate[],
  room: {
    readonly roomKind: PavraFamilyRoomKind;
    readonly assistantEnabled: boolean;
    readonly readOnly: boolean;
  },
): readonly PavraFamilyMentionCandidate[] {
  if (room.readOnly) return [];
  const allowPavra =
    room.roomKind === "direct-pavra" ||
    ((room.roomKind === "group" || room.roomKind === "topic") && room.assistantEnabled);
  const allowWorkers = room.roomKind === "group" || room.roomKind === "topic";
  return candidates.filter((candidate) => {
    if (candidate.target.kind === "machine") return false;
    if (candidate.target.kind === "pavra") return allowPavra;
    if (candidate.target.kind === "worker") return allowWorkers && candidate.invocable;
    return true;
  });
}

export function pruneDisallowedFamilyMentions(
  mentions: readonly FamilyComposerMention[],
  permittedCandidates: readonly PavraFamilyMentionCandidate[],
): readonly FamilyComposerMention[] {
  if (mentions.length === 0) return mentions;
  const allowedKeys = new Set(
    permittedCandidates.map((candidate) => familyMentionTargetKey(candidate.target)),
  );
  return mentions.filter((mention) => allowedKeys.has(familyMentionTargetKey(mention.target)));
}

export function filterFamilyRooms(
  rooms: readonly FamilyChatResolvedRoom[],
  filter: FamilyChatsFilter,
): readonly FamilyChatResolvedRoom[] {
  switch (filter) {
    case "all":
      return rooms;
    case "groups":
      return rooms.filter((room) => room.kind === "group");
    case "topics":
      return rooms.filter((room) => room.kind === "topic");
  }
}

export function resolveDirectPavraRoom(
  rooms: readonly FamilyChatResolvedRoom[],
): FamilyChatResolvedRoom | null {
  return rooms.find((room) => room.kind === "direct-pavra") ?? null;
}

export function resolveRoomPeer(
  room: Pick<PavraFamilyRoomSummary, "kind" | "participantIds">,
  directoryById: Readonly<Record<string, PavraFamilyDirectoryEntry>>,
  selfActorId: PavraFamilyHumanActorId | null,
): PavraFamilyDirectoryEntry | null {
  if (room.kind !== "dm") return null;
  const peerId =
    room.participantIds.find((id) => selfActorId === null || id !== selfActorId) ?? null;
  return peerId !== null ? (directoryById[peerId] ?? null) : null;
}

export function resolveRoomDisplayTitle(
  room: Pick<PavraFamilyRoomSummary, "kind" | "title" | "participantIds">,
  directoryById: Readonly<Record<string, PavraFamilyDirectoryEntry>>,
  selfActorId: PavraFamilyHumanActorId | null,
): string {
  if (room.kind === "direct-pavra") {
    return room.title.trim() || PAVRA.name;
  }
  if (room.kind === "dm") {
    const peer = resolveRoomPeer(room, directoryById, selfActorId);
    if (peer) return peer.name;
  }
  return room.title;
}

export type RoomAvatarPresentation =
  | { readonly kind: "pavra" }
  | { readonly kind: "actor"; readonly avatar: PavraFamilyAvatar }
  | { readonly kind: "group" }
  | { readonly kind: "topic" };

export function resolveRoomAvatar(
  room: Pick<PavraFamilyRoomSummary, "kind" | "participantIds">,
  directoryById: Readonly<Record<string, PavraFamilyDirectoryEntry>>,
  selfActorId: PavraFamilyHumanActorId | null,
): RoomAvatarPresentation {
  switch (room.kind) {
    case "direct-pavra":
      return { kind: "pavra" };
    case "dm": {
      const peer = resolveRoomPeer(room, directoryById, selfActorId);
      return { kind: "actor", avatar: peer?.avatar ?? null };
    }
    case "group":
      return { kind: "group" };
    case "topic":
      return { kind: "topic" };
  }
}

export function computeNewMessagesBoundarySeq(
  messages: readonly PavraFamilyMessage[],
  initialLastReadSeq: number,
  selfActorId: PavraFamilyHumanActorId | null,
): number | null {
  if (initialLastReadSeq <= 0) return null;
  for (const message of messages) {
    if (
      message.seq > initialLastReadSeq &&
      (selfActorId === null || message.author.id !== selfActorId)
    ) {
      return message.seq;
    }
  }
  return null;
}

export interface LatestSelfReadReceipt {
  readonly messageId: string;
  readonly seq: number;
  readonly readers: readonly PavraFamilyDirectoryEntry[];
  readonly readByOther: boolean;
}

export function computeLatestSelfReadReceipt(
  messages: readonly PavraFamilyMessage[],
  room: PavraFamilyRoomDetail | null,
  selfActorId: PavraFamilyHumanActorId | null,
  directoryById: Readonly<Record<string, PavraFamilyDirectoryEntry>>,
): LatestSelfReadReceipt | null {
  if (selfActorId === null || room === null) return null;
  let latestSelf: PavraFamilyMessage | null = null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i]!;
    if (candidate.author.id === selfActorId) {
      latestSelf = candidate;
      break;
    }
  }
  if (latestSelf === null) return null;

  if (room.kind === "direct-pavra") {
    const pavraRepliedAfter = messages.some(
      (message) => message.seq > latestSelf.seq && message.author.kind === "pavra",
    );
    return {
      messageId: latestSelf.id,
      seq: latestSelf.seq,
      readers: [],
      readByOther: pavraRepliedAfter,
    };
  }

  const readers: PavraFamilyDirectoryEntry[] = [];
  for (const cursor of room.readCursors) {
    if (cursor.actorId === selfActorId) continue;
    if (cursor.lastReadSeq < latestSelf.seq) continue;
    const entry = directoryById[cursor.actorId];
    if (entry !== undefined) {
      readers.push(entry);
    }
  }
  return {
    messageId: latestSelf.id,
    seq: latestSelf.seq,
    readers,
    readByOther: readers.length > 0,
  };
}

export type FamilyTitleValidation =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: "empty" | "tooLong" | "invalidChars" };

export function validateFamilyRoomTitle(raw: string): FamilyTitleValidation {
  if (DISALLOWED_SINGLE_LINE_CHARS.test(raw)) {
    return { ok: false, reason: "invalidChars" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false, reason: "empty" };
  if (trimmed.length > PAVRA_FAMILY_ROOM_TITLE_MAX) return { ok: false, reason: "tooLong" };
  if (!PAVRA_FAMILY_SAFE_SINGLE_LINE_PATTERN.test(trimmed)) {
    return { ok: false, reason: "invalidChars" };
  }
  return { ok: true, value: trimmed };
}

export function familyRoomTitleErrorMessage(
  reason: "empty" | "tooLong" | "invalidChars",
  resolve: MessageResolver = mSource,
): string {
  switch (reason) {
    case "empty":
      return resolve(msg("Enter a room title."));
    case "tooLong":
      return resolve(msg("Keep the title within 80 characters."));
    case "invalidChars":
      return resolve(msg("Remove control or formatting characters from the title."));
  }
}

export type FamilyMessageValidation =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "empty" | "tooLong" | "invalidChars" };

export function validateFamilyMessageDraft(raw: string): FamilyMessageValidation {
  const normalized = raw.replace(/\r\n?/g, "\n");
  if (normalized.trim().length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (normalized.length > PAVRA_FAMILY_MESSAGE_MAX_CHARS) {
    return { ok: false, reason: "tooLong" };
  }
  if (!PAVRA_FAMILY_SAFE_MULTILINE_PATTERN.test(normalized)) {
    return { ok: false, reason: "invalidChars" };
  }
  return { ok: true, text: normalized };
}

export function sanitizeFamilySeedQuote(raw: string): string | null {
  const normalized = raw.replace(/\r\n?/g, "\n").replace(DISALLOWED_MULTILINE_CHARS, "").trim();
  if (normalized.length === 0) return null;
  const clipped = normalized.slice(0, PAVRA_FAMILY_SEED_QUOTE_MAX_CHARS).trim();
  if (clipped.length === 0 || !PAVRA_FAMILY_SAFE_MULTILINE_PATTERN.test(clipped)) return null;
  return clipped;
}

export function sanitizeSingleLineLabel(raw: string, maxChars: number): string {
  return raw
    .replace(/\s+/g, " ")
    .replace(DISALLOWED_SINGLE_LINE_CHARS, "")
    .trim()
    .slice(0, maxChars)
    .trim();
}

export function sanitizeMultilineExcerpt(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(DISALLOWED_MULTILINE_CHARS, "")
    .slice(0, PAVRA_FAMILY_EXCERPT_MAX_CHARS);
}

export interface ShareableExcerptCandidate {
  readonly messageId: string;
  readonly role: "user" | "assistant";
  readonly defaultLabel: string;
  readonly text: string;
  readonly updatedAt: string;
}

export interface ShareableFileCandidate {
  readonly key: string;
  readonly itemId: TurnItemId;
  readonly attachmentId: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export function extractShareableSideChatItems(
  messages: readonly AssistantMessage[],
  options: {
    readonly userLabel: string;
    readonly assistantLabel: string;
    readonly sourceThreadId?: ThreadId;
  },
): {
  readonly excerpts: readonly ShareableExcerptCandidate[];
  readonly files: readonly ShareableFileCandidate[];
} {
  const excerpts: ShareableExcerptCandidate[] = [];
  const files: ShareableFileCandidate[] = [];
  const seenFileKeys = new Set<string>();

  for (const message of messages) {
    if (options.sourceThreadId !== undefined && message.sourceThreadId !== options.sourceThreadId) {
      continue;
    }
    if (message.streaming) continue;
    const cleaned = sanitizeMultilineExcerpt(message.text).trim();
    if (cleaned.length > 0 && PAVRA_FAMILY_SAFE_MULTILINE_PATTERN.test(cleaned)) {
      const roleLabel = message.role === "assistant" ? options.assistantLabel : options.userLabel;
      const defaultLabel =
        sanitizeSingleLineLabel(roleLabel, PAVRA_FAMILY_EXCERPT_LABEL_MAX_CHARS) || "Excerpt";
      excerpts.push({
        messageId: message.id,
        role: message.role,
        defaultLabel,
        text: cleaned,
        updatedAt: message.updatedAt,
      });
    }
    if (message.itemId === undefined) continue;
    for (const attachment of message.attachments) {
      if (attachment.type !== "image" && attachment.type !== "file") continue;
      const mimeType = attachment.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      if (!FAMILY_SHARED_FILE_MIME_ALLOWLIST.has(mimeType)) continue;
      if (attachment.sizeBytes < 1 || attachment.sizeBytes > PAVRA_FAMILY_SHARED_FILE_MAX_BYTES) {
        continue;
      }
      const key = `${message.itemId}:${attachment.id}`;
      if (seenFileKeys.has(key)) continue;
      seenFileKeys.add(key);
      files.push({
        key,
        itemId: message.itemId,
        attachmentId: attachment.id,
        name: attachment.name,
        mimeType,
        sizeBytes: attachment.sizeBytes,
      });
    }
  }

  return { excerpts, files };
}

export type ShareSideChatValidation =
  | {
      readonly ok: true;
      readonly title: string;
      readonly participantIds: readonly PavraFamilyHumanActorId[];
      readonly excerpts: readonly PavraFamilySharedExcerptInput[];
      readonly files: readonly PavraFamilyShareFileRef[];
    }
  | {
      readonly ok: false;
      readonly reason:
        | "title-invalid"
        | "no-participants"
        | "nothing-selected"
        | "too-many-excerpts"
        | "too-many-files"
        | "excerpt-invalid";
    };

export function validateShareSideChatDraft(input: {
  readonly title: string;
  readonly participantIds: readonly PavraFamilyHumanActorId[];
  readonly excerpts: readonly { readonly label: string; readonly text: string }[];
  readonly files: readonly PavraFamilyShareFileRef[];
}): ShareSideChatValidation {
  const checkedTitle = validateFamilyRoomTitle(input.title);
  if (!checkedTitle.ok) return { ok: false, reason: "title-invalid" };

  const participantSet = new Set<PavraFamilyHumanActorId>(input.participantIds);
  participantSet.add("owner");
  if (participantSet.size < 2) {
    return { ok: false, reason: "no-participants" };
  }

  if (input.excerpts.length > PAVRA_FAMILY_SHARED_EXCERPTS_MAX) {
    return { ok: false, reason: "too-many-excerpts" };
  }
  if (input.files.length > PAVRA_FAMILY_SHARED_FILES_MAX) {
    return { ok: false, reason: "too-many-files" };
  }

  const sanitizedExcerpts: PavraFamilySharedExcerptInput[] = [];
  for (const excerpt of input.excerpts) {
    const label = sanitizeSingleLineLabel(excerpt.label, PAVRA_FAMILY_EXCERPT_LABEL_MAX_CHARS);
    const text = excerpt.text.replace(/\r\n?/g, "\n");
    if (
      label.length === 0 ||
      !PAVRA_FAMILY_SAFE_SINGLE_LINE_PATTERN.test(label) ||
      text.trim().length === 0 ||
      text.length > PAVRA_FAMILY_EXCERPT_MAX_CHARS ||
      !PAVRA_FAMILY_SAFE_MULTILINE_PATTERN.test(text)
    ) {
      return { ok: false, reason: "excerpt-invalid" };
    }
    sanitizedExcerpts.push({ label, text });
  }

  if (sanitizedExcerpts.length + input.files.length === 0) {
    return { ok: false, reason: "nothing-selected" };
  }

  return {
    ok: true,
    title: checkedTitle.value,
    participantIds: [...participantSet],
    excerpts: sanitizedExcerpts,
    files: [...input.files],
  };
}

export function applyManualFamilyMentionPick(
  draft: FamilyComposerMentionDraft,
  cursorInput: number,
  candidate: Pick<PavraFamilyMentionCandidate, "target" | "label">,
): FamilyInsertMentionResult {
  const safeCursor = Number.isFinite(cursorInput)
    ? Math.max(0, Math.min(draft.text.length, Math.floor(cursorInput)))
    : draft.text.length;
  const charBefore = safeCursor > 0 ? draft.text[safeCursor - 1] : undefined;
  const needsLeadingSpace = charBefore !== undefined && /[A-Za-z0-9._/%+@\\-]/.test(charBefore);
  const insertion = needsLeadingSpace ? " @" : "@";
  const nextText = `${draft.text.slice(0, safeCursor)}${insertion}${draft.text.slice(safeCursor)}`;
  const atIndex = safeCursor + (needsLeadingSpace ? 1 : 0);
  const delta = insertion.length;
  const shiftedMentions = draft.mentions.map((mention) =>
    mention.start >= safeCursor
      ? {
          ...mention,
          start: mention.start + delta,
          end: mention.end + delta,
        }
      : mention,
  );
  const result = insertFamilyMention(
    { text: nextText, mentions: shiftedMentions },
    { query: "", rangeStart: atIndex, rangeEnd: atIndex + 1 },
    candidate,
    { replaceExistingInvocable: false },
  );
  if (!result.applied) {
    return {
      ...result,
      text: draft.text,
      cursor: safeCursor,
      mentions: draft.mentions,
    };
  }
  return result;
}

export function buildMobileFamilyChatWebSocketFactory(options?: {
  readonly randomBytes?: PavraRandomBytes | undefined;
  readonly outerWebSocket?: PavraOuterWebSocketConstructor | undefined;
  readonly loopbackWebSocket?: ((url: string) => FamilyChatWebSocketLike) | undefined;
}): (url: string) => FamilyChatWebSocketLike {
  return (url: string): FamilyChatWebSocketLike => {
    const relay = resolvePavraRelayUrl(url, "ws");
    if (relay !== null) {
      return new PavraWebSocket(url, undefined, {
        randomBytes: options?.randomBytes,
        WebSocket: options?.outerWebSocket,
      });
    }
    if (options?.loopbackWebSocket !== undefined) {
      const parsed = new URL(url);
      if (
        (parsed.protocol === "ws:" || parsed.protocol === "wss:") &&
        LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
      ) {
        return options.loopbackWebSocket(url);
      }
    }
    throw new TypeError("Pavra family chat WebSocket requires a verified *.pavra.invalid URL.");
  };
}
