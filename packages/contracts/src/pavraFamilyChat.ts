import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  isNonBlank,
} from "./baseSchemas.ts";
import {
  PavraTaskDeliveryName,
  PavraTaskStatus,
  PavraWorkerKind,
  PavraWorkerName,
} from "./pavraAssistant.ts";
import { PAVRA_FAMILY_NAME_MAX, PavraFamilyAvatar, PavraFamilyErrorCode } from "./pavraFamily.ts";

export const PAVRA_FAMILY_CHAT_WS_PATH = "/ws/pavra-family";
export const PAVRA_FAMILY_FILE_PATH = "/api/pavra/family/file";
export const PAVRA_FAMILY_CHAT_PROTOCOL_VERSION = 1 as const;
export const PAVRA_FAMILY_CHAT_CAPABILITY = "family-chat-v1" as const;
export const PAVRA_FAMILY_WORKERS_CAPABILITY = "family-workers-v1" as const;

export const PAVRA_FAMILY_WS_MAX_CLIENT_FRAME_BYTES = 64 * 1024;
export const PAVRA_FAMILY_WS_MAX_SERVER_FRAME_BYTES = 512 * 1024;
export const PAVRA_FAMILY_WS_PROOF_MAX_CHARS = 4_096;
export const PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED = 4001;
export const PAVRA_FAMILY_WS_CLOSE_REPLACED = 4002;
export const PAVRA_FAMILY_WS_CLOSE_REVOKED = 4003;

export const PAVRA_FAMILY_FILE_REQ_MAX_BYTES = 2 * 1024;
export const PAVRA_FAMILY_SHARED_FILE_MAX_BYTES = 2 * 1024 * 1024;
const PAVRA_FAMILY_SHARED_FILE_BASE64_MAX_CHARS =
  Math.ceil(PAVRA_FAMILY_SHARED_FILE_MAX_BYTES / 3) * 4;
export const PAVRA_FAMILY_FILES_TOTAL_MAX_BYTES = 64 * 1024 * 1024;
export const PAVRA_FAMILY_SHARED_FILES_MAX = 4;
export const PAVRA_FAMILY_SHARED_EXCERPTS_MAX = 6;
export const PAVRA_FAMILY_EXCERPT_MAX_CHARS = 2_000;
export const PAVRA_FAMILY_EXCERPT_LABEL_MAX_CHARS = 80;
export const PAVRA_FAMILY_SEED_QUOTE_MAX_CHARS = 500;
export const PAVRA_FAMILY_MESSAGE_MAX_CHARS = 8_000;
export const PAVRA_FAMILY_MESSAGE_PREVIEW_MAX_CHARS = 160;
export const PAVRA_FAMILY_ROOM_TITLE_MAX = 80;
export const PAVRA_FAMILY_ROOMS_MAX = 128;
export const PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX = 33;
export const PAVRA_FAMILY_ROOM_WORKERS_MAX = 8;
export const PAVRA_FAMILY_ATTACHABLE_WORKERS_MAX = 64;
export const PAVRA_FAMILY_WORKER_MACHINE_NAME_MAX = 80;
export const PAVRA_FAMILY_ROOM_MESSAGES_MAX = 2_000;
export const PAVRA_FAMILY_MENTIONS_MAX = 8;
export const PAVRA_FAMILY_INVOCABLE_MENTIONS_MAX = 1;
const PAVRA_FAMILY_MENTION_CANDIDATES_MAX = 48;
export const PAVRA_FAMILY_PAGE_MAX = 50;
export const PAVRA_FAMILY_PAGE_MAX_BYTES = 256 * 1024;

export const PAVRA_FAMILY_SHARED_FILE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "text/plain",
  "application/pdf",
  "text/csv",
  "application/json",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
] as const;

const PAVRA_FAMILY_WS_PROOF_PREFIX = "pavra-family-ws-v1:";
const PAVRA_FAMILY_FILE_PROOF_PREFIX = "pavra-family-file-v1:";

export function pavraFamilyWsProofInput(hostId: string, deviceId: string, nonce: string): string {
  return `${PAVRA_FAMILY_WS_PROOF_PREFIX}${hostId}:${deviceId}:${nonce}`;
}

export function pavraFamilyFileProofInput(rawBody: string): string {
  return `${PAVRA_FAMILY_FILE_PROOF_PREFIX}${rawBody}`;
}

const SAFE_SINGLE_LINE_RAW =
  /^[^\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]*$/u;
export const PAVRA_FAMILY_SAFE_SINGLE_LINE_PATTERN =
  /^[^\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]+$/u;
// Allows \n, \t, and emoji ZWJ (\u200D); rejects NUL, C0/C1, CR, soft hyphen, ZWSP, BiDi, and BOM.
export const PAVRA_FAMILY_SAFE_MULTILINE_PATTERN =
  /^[^\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]+$/u;

const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const HEX64_PATTERN = /^[a-f0-9]{64}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const CAPABILITY_TOKEN_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DISALLOWED_MENTION_PREFIX_CHAR = /[A-Za-z0-9._/%+-]/;

const isIsoUtcDateTime = Schema.makeFilter(
  (value: string) => {
    if (!ISO_UTC_PATTERN.test(value)) return false;
    const parsed = DateTime.make(value);
    return (
      Option.isSome(parsed) && DateTime.formatIso(parsed.value).slice(0, 19) === value.slice(0, 19)
    );
  },
  { expected: "an ISO UTC date-time string" },
);

const familyUtcTime = Schema.String.check(isIsoUtcDateTime);
const familyUuid = Schema.String.check(Schema.isUUID());
const familyHex64 = Schema.String.check(Schema.isPattern(HEX64_PATTERN));

const boundedSingleLineSafeText = (maxLength: number) =>
  Schema.String.check(Schema.isPattern(SAFE_SINGLE_LINE_RAW)).pipe(
    Schema.decodeTo(
      TrimmedNonEmptyString.check(
        Schema.isMaxLength(maxLength),
        Schema.isPattern(PAVRA_FAMILY_SAFE_SINGLE_LINE_PATTERN),
      ),
    ),
  );

