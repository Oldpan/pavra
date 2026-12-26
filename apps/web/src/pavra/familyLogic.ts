import { PAVRA_FAMILY_KEY_PREFIX } from "@t3tools/client-runtime/pavra/family";
import type { FamilyChatResolvedRoom } from "@t3tools/client-runtime/pavra/familyChatStore";
import { isLocalWorkspaceMessage } from "@t3tools/client-runtime/pavra/workspace";
import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  PAVRA_FAMILY_DEVICE_LABEL_MAX,
  PAVRA_FAMILY_NAME_MAX,
  type PavraFamilyAvatar,
  type PavraFamilyInvitation,
  type PavraFamilyInviteInfo,
  type PavraFamilyMember,
} from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_EXCERPT_LABEL_MAX_CHARS,
  PAVRA_FAMILY_EXCERPT_MAX_CHARS,
  PAVRA_FAMILY_MESSAGE_MAX_CHARS,
  PAVRA_FAMILY_ROOM_TITLE_MAX,
  PAVRA_FAMILY_SAFE_MULTILINE_PATTERN,
  PAVRA_FAMILY_SEED_QUOTE_MAX_CHARS,
  PAVRA_FAMILY_SHARED_FILE_MAX_BYTES,
  PAVRA_FAMILY_SHARED_FILE_MIME_TYPES,
  type PavraFamilyDirectoryEntry,
  type PavraFamilyHumanActorId,
  type PavraFamilyMessage,
  type PavraFamilyRoomDetail,
  type PavraFamilySharedFileMimeType,
} from "@t3tools/contracts/pavraFamilyChat";
import { PAVRA } from "@t3tools/shared/pavraIdentity";

export {
  describeFamilyHostOrigin as describeFamilyOrigin,
  type FamilyHostOriginDescriptor as FamilyOriginDescription,
} from "@t3tools/client-runtime/pavra/familyHosts";

const FORBIDDEN_TEXT_CHARS_PATTERN =
  /[\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/u;
const FORBIDDEN_MULTILINE_CHARS_GLOBAL =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/gu;

const ALLOWED_SHARED_MIME_SET = new Set<string>(PAVRA_FAMILY_SHARED_FILE_MIME_TYPES);

export type FamilyTextValidationReason = "empty" | "tooLong" | "invalidChars";

export type FamilyTextValidationResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: FamilyTextValidationReason };

function validateTrimmedFamilyText(raw: string, maxLength: number): FamilyTextValidationResult {
  if (FORBIDDEN_TEXT_CHARS_PATTERN.test(raw)) return { ok: false, reason: "invalidChars" };
  const value = raw.trim();
  if (value.length === 0) return { ok: false, reason: "empty" };
  if (value.length > maxLength) return { ok: false, reason: "tooLong" };
  return { ok: true, value };
}

function validateMultilineFamilyText(
  raw: string,
  maxLength: number,
  options?: { readonly trim?: boolean },
): FamilyTextValidationResult {
  const normalized = raw.replace(/\r\n?/g, "\n");
  const candidate = options?.trim === true ? normalized.trim() : normalized;
  if (candidate.trim().length === 0) return { ok: false, reason: "empty" };
  if (candidate.length > maxLength) return { ok: false, reason: "tooLong" };
  if (!PAVRA_FAMILY_SAFE_MULTILINE_PATTERN.test(candidate)) {
    return { ok: false, reason: "invalidChars" };
  }
  return { ok: true, value: candidate };
}

export function validateFamilyName(raw: string): FamilyTextValidationResult {
  return validateTrimmedFamilyText(raw, PAVRA_FAMILY_NAME_MAX);
}

export function validateFamilyDeviceLabel(raw: string): FamilyTextValidationResult {
  return validateTrimmedFamilyText(raw, PAVRA_FAMILY_DEVICE_LABEL_MAX);
}

export function validateFamilyRoomTitle(raw: string): FamilyTextValidationResult {
  return validateTrimmedFamilyText(raw, PAVRA_FAMILY_ROOM_TITLE_MAX);
}

export function validateFamilyMessageText(raw: string): FamilyTextValidationResult {
  return validateMultilineFamilyText(raw, PAVRA_FAMILY_MESSAGE_MAX_CHARS, { trim: false });
}

export function validateFamilySeedQuote(raw: string): FamilyTextValidationResult {
  return validateMultilineFamilyText(raw, PAVRA_FAMILY_SEED_QUOTE_MAX_CHARS, { trim: true });
}

export function validateFamilyExcerptLabel(raw: string): FamilyTextValidationResult {
  return validateTrimmedFamilyText(raw, PAVRA_FAMILY_EXCERPT_LABEL_MAX_CHARS);
}

export function validateFamilyExcerptText(raw: string): FamilyTextValidationResult {
  return validateMultilineFamilyText(raw, PAVRA_FAMILY_EXCERPT_MAX_CHARS, { trim: true });
}