// Preserves exact character indices so mention offsets remain aligned with `text`.
const boundedMultilineSafeText = (maxLength: number) =>
  Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxLength),
    isNonBlank,
    Schema.isPattern(PAVRA_FAMILY_SAFE_MULTILINE_PATTERN),
  );

export const PavraFamilyRoomId = familyUuid;
export type PavraFamilyRoomId = typeof PavraFamilyRoomId.Type;

export const PavraFamilyMessageId = familyUuid;
export type PavraFamilyMessageId = typeof PavraFamilyMessageId.Type;

export const PavraFamilyInvocationId = familyUuid;
export type PavraFamilyInvocationId = typeof PavraFamilyInvocationId.Type;

export const PavraFamilySharedFileId = familyUuid;
export type PavraFamilySharedFileId = typeof PavraFamilySharedFileId.Type;

export const PavraFamilySharedExcerptId = familyUuid;
export type PavraFamilySharedExcerptId = typeof PavraFamilySharedExcerptId.Type;

export const PavraFamilyClientMessageId = familyUuid;
export type PavraFamilyClientMessageId = typeof PavraFamilyClientMessageId.Type;

export const PavraFamilyRoomKind = Schema.Literals(["direct-pavra", "dm", "group", "topic"]);
export type PavraFamilyRoomKind = typeof PavraFamilyRoomKind.Type;

export const PavraFamilyActorKind = Schema.Literals(["owner", "member", "pavra", "worker"]);
export type PavraFamilyActorKind = typeof PavraFamilyActorKind.Type;

export const PavraFamilyHumanActorId = Schema.Union([Schema.Literal("owner"), familyUuid]);
export type PavraFamilyHumanActorId = typeof PavraFamilyHumanActorId.Type;

export const PavraFamilyActorId = Schema.Union([
  Schema.Literal("owner"),
  Schema.Literal("pavra"),
  familyUuid,
  familyHex64,
]);
export type PavraFamilyActorId = typeof PavraFamilyActorId.Type;

export const PavraFamilyWorkerMachineName = boundedSingleLineSafeText(
  PAVRA_FAMILY_WORKER_MACHINE_NAME_MAX,
);
export type PavraFamilyWorkerMachineName = typeof PavraFamilyWorkerMachineName.Type;

// Safe owner-only attachable worker summary: never exposes workspaceRoot, projectId, threadId, or secrets.
export const PavraFamilyAttachableWorker = Schema.Struct({
  workerId: familyHex64,
  workerName: PavraWorkerName,
  machineName: PavraFamilyWorkerMachineName,
  status: PavraTaskStatus,
  kind: PavraWorkerKind,
});
export type PavraFamilyAttachableWorker = typeof PavraFamilyAttachableWorker.Type;

// Safe room-visible attached worker projection: never exposes private paths, thread IDs, or pending approvals.
// `machineName` is populated for the owner and omitted for non-owner family members.
export const PavraFamilyRoomWorker = Schema.Struct({
  workerId: familyHex64,
  workerName: PavraWorkerName,
  machineName: Schema.optionalKey(PavraFamilyWorkerMachineName),
  allowMemberMentions: Schema.Boolean,
  joinedAfterSeq: NonNegativeInt,
  joinedAt: familyUtcTime,
});
export type PavraFamilyRoomWorker = typeof PavraFamilyRoomWorker.Type;

export const PavraFamilyDisplayName = boundedSingleLineSafeText(PAVRA_FAMILY_NAME_MAX);
export type PavraFamilyDisplayName = typeof PavraFamilyDisplayName.Type;

export const PavraFamilyRoomTitle = boundedSingleLineSafeText(PAVRA_FAMILY_ROOM_TITLE_MAX);
export type PavraFamilyRoomTitle = typeof PavraFamilyRoomTitle.Type;

export const PavraFamilyExcerptLabel = boundedSingleLineSafeText(
  PAVRA_FAMILY_EXCERPT_LABEL_MAX_CHARS,
);
export type PavraFamilyExcerptLabel = typeof PavraFamilyExcerptLabel.Type;

export const PavraFamilyMessagePreview = boundedSingleLineSafeText(
  PAVRA_FAMILY_MESSAGE_PREVIEW_MAX_CHARS,
);
export type PavraFamilyMessagePreview = typeof PavraFamilyMessagePreview.Type;

export const PavraFamilyMessageText = boundedMultilineSafeText(PAVRA_FAMILY_MESSAGE_MAX_CHARS);
export type PavraFamilyMessageText = typeof PavraFamilyMessageText.Type;

export const PavraFamilyExcerptText = boundedMultilineSafeText(PAVRA_FAMILY_EXCERPT_MAX_CHARS);
export type PavraFamilyExcerptText = typeof PavraFamilyExcerptText.Type;

export const PavraFamilySeedQuote = boundedMultilineSafeText(PAVRA_FAMILY_SEED_QUOTE_MAX_CHARS);
export type PavraFamilySeedQuote = typeof PavraFamilySeedQuote.Type;

export const PavraFamilySharedFileMimeType = Schema.Literals(PAVRA_FAMILY_SHARED_FILE_MIME_TYPES);
export type PavraFamilySharedFileMimeType = typeof PavraFamilySharedFileMimeType.Type;

export const PavraFamilyActorRef = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("owner"),
    id: Schema.Literal("owner"),
    name: PavraFamilyDisplayName,
    avatar: PavraFamilyAvatar,
  }),
  Schema.Struct({
    kind: Schema.Literal("member"),
    id: familyUuid,
    name: PavraFamilyDisplayName,
    avatar: PavraFamilyAvatar,
  }),
  Schema.Struct({
    kind: Schema.Literal("pavra"),
    id: Schema.Literal("pavra"),
    name: PavraFamilyDisplayName,
    avatar: PavraFamilyAvatar,
  }),
  Schema.Struct({
    kind: Schema.Literal("worker"),
    id: familyHex64,
    name: PavraWorkerName,
    avatar: Schema.Null,
    machineName: Schema.optionalKey(PavraFamilyWorkerMachineName),
  }),
]);
export type PavraFamilyActorRef = typeof PavraFamilyActorRef.Type;

// Public identity projection only: never exposes devices, thumbprints, or invites.
export const PavraFamilyDirectoryEntry = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("owner"),
    id: Schema.Literal("owner"),
    name: PavraFamilyDisplayName,
    avatar: PavraFamilyAvatar,
  }),
  Schema.Struct({
    kind: Schema.Literal("member"),
    id: familyUuid,
    name: PavraFamilyDisplayName,
    avatar: PavraFamilyAvatar,
  }),
]);
export type PavraFamilyDirectoryEntry = typeof PavraFamilyDirectoryEntry.Type;

export const PavraFamilyMentionTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("human"),
    actorId: PavraFamilyHumanActorId,
  }),
  Schema.Struct({
    kind: Schema.Literal("pavra"),
    targetId: Schema.Literal("pavra"),
  }),
  Schema.Struct({
    kind: Schema.Literal("worker"),
    workerId: familyHex64,
  }),
  // Reserved for legacy Phase 4 machine supervisors; server rejects with 403 denied.
  Schema.Struct({
    kind: Schema.Literal("machine"),
    machineId: familyHex64,
  }),
]);
export type PavraFamilyMentionTarget = typeof PavraFamilyMentionTarget.Type;

const mentionSpanFields = {
  offset: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: PAVRA_FAMILY_MESSAGE_MAX_CHARS - 2 })),
  ),
  length: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: PAVRA_FAMILY_MESSAGE_MAX_CHARS })),
  ),
};

const hasValidOptionalSpan = Schema.makeFilter(
  (mention: { readonly offset?: number; readonly length?: number }) => {
    const hasOffset = mention.offset !== undefined;
    const hasLength = mention.length !== undefined;
    if (hasOffset !== hasLength) return false;
    if (hasOffset && hasLength) {
      return mention.offset! + mention.length! <= PAVRA_FAMILY_MESSAGE_MAX_CHARS;
    }
    return true;
  },
  { expected: "mention offset and length must both be present and within message bounds" },
);

// Client input intentionally omits `displayLabel`; server stamps authoritative labels on messages.
export const PavraFamilyMentionInput = Schema.Struct({
  target: PavraFamilyMentionTarget,
  ...mentionSpanFields,
}).check(hasValidOptionalSpan);
export type PavraFamilyMentionInput = typeof PavraFamilyMentionInput.Type;

export const PavraFamilyMentionDisplayLabel = Schema.Union([
  PavraFamilyDisplayName,
  PavraWorkerName,
]);
export type PavraFamilyMentionDisplayLabel = typeof PavraFamilyMentionDisplayLabel.Type;

export const PavraFamilyMention = Schema.Struct({
  target: PavraFamilyMentionTarget,
  displayLabel: PavraFamilyMentionDisplayLabel,
  ...mentionSpanFields,
}).check(hasValidOptionalSpan);
export type PavraFamilyMention = typeof PavraFamilyMention.Type;

export const PavraFamilyMentionCandidate = Schema.Struct({
  target: PavraFamilyMentionTarget,
  label: PavraFamilyMentionDisplayLabel,
  avatar: PavraFamilyAvatar,
  invocable: Schema.Boolean,
  machineName: Schema.optionalKey(PavraFamilyWorkerMachineName),
});
export type PavraFamilyMentionCandidate = typeof PavraFamilyMentionCandidate.Type;

export const PavraFamilySharedExcerptInput = Schema.Struct({
  label: PavraFamilyExcerptLabel,
  text: PavraFamilyExcerptText,
});
export type PavraFamilySharedExcerptInput = typeof PavraFamilySharedExcerptInput.Type;

export const PavraFamilySharedExcerpt = Schema.Struct({
  id: PavraFamilySharedExcerptId,
  label: PavraFamilyExcerptLabel,
  text: PavraFamilyExcerptText,
});
export type PavraFamilySharedExcerpt = typeof PavraFamilySharedExcerpt.Type;

export const PavraFamilyShareFileRef = Schema.Struct({
  itemId: TurnItemId,
  attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
});
export type PavraFamilyShareFileRef = typeof PavraFamilyShareFileRef.Type;

export const PavraFamilySharedFile = Schema.Struct({
  id: PavraFamilySharedFileId,
  name: PavraTaskDeliveryName,
  mimeType: PavraFamilySharedFileMimeType,
  sizeBytes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: PAVRA_FAMILY_SHARED_FILE_MAX_BYTES }),
  ),
  sha256: familyHex64,
});
export type PavraFamilySharedFile = typeof PavraFamilySharedFile.Type;

// Compact summary for `sync` so worst-case 128 rooms stay comfortably below the 512 KiB WS cap.
export const PavraFamilyRoomOriginSummary = Schema.NullOr(
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("room-topic"),
      sourceRoomTitle: PavraFamilyRoomTitle,
      hasSeedQuote: Schema.Boolean,
    }),
    Schema.Struct({
      kind: Schema.Literal("owner-excerpt"),
      excerptCount: Schema.Int.check(
        Schema.isBetween({ minimum: 0, maximum: PAVRA_FAMILY_SHARED_EXCERPTS_MAX }),
      ),
      fileCount: Schema.Int.check(
        Schema.isBetween({ minimum: 0, maximum: PAVRA_FAMILY_SHARED_FILES_MAX }),
      ),
    }).check(
      Schema.makeFilter((summary) => summary.excerptCount + summary.fileCount >= 1, {
        expected: "owner-excerpt originSummary must have at least one excerpt or file",
      }),
    ),
  ]),
);
export type PavraFamilyRoomOriginSummary = typeof PavraFamilyRoomOriginSummary.Type;

// Full origin returned on `getMessages` and room mutations; never exposes private thread/cwd refs.
export const PavraFamilyRoomOrigin = Schema.NullOr(
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("room-topic"),
      sourceRoomTitle: PavraFamilyRoomTitle,
      seedQuote: Schema.NullOr(PavraFamilySeedQuote),
    }),
    Schema.Struct({
      kind: Schema.Literal("owner-excerpt"),
      excerpts: Schema.Array(PavraFamilySharedExcerpt).check(
        Schema.isMaxLength(PAVRA_FAMILY_SHARED_EXCERPTS_MAX),
      ),
      files: Schema.Array(PavraFamilySharedFile).check(
        Schema.isMaxLength(PAVRA_FAMILY_SHARED_FILES_MAX),
      ),
    }).check(
      Schema.makeFilter((origin) => origin.excerpts.length + origin.files.length >= 1, {
        expected: "owner-excerpt origin must include at least one excerpt or file",
      }),
    ),
  ]),
);
export type PavraFamilyRoomOrigin = typeof PavraFamilyRoomOrigin.Type;