export function sanitizeMultilineExcerptDraft(raw: string, maxLength: number): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(FORBIDDEN_MULTILINE_CHARS_GLOBAL, "")
    .trim()
    .slice(0, maxLength);
}

export function isOrdinaryPairingInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith(PAVRA_FAMILY_KEY_PREFIX)) return false;
  return (
    /^(https?:\/\/|wss?:\/\/|t3:\/\/|pavra-next(?:-dev)?:\/\/)/i.test(trimmed) ||
    /[?&#]token=/i.test(trimmed)
  );
}

export function formatFamilyConfirmationCode(code: string): string {
  const digits = code.replace(/\D/g, "");
  if (digits.length !== 8) return code;
  return `${digits.slice(0, 4)} ${digits.slice(4)}`;
}

// Keep device labels generic so private OS hostnames never leave this machine.
export function defaultFamilyDeviceLabel(input: {
  readonly isElectron: boolean;
  readonly platform: string;
  readonly userAgent: string;
}): string {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- platform device label sent to the family server
  if (!input.isElectron) return "Web";
  const source = `${input.platform} ${input.userAgent}`.toLowerCase();
  // oxlint-disable-next-line t3code/no-untranslated-copy -- platform device label sent to the family server
  if (source.includes("mac")) return "Mac";
  if (source.includes("win")) return "Windows";
  if (source.includes("linux")) return "Linux";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- platform device label sent to the family server
  return "Desktop";
}

export function isRevealedInvitationStillActive(
  invitation: PavraFamilyInvitation | null,
  invites: readonly PavraFamilyInviteInfo[],
): boolean {
  if (invitation === null) return false;
  return invites.some(
    (invite) => invite.kind === invitation.kind && invite.expiresAt === invitation.expiresAt,
  );
}

export function isLastMemberDevice(member: PavraFamilyMember): boolean {
  return member.devices.length <= 1;
}

export function canRevokeMemberDevice(sessionDeviceId: string, targetDeviceId: string): boolean {
  return targetDeviceId !== sessionDeviceId;
}

export function isIsoExpired(isoDate: string, nowMs: number): boolean {
  const parsed = Date.parse(isoDate);
  return Number.isNaN(parsed) || parsed <= nowMs;
}

export function familyLocationKey(
  location: { readonly origin: string | null; readonly deviceId: string } | null,
): string | null {
  if (location === null) return null;
  return `${location.origin ?? ""}\0${location.deviceId}`;
}

export type FamilyRoomFilter = "all" | "groups" | "topics";

export function filterFamilyRooms(
  rooms: readonly FamilyChatResolvedRoom[],
  filter: FamilyRoomFilter,
): readonly FamilyChatResolvedRoom[] {
  if (filter === "all") return rooms;
  if (filter === "groups") return rooms.filter((room) => room.kind === "group");
  return rooms.filter((room) => room.kind === "topic");
}

export function resolveFamilyRoomDisplayTitle(
  room: Pick<FamilyChatResolvedRoom, "kind" | "title" | "participantIds">,
  selfActorId: PavraFamilyHumanActorId | null,
  directoryById: Readonly<Record<string, PavraFamilyDirectoryEntry>>,
): string {
  if (room.kind === "direct-pavra") return PAVRA.name;
  if (room.kind === "dm") {
    const peerId = room.participantIds.find((id) => id !== selfActorId) ?? room.participantIds[0];
    const peer = peerId !== undefined ? directoryById[peerId] : undefined;
    if (peer !== undefined) return peer.name;
  }
  return room.title;
}

export type FamilyRoomAvatarDescriptor =
  | { readonly kind: "pavra" }
  | { readonly kind: "actor"; readonly avatar: PavraFamilyAvatar }
  | { readonly kind: "group" }
  | { readonly kind: "topic" };

export function resolveFamilyRoomAvatar(
  room: Pick<FamilyChatResolvedRoom, "kind" | "participantIds">,
  selfActorId: PavraFamilyHumanActorId | null,
  directoryById: Readonly<Record<string, PavraFamilyDirectoryEntry>>,
): FamilyRoomAvatarDescriptor {
  if (room.kind === "direct-pavra") return { kind: "pavra" };
  if (room.kind === "dm") {
    const peerId = room.participantIds.find((id) => id !== selfActorId) ?? room.participantIds[0];
    const peer = peerId !== undefined ? directoryById[peerId] : undefined;
    return { kind: "actor", avatar: peer?.avatar ?? null };
  }
  if (room.kind === "topic") return { kind: "topic" };
  return { kind: "group" };
}

export type FamilyMessageReadStatus =
  | { readonly kind: "direct"; readonly read: boolean }
  | { readonly kind: "group"; readonly readers: readonly PavraFamilyDirectoryEntry[] };