export const PavraFamilyReadCursor = Schema.Struct({
  actorId: PavraFamilyHumanActorId,
  lastReadSeq: NonNegativeInt,
  readAt: familyUtcTime,
});
export type PavraFamilyReadCursor = typeof PavraFamilyReadCursor.Type;

export const PavraFamilySelfReadCursor = Schema.Struct({
  roomId: PavraFamilyRoomId,
  lastReadSeq: NonNegativeInt,
  readAt: familyUtcTime,
});
export type PavraFamilySelfReadCursor = typeof PavraFamilySelfReadCursor.Type;

const uniqueParticipantIds = (minLength: number) =>
  Schema.Array(PavraFamilyHumanActorId).check(
    Schema.isMinLength(minLength),
    Schema.isMaxLength(PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX),
    Schema.makeFilter((ids: ReadonlyArray<string>) => new Set(ids).size === ids.length, {
      expected: "unique participantIds",
    }),
  );

const uniqueRoomWorkers = Schema.Array(PavraFamilyRoomWorker).check(
  Schema.isMaxLength(PAVRA_FAMILY_ROOM_WORKERS_MAX),
  Schema.makeFilter(
    (workers: ReadonlyArray<PavraFamilyRoomWorker>) =>
      new Set(workers.map((worker) => worker.workerId)).size === workers.length,
    { expected: "unique workerId entries in room workers" },
  ),
);

const roomSummaryFields = {
  id: PavraFamilyRoomId,
  kind: PavraFamilyRoomKind,
  title: PavraFamilyRoomTitle,
  participantIds: uniqueParticipantIds(1),
  createdBy: PavraFamilyActorId,
  createdAt: familyUtcTime,
  lastActivityAt: familyUtcTime,
  lastSeq: NonNegativeInt,
  lastMessagePreview: Schema.NullOr(PavraFamilyMessagePreview),
  assistantEnabled: Schema.Boolean,
  readOnly: Schema.Boolean,
  originSummary: PavraFamilyRoomOriginSummary,
  // Omitted when empty so rooms without attached workers remain byte-for-byte compatible with 2.11.0 clients.
  workers: Schema.optionalKey(uniqueRoomWorkers),
};

export const PavraFamilyRoomSummary = Schema.Struct(roomSummaryFields);
export type PavraFamilyRoomSummary = typeof PavraFamilyRoomSummary.Type;

export const PavraFamilyRoomDetail = Schema.Struct({
  ...roomSummaryFields,
  origin: PavraFamilyRoomOrigin,
  readCursors: Schema.Array(PavraFamilyReadCursor).check(
    Schema.isMaxLength(PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX),
    Schema.makeFilter(
      (cursors: ReadonlyArray<PavraFamilyReadCursor>) =>
        new Set(cursors.map((cursor) => cursor.actorId)).size === cursors.length,
      { expected: "unique actorId entries in readCursors" },
    ),
  ),
  mentionCandidates: Schema.Array(PavraFamilyMentionCandidate).check(
    Schema.isMaxLength(PAVRA_FAMILY_MENTION_CANDIDATES_MAX),
  ),
});
export type PavraFamilyRoomDetail = typeof PavraFamilyRoomDetail.Type;

export const PavraFamilyInvocationStatus = Schema.Literals([
  "queued",
  "running",
  "completed",
  "failed",
]);
export type PavraFamilyInvocationStatus = typeof PavraFamilyInvocationStatus.Type;

export const PavraFamilyInvocation = Schema.Struct({
  id: PavraFamilyInvocationId,
  roomId: PavraFamilyRoomId,
  triggerMessageId: PavraFamilyMessageId,
  targetKind: Schema.Literals(["pavra", "worker"]),
  workerId: Schema.optionalKey(familyHex64),
  workerName: Schema.optionalKey(PavraWorkerName),
  status: PavraFamilyInvocationStatus,
  replyMessageId: Schema.NullOr(PavraFamilyMessageId),
  errorCode: Schema.NullOr(PavraFamilyErrorCode),
  createdAt: familyUtcTime,
  updatedAt: familyUtcTime,
}).check(
  Schema.makeFilter(
    (invocation) =>
      invocation.targetKind === "pavra"
        ? invocation.workerId === undefined && invocation.workerName === undefined
        : invocation.workerId !== undefined && invocation.workerName !== undefined,
    {
      expected:
        "worker invocations must include workerId and workerName; pavra invocations must omit them",
    },
  ),
);
export type PavraFamilyInvocation = typeof PavraFamilyInvocation.Type;

export const PavraFamilyMessage = Schema.Struct({
  id: PavraFamilyMessageId,
  roomId: PavraFamilyRoomId,
  seq: PositiveInt,
  clientMessageId: Schema.NullOr(PavraFamilyClientMessageId),
  author: PavraFamilyActorRef,
  text: PavraFamilyMessageText,
  mentions: Schema.Array(PavraFamilyMention).check(Schema.isMaxLength(PAVRA_FAMILY_MENTIONS_MAX)),
  replyToMessageId: Schema.NullOr(PavraFamilyMessageId),
  invocationId: Schema.NullOr(PavraFamilyInvocationId),
  createdAt: familyUtcTime,
}).check(
  Schema.makeFilter(
    (message) =>
      (message.author.kind !== "pavra" && message.author.kind !== "worker") ||
      message.mentions.length === 0,
    {
      expected: "non-human messages must not carry mentions",
    },
  ),
);
export type PavraFamilyMessage = typeof PavraFamilyMessage.Type;