export function computeMessageReadStatus(input: {
  readonly room: Pick<FamilyChatResolvedRoom, "kind" | "participantIds">;
  readonly detail: PavraFamilyRoomDetail | undefined;
  readonly message: Pick<PavraFamilyMessage, "seq" | "author">;
  readonly messages: readonly PavraFamilyMessage[];
  readonly selfActorId: PavraFamilyHumanActorId | null;
  readonly directoryById: Readonly<Record<string, PavraFamilyDirectoryEntry>>;
}): FamilyMessageReadStatus {
  const { room, detail, message, messages, selfActorId, directoryById } = input;
  if (room.kind === "direct-pavra") {
    const repliedAfter = messages.some(
      (candidate) => candidate.seq > message.seq && candidate.author.kind === "pavra",
    );
    return { kind: "direct", read: repliedAfter };
  }
  const cursors = detail?.readCursors ?? [];
  if (room.kind === "dm") {
    const peerRead = cursors.some(
      (cursor) => cursor.actorId !== selfActorId && cursor.lastReadSeq >= message.seq,
    );
    return { kind: "direct", read: peerRead };
  }
  const readers: Array<PavraFamilyDirectoryEntry> = [];
  for (const cursor of cursors) {
    if (cursor.actorId === selfActorId || cursor.lastReadSeq < message.seq) continue;
    const entry = directoryById[cursor.actorId];
    if (entry !== undefined) {
      readers.push(entry);
    }
  }
  return { kind: "group", readers };
}

export function findFirstUnreadMessageId(
  messages: readonly PavraFamilyMessage[],
  initialLastReadSeq: number,
  selfActorId: PavraFamilyHumanActorId | null,
): string | null {
  if (initialLastReadSeq <= 0) return null;
  for (const message of messages) {
    if (message.seq > initialLastReadSeq && message.author.id !== selfActorId) {
      return message.id;
    }
  }
  return null;
}

export interface ShareableSideChatExcerpt {
  readonly id: string;
  readonly messageId: string;
  readonly role: "user" | "assistant";
  readonly label: string;
  readonly text: string;
}

export interface ShareableSideChatFile {
  readonly key: string;
  readonly itemId: TurnItemId;
  readonly attachmentId: string;
  readonly name: string;
  readonly mimeType: PavraFamilySharedFileMimeType;
  readonly sizeBytes: number;
}

function isAllowlistedSharedAttachment(
  attachment: ChatAttachment,
): attachment is ChatAttachment & { readonly mimeType: PavraFamilySharedFileMimeType } {
  if (attachment.type !== "image" && attachment.type !== "file") return false;
  if (attachment.sizeBytes < 1 || attachment.sizeBytes > PAVRA_FAMILY_SHARED_FILE_MAX_BYTES) {
    return false;
  }
  return ALLOWED_SHARED_MIME_SET.has(attachment.mimeType.trim().toLowerCase());
}

export function extractShareableSideChatItems(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  options: {
    readonly sourceThreadId: ThreadId;
    readonly ownerLabel: string;
    readonly assistantLabel: string;
  },
): {
  readonly excerpts: readonly ShareableSideChatExcerpt[];
  readonly files: readonly ShareableSideChatFile[];
} {
  const excerpts: Array<ShareableSideChatExcerpt> = [];
  const files: Array<ShareableSideChatFile> = [];
  const seenFileKeys = new Set<string>();

  for (const projected of items) {
    if (!isLocalWorkspaceMessage(projected, options.sourceThreadId)) continue;
    const { item } = projected;
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    if (item.type === "assistant_message" && item.streaming) continue;

    const cleanText = sanitizeMultilineExcerptDraft(item.text, PAVRA_FAMILY_EXCERPT_MAX_CHARS);
    if (cleanText.length > 0) {
      excerpts.push({
        id: projected.sourceItemId,
        messageId: item.messageId,
        role: item.type === "user_message" ? "user" : "assistant",
        label: item.type === "user_message" ? options.ownerLabel : options.assistantLabel,
        text: cleanText,
      });
    }

    const attachments = item.attachments ?? [];
    for (const attachment of attachments) {
      if (!isAllowlistedSharedAttachment(attachment)) continue;
      const key = `${projected.sourceItemId}:${attachment.id}`;
      if (seenFileKeys.has(key)) continue;
      seenFileKeys.add(key);
      files.push({
        key,
        itemId: projected.sourceItemId,
        attachmentId: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType.trim().toLowerCase() as PavraFamilySharedFileMimeType,
        sizeBytes: attachment.sizeBytes,
      });
    }
  }

  return { excerpts, files };
}

export function formatFamilyByteSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function sanitizeFamilyDownloadFilename(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001F\u007F/\\:*?"<>|]/g, "_").trim();
  if (cleaned.length === 0 || /^\.+$/.test(cleaned)) {
    return "family-file";
  }
  return cleaned.slice(0, 180);
}