function mentionTargetKey(target: PavraFamilyMentionTarget): string {
  switch (target.kind) {
    case "human":
      return `human:${target.actorId}`;
    case "pavra":
      return `pavra:${target.targetId}`;
    case "worker":
      return `worker:${target.workerId}`;
    case "machine":
      return `machine:${target.machineId}`;
  }
}

const hasValidSendMessageMentions = Schema.makeFilter(
  (input: { readonly text: string; readonly mentions: ReadonlyArray<PavraFamilyMentionInput> }) => {
    const seenTargets = new Set<string>();
    let invocableCount = 0;
    let previousEnd = 0;
    for (const mention of input.mentions) {
      const key = mentionTargetKey(mention.target);
      if (seenTargets.has(key)) return false;
      seenTargets.add(key);
      if (mention.target.kind !== "human") {
        invocableCount += 1;
        if (invocableCount > PAVRA_FAMILY_INVOCABLE_MENTIONS_MAX) return false;
      }
      if (mention.offset !== undefined && mention.length !== undefined) {
        if (mention.offset < previousEnd) return false;
        const end = mention.offset + mention.length;
        if (end > input.text.length) return false;
        if (input.text[mention.offset] !== "@") return false;
        if (
          mention.offset > 0 &&
          DISALLOWED_MENTION_PREFIX_CHAR.test(input.text[mention.offset - 1]!)
        ) {
          return false;
        }
        previousEnd = end;
      }
    }
    return true;
  },
  { expected: "unique mentions with at most one AI target and valid non-overlapping @ spans" },
);

const syncCommand = Schema.Struct({
  command: Schema.Literal("sync"),
});

const getMessagesCommand = Schema.Struct({
  command: Schema.Literal("getMessages"),
  roomId: PavraFamilyRoomId,
  beforeSeq: Schema.optionalKey(PositiveInt),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: PAVRA_FAMILY_PAGE_MAX })),
  ),
});

const createDmCommand = Schema.Struct({
  command: Schema.Literal("createDm"),
  peerActorId: PavraFamilyHumanActorId,
});

const createGroupCommand = Schema.Struct({
  command: Schema.Literal("createGroup"),
  title: PavraFamilyRoomTitle,
  participantIds: uniqueParticipantIds(1),
});

const createTopicCommand = Schema.Struct({
  command: Schema.Literal("createTopic"),
  sourceRoomId: PavraFamilyRoomId,
  title: PavraFamilyRoomTitle,
  participantIds: uniqueParticipantIds(1),
  seedMessageId: Schema.optionalKey(PavraFamilyMessageId),
  seedQuote: Schema.optionalKey(PavraFamilySeedQuote),
  assistantEnabled: Schema.optionalKey(Schema.Boolean),
});

const sendMessageCommand = Schema.Struct({
  command: Schema.Literal("sendMessage"),
  roomId: PavraFamilyRoomId,
  clientMessageId: PavraFamilyClientMessageId,
  text: PavraFamilyMessageText,
  mentions: Schema.Array(PavraFamilyMentionInput).check(
    Schema.isMaxLength(PAVRA_FAMILY_MENTIONS_MAX),
  ),
  replyToMessageId: Schema.optionalKey(PavraFamilyMessageId),
}).check(hasValidSendMessageMentions);

const markReadCommand = Schema.Struct({
  command: Schema.Literal("markRead"),
  roomId: PavraFamilyRoomId,
  lastReadSeq: NonNegativeInt,
});

const leaveRoomCommand = Schema.Struct({
  command: Schema.Literal("leaveRoom"),
  roomId: PavraFamilyRoomId,
});

export const PavraFamilyChatMemberCommand = Schema.Union([
  syncCommand,
  getMessagesCommand,
  createDmCommand,
  createGroupCommand,
  createTopicCommand,
  sendMessageCommand,
  markReadCommand,
  leaveRoomCommand,
]);
export type PavraFamilyChatMemberCommand = typeof PavraFamilyChatMemberCommand.Type;

const ownerSyncCommand = Schema.Struct({
  command: Schema.Literal("sync"),
  supportsWorkers: Schema.optionalKey(Schema.Literal(true)),
});

const ownerGetMessagesCommand = Schema.Struct({
  command: Schema.Literal("getMessages"),
  roomId: PavraFamilyRoomId,
  beforeSeq: Schema.optionalKey(PositiveInt),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: PAVRA_FAMILY_PAGE_MAX })),
  ),
  supportsWorkers: Schema.optionalKey(Schema.Literal(true)),
});

const setAssistantEnabledCommand = Schema.Struct({
  command: Schema.Literal("setAssistantEnabled"),
  roomId: PavraFamilyRoomId,
  enabled: Schema.Boolean,
  supportsWorkers: Schema.optionalKey(Schema.Literal(true)),
});

const updateGroupParticipantsCommand = Schema.Struct({
  command: Schema.Literal("updateGroupParticipants"),
  roomId: PavraFamilyRoomId,
  participantIds: uniqueParticipantIds(1),
  supportsWorkers: Schema.optionalKey(Schema.Literal(true)),
});

const shareSideChatCommand = Schema.Struct({
  command: Schema.Literal("shareSideChat"),
  sourceThreadId: ThreadId,
  title: PavraFamilyRoomTitle,
  participantIds: uniqueParticipantIds(1),
  excerpts: Schema.Array(PavraFamilySharedExcerptInput).check(
    Schema.isMaxLength(PAVRA_FAMILY_SHARED_EXCERPTS_MAX),
  ),
  files: Schema.Array(PavraFamilyShareFileRef).check(
    Schema.isMaxLength(PAVRA_FAMILY_SHARED_FILES_MAX),
  ),
  assistantEnabled: Schema.Boolean,
  confirmed: Schema.Literal(true),
}).check(
  Schema.makeFilter((input) => input.excerpts.length + input.files.length >= 1, {
    expected: "shareSideChat must include at least one excerpt or file",
  }),
);

const readFileCommand = Schema.Struct({
  command: Schema.Literal("readFile"),
  roomId: PavraFamilyRoomId,
  fileId: PavraFamilySharedFileId,
});

const listAttachableWorkersCommand = Schema.Struct({
  command: Schema.Literal("listAttachableWorkers"),
});

const addRoomWorkerCommand = Schema.Struct({
  command: Schema.Literal("addRoomWorker"),
  roomId: PavraFamilyRoomId,
  workerId: familyHex64,
  allowMemberMentions: Schema.optionalKey(Schema.Boolean),
});

const removeRoomWorkerCommand = Schema.Struct({
  command: Schema.Literal("removeRoomWorker"),
  roomId: PavraFamilyRoomId,
  workerId: familyHex64,
});

const setRoomWorkerPermissionsCommand = Schema.Struct({
  command: Schema.Literal("setRoomWorkerPermissions"),
  roomId: PavraFamilyRoomId,
  workerId: familyHex64,
  allowMemberMentions: Schema.Boolean,
});

export const PavraFamilyChatOwnerCommand = Schema.Union([
  ownerSyncCommand,
  ownerGetMessagesCommand,
  createDmCommand,
  createGroupCommand,
  createTopicCommand,
  sendMessageCommand,
  markReadCommand,
  leaveRoomCommand,
  setAssistantEnabledCommand,
  updateGroupParticipantsCommand,
  shareSideChatCommand,
  readFileCommand,
  listAttachableWorkersCommand,
  addRoomWorkerCommand,
  removeRoomWorkerCommand,
  setRoomWorkerPermissionsCommand,
]);
export type PavraFamilyChatOwnerCommand = typeof PavraFamilyChatOwnerCommand.Type;

export const PavraFamilyChatOwnerSubscribeInput = Schema.Struct({
  supportsWorkers: Schema.optionalKey(Schema.Literal(true)),
});
export type PavraFamilyChatOwnerSubscribeInput = typeof PavraFamilyChatOwnerSubscribeInput.Type;

const uniqueDirectoryEntries = Schema.Array(PavraFamilyDirectoryEntry).check(
  Schema.isMaxLength(PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX),
  Schema.makeFilter(
    (entries: ReadonlyArray<PavraFamilyDirectoryEntry>) =>
      new Set(entries.map((entry) => entry.id)).size === entries.length,
    { expected: "unique actor ids in directory" },
  ),
);

export const PavraFamilyChatSyncResult = Schema.Struct({
  command: Schema.Literal("sync"),
  selfActorId: PavraFamilyHumanActorId,
  directory: uniqueDirectoryEntries,
  rooms: Schema.Array(PavraFamilyRoomSummary).check(
    Schema.isMaxLength(PAVRA_FAMILY_ROOMS_MAX),
    Schema.makeFilter(
      (rooms: ReadonlyArray<PavraFamilyRoomSummary>) =>
        new Set(rooms.map((room) => room.id)).size === rooms.length,
      { expected: "unique room ids in sync" },
    ),
  ),
  readCursors: Schema.Array(PavraFamilySelfReadCursor).check(
    Schema.isMaxLength(PAVRA_FAMILY_ROOMS_MAX),
    Schema.makeFilter(
      (cursors: ReadonlyArray<PavraFamilySelfReadCursor>) =>
        new Set(cursors.map((cursor) => cursor.roomId)).size === cursors.length,
      { expected: "unique roomId entries in readCursors" },
    ),
  ),
  activeInvocations: Schema.Array(PavraFamilyInvocation).check(
    Schema.isMaxLength(PAVRA_FAMILY_ROOMS_MAX),
  ),
});
export type PavraFamilyChatSyncResult = typeof PavraFamilyChatSyncResult.Type;

export const PavraFamilyChatMessagesResult = Schema.Struct({
  command: Schema.Literal("getMessages"),
  room: PavraFamilyRoomDetail,
  messages: Schema.Array(PavraFamilyMessage).check(Schema.isMaxLength(PAVRA_FAMILY_PAGE_MAX)),
  invocations: Schema.Array(PavraFamilyInvocation).check(Schema.isMaxLength(PAVRA_FAMILY_PAGE_MAX)),
  hasMore: Schema.Boolean,
  nextBeforeSeq: Schema.NullOr(PositiveInt),
});
export type PavraFamilyChatMessagesResult = typeof PavraFamilyChatMessagesResult.Type;

export const PavraFamilyChatCreateDmResult = Schema.Struct({
  command: Schema.Literal("createDm"),
  room: PavraFamilyRoomDetail,
});
export type PavraFamilyChatCreateDmResult = typeof PavraFamilyChatCreateDmResult.Type;

export const PavraFamilyChatCreateGroupResult = Schema.Struct({
  command: Schema.Literal("createGroup"),
  room: PavraFamilyRoomDetail,
});
export type PavraFamilyChatCreateGroupResult = typeof PavraFamilyChatCreateGroupResult.Type;

export const PavraFamilyChatCreateTopicResult = Schema.Struct({
  command: Schema.Literal("createTopic"),
  room: PavraFamilyRoomDetail,
});
export type PavraFamilyChatCreateTopicResult = typeof PavraFamilyChatCreateTopicResult.Type;

export const PavraFamilyChatSendMessageResult = Schema.Struct({
  command: Schema.Literal("sendMessage"),
  message: PavraFamilyMessage,
  invocation: Schema.NullOr(PavraFamilyInvocation),
  deduplicated: Schema.Boolean,
});
export type PavraFamilyChatSendMessageResult = typeof PavraFamilyChatSendMessageResult.Type;

export const PavraFamilyChatMarkReadResult = Schema.Struct({
  command: Schema.Literal("markRead"),
  roomId: PavraFamilyRoomId,
  lastReadSeq: NonNegativeInt,
  readAt: familyUtcTime,
});
export type PavraFamilyChatMarkReadResult = typeof PavraFamilyChatMarkReadResult.Type;

export const PavraFamilyChatLeaveRoomResult = Schema.Struct({
  command: Schema.Literal("leaveRoom"),
  roomId: PavraFamilyRoomId,
});
export type PavraFamilyChatLeaveRoomResult = typeof PavraFamilyChatLeaveRoomResult.Type;

export const PavraFamilyChatMemberResult = Schema.Union([
  PavraFamilyChatSyncResult,
  PavraFamilyChatMessagesResult,
  PavraFamilyChatCreateDmResult,
  PavraFamilyChatCreateGroupResult,
  PavraFamilyChatCreateTopicResult,
  PavraFamilyChatSendMessageResult,
  PavraFamilyChatMarkReadResult,
  PavraFamilyChatLeaveRoomResult,
]);
export type PavraFamilyChatMemberResult = typeof PavraFamilyChatMemberResult.Type;

export const PavraFamilyChatSetAssistantEnabledResult = Schema.Struct({
  command: Schema.Literal("setAssistantEnabled"),
  room: PavraFamilyRoomDetail,
});
export type PavraFamilyChatSetAssistantEnabledResult =
  typeof PavraFamilyChatSetAssistantEnabledResult.Type;

export const PavraFamilyChatUpdateGroupParticipantsResult = Schema.Struct({
  command: Schema.Literal("updateGroupParticipants"),
  roomId: PavraFamilyRoomId,
  room: Schema.NullOr(PavraFamilyRoomDetail),
});
export type PavraFamilyChatUpdateGroupParticipantsResult =
  typeof PavraFamilyChatUpdateGroupParticipantsResult.Type;

export const PavraFamilyChatShareSideChatResult = Schema.Struct({
  command: Schema.Literal("shareSideChat"),
  room: PavraFamilyRoomDetail,
});
export type PavraFamilyChatShareSideChatResult = typeof PavraFamilyChatShareSideChatResult.Type;

export const PavraFamilyChatReadFileResult = Schema.Struct({
  command: Schema.Literal("readFile"),
  roomId: PavraFamilyRoomId,
  file: PavraFamilySharedFile,
  dataBase64: Schema.String.check(
    Schema.isMinLength(4),
    Schema.isMaxLength(PAVRA_FAMILY_SHARED_FILE_BASE64_MAX_CHARS),
    Schema.isPattern(BASE64_PATTERN),
    Schema.makeFilter((value: string) => value.length % 4 === 0, {
      expected: "a padded base64 string whose length is a multiple of 4",
    }),
  ),
});
export type PavraFamilyChatReadFileResult = typeof PavraFamilyChatReadFileResult.Type;

export const PavraFamilyChatListAttachableWorkersResult = Schema.Struct({
  command: Schema.Literal("listAttachableWorkers"),
  workers: Schema.Array(PavraFamilyAttachableWorker).check(
    Schema.isMaxLength(PAVRA_FAMILY_ATTACHABLE_WORKERS_MAX),
  ),
});
export type PavraFamilyChatListAttachableWorkersResult =
  typeof PavraFamilyChatListAttachableWorkersResult.Type;

export const PavraFamilyChatAddRoomWorkerResult = Schema.Struct({
  command: Schema.Literal("addRoomWorker"),
  room: PavraFamilyRoomDetail,
});
export type PavraFamilyChatAddRoomWorkerResult = typeof PavraFamilyChatAddRoomWorkerResult.Type;

export const PavraFamilyChatRemoveRoomWorkerResult = Schema.Struct({
  command: Schema.Literal("removeRoomWorker"),
  room: PavraFamilyRoomDetail,
});
export type PavraFamilyChatRemoveRoomWorkerResult =
  typeof PavraFamilyChatRemoveRoomWorkerResult.Type;

export const PavraFamilyChatSetRoomWorkerPermissionsResult = Schema.Struct({
  command: Schema.Literal("setRoomWorkerPermissions"),
  room: PavraFamilyRoomDetail,
});
export type PavraFamilyChatSetRoomWorkerPermissionsResult =
  typeof PavraFamilyChatSetRoomWorkerPermissionsResult.Type;

export const PavraFamilyChatOwnerResult = Schema.Union([
  PavraFamilyChatSyncResult,
  PavraFamilyChatMessagesResult,
  PavraFamilyChatCreateDmResult,
  PavraFamilyChatCreateGroupResult,
  PavraFamilyChatCreateTopicResult,
  PavraFamilyChatSendMessageResult,
  PavraFamilyChatMarkReadResult,
  PavraFamilyChatLeaveRoomResult,
  PavraFamilyChatSetAssistantEnabledResult,
  PavraFamilyChatUpdateGroupParticipantsResult,
  PavraFamilyChatShareSideChatResult,
  PavraFamilyChatReadFileResult,
  PavraFamilyChatListAttachableWorkersResult,
  PavraFamilyChatAddRoomWorkerResult,
  PavraFamilyChatRemoveRoomWorkerResult,
  PavraFamilyChatSetRoomWorkerPermissionsResult,
]);
export type PavraFamilyChatOwnerResult = typeof PavraFamilyChatOwnerResult.Type;

export const PavraFamilyFileRequest = Schema.Struct({
  hostId: familyHex64,
  deviceId: familyUuid,
  roomId: PavraFamilyRoomId,
  fileId: PavraFamilySharedFileId,
});
export type PavraFamilyFileRequest = typeof PavraFamilyFileRequest.Type;

export const PavraFamilyRoomUpsertEvent = Schema.Struct({
  type: Schema.Literal("room.upsert"),
  room: PavraFamilyRoomSummary,
});
export type PavraFamilyRoomUpsertEvent = typeof PavraFamilyRoomUpsertEvent.Type;

export const PavraFamilyRoomRemovedEvent = Schema.Struct({
  type: Schema.Literal("room.removed"),
  roomId: PavraFamilyRoomId,
});
export type PavraFamilyRoomRemovedEvent = typeof PavraFamilyRoomRemovedEvent.Type;

export const PavraFamilyMessageCreatedEvent = Schema.Struct({
  type: Schema.Literal("message.created"),
  message: PavraFamilyMessage,
  invocation: Schema.NullOr(PavraFamilyInvocation),
});
export type PavraFamilyMessageCreatedEvent = typeof PavraFamilyMessageCreatedEvent.Type;

export const PavraFamilyInvocationUpdatedEvent = Schema.Struct({
  type: Schema.Literal("invocation.updated"),
  invocation: PavraFamilyInvocation,
});
export type PavraFamilyInvocationUpdatedEvent = typeof PavraFamilyInvocationUpdatedEvent.Type;

export const PavraFamilyReadUpdatedEvent = Schema.Struct({
  type: Schema.Literal("read.updated"),
  roomId: PavraFamilyRoomId,
  actorId: PavraFamilyHumanActorId,
  lastReadSeq: NonNegativeInt,
  readAt: familyUtcTime,
});
export type PavraFamilyReadUpdatedEvent = typeof PavraFamilyReadUpdatedEvent.Type;

export const PavraFamilyDirectoryUpdatedEvent = Schema.Struct({
  type: Schema.Literal("directory.updated"),
  directory: uniqueDirectoryEntries,
});
export type PavraFamilyDirectoryUpdatedEvent = typeof PavraFamilyDirectoryUpdatedEvent.Type;

export const PavraFamilyRevokedEvent = Schema.Struct({
  type: Schema.Literal("revoked"),
});
export type PavraFamilyRevokedEvent = typeof PavraFamilyRevokedEvent.Type;

export const PavraFamilyChatOwnerEvent = Schema.Union([
  PavraFamilyRoomUpsertEvent,
  PavraFamilyRoomRemovedEvent,
  PavraFamilyMessageCreatedEvent,
  PavraFamilyInvocationUpdatedEvent,
  PavraFamilyReadUpdatedEvent,
  PavraFamilyDirectoryUpdatedEvent,
]);
export type PavraFamilyChatOwnerEvent = typeof PavraFamilyChatOwnerEvent.Type;

export const PavraFamilyChatEvent = Schema.Union([
  PavraFamilyRoomUpsertEvent,
  PavraFamilyRoomRemovedEvent,
  PavraFamilyMessageCreatedEvent,
  PavraFamilyInvocationUpdatedEvent,
  PavraFamilyReadUpdatedEvent,
  PavraFamilyDirectoryUpdatedEvent,
  PavraFamilyRevokedEvent,
]);
export type PavraFamilyChatEvent = typeof PavraFamilyChatEvent.Type;

export const PavraFamilyWsAuthFrame = Schema.Struct({
  type: Schema.Literal("auth"),
  hostId: familyHex64,
  deviceId: familyUuid,
  proof: TrimmedNonEmptyString.check(Schema.isMaxLength(PAVRA_FAMILY_WS_PROOF_MAX_CHARS)),
  capabilities: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isPattern(CAPABILITY_TOKEN_PATTERN))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(16),
    ),
  ),
});
export type PavraFamilyWsAuthFrame = typeof PavraFamilyWsAuthFrame.Type;

export const PavraFamilyWsRequestFrame = Schema.Struct({
  type: Schema.Literal("req"),
  requestId: familyUuid,
  payload: PavraFamilyChatMemberCommand,
});
export type PavraFamilyWsRequestFrame = typeof PavraFamilyWsRequestFrame.Type;

export const PavraFamilyWsPingFrame = Schema.Struct({
  type: Schema.Literal("ping"),
  ts: Schema.optionalKey(NonNegativeInt),
});
export type PavraFamilyWsPingFrame = typeof PavraFamilyWsPingFrame.Type;

export const PavraFamilyWsClientFrame = Schema.Union([
  PavraFamilyWsAuthFrame,
  PavraFamilyWsRequestFrame,
  PavraFamilyWsPingFrame,
]);
export type PavraFamilyWsClientFrame = typeof PavraFamilyWsClientFrame.Type;

export const PavraFamilyWsChallengeFrame = Schema.Struct({
  type: Schema.Literal("challenge"),
  protocolVersion: Schema.Literal(PAVRA_FAMILY_CHAT_PROTOCOL_VERSION),
  capabilities: Schema.Array(Schema.String.check(Schema.isPattern(CAPABILITY_TOKEN_PATTERN))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(16),
  ),
  hostId: familyHex64,
  nonce: familyHex64,
});
export type PavraFamilyWsChallengeFrame = typeof PavraFamilyWsChallengeFrame.Type;

export const PavraFamilyWsAuthOkFrame = Schema.Struct({
  type: Schema.Literal("authOk"),
  deviceId: familyUuid,
  memberId: familyUuid,
});
export type PavraFamilyWsAuthOkFrame = typeof PavraFamilyWsAuthOkFrame.Type;

export const PavraFamilyWsAuthErrorFrame = Schema.Struct({
  type: Schema.Literal("authError"),
  error: PavraFamilyErrorCode,
});
export type PavraFamilyWsAuthErrorFrame = typeof PavraFamilyWsAuthErrorFrame.Type;

export const PavraFamilyWsResponseOkFrame = Schema.Struct({
  type: Schema.Literal("res"),
  requestId: familyUuid,
  ok: Schema.Literal(true),
  result: PavraFamilyChatMemberResult,
});
export type PavraFamilyWsResponseOkFrame = typeof PavraFamilyWsResponseOkFrame.Type;

export const PavraFamilyWsResponseErrorFrame = Schema.Struct({
  type: Schema.Literal("res"),
  requestId: familyUuid,
  ok: Schema.Literal(false),
  error: PavraFamilyErrorCode,
});
export type PavraFamilyWsResponseErrorFrame = typeof PavraFamilyWsResponseErrorFrame.Type;

export const PavraFamilyWsEventFrame = Schema.Struct({
  type: Schema.Literal("event"),
  event: PavraFamilyChatEvent,
});
export type PavraFamilyWsEventFrame = typeof PavraFamilyWsEventFrame.Type;

export const PavraFamilyWsPongFrame = Schema.Struct({
  type: Schema.Literal("pong"),
  ts: Schema.optionalKey(NonNegativeInt),
});
export type PavraFamilyWsPongFrame = typeof PavraFamilyWsPongFrame.Type;

export const PavraFamilyWsServerFrame = Schema.Union([
  PavraFamilyWsChallengeFrame,
  PavraFamilyWsAuthOkFrame,
  PavraFamilyWsAuthErrorFrame,
  PavraFamilyWsResponseOkFrame,
  PavraFamilyWsResponseErrorFrame,
  PavraFamilyWsEventFrame,
  PavraFamilyWsPongFrame,
]);
export type PavraFamilyWsServerFrame = typeof PavraFamilyWsServerFrame.Type;
