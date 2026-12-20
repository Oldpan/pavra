import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ThreadId, TurnItemId } from "./baseSchemas.ts";
import { PavraFamilySession } from "./pavraFamily.ts";
import {
  PAVRA_FAMILY_CHAT_CAPABILITY,
  PAVRA_FAMILY_CHAT_PROTOCOL_VERSION,
  PAVRA_FAMILY_CHAT_WS_PATH,
  PAVRA_FAMILY_EXCERPT_LABEL_MAX_CHARS,
  PAVRA_FAMILY_EXCERPT_MAX_CHARS,
  PAVRA_FAMILY_FILE_PATH,
  PAVRA_FAMILY_FILE_REQ_MAX_BYTES,
  PAVRA_FAMILY_FILES_TOTAL_MAX_BYTES,
  PAVRA_FAMILY_INVOCABLE_MENTIONS_MAX,
  PAVRA_FAMILY_MENTIONS_MAX,
  PAVRA_FAMILY_MESSAGE_MAX_CHARS,
  PAVRA_FAMILY_MESSAGE_PREVIEW_MAX_CHARS,
  PAVRA_FAMILY_PAGE_MAX,
  PAVRA_FAMILY_PAGE_MAX_BYTES,
  PAVRA_FAMILY_ROOM_MESSAGES_MAX,
  PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX,
  PAVRA_FAMILY_ROOM_TITLE_MAX,
  PAVRA_FAMILY_ROOM_WORKERS_MAX,
  PAVRA_FAMILY_ROOMS_MAX,
  PAVRA_FAMILY_SEED_QUOTE_MAX_CHARS,
  PAVRA_FAMILY_SHARED_EXCERPTS_MAX,
  PAVRA_FAMILY_SHARED_FILE_MAX_BYTES,
  PAVRA_FAMILY_SHARED_FILE_MIME_TYPES,
  PAVRA_FAMILY_SHARED_FILES_MAX,
  PAVRA_FAMILY_WORKERS_CAPABILITY,
  PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED,
  PAVRA_FAMILY_WS_CLOSE_REPLACED,
  PAVRA_FAMILY_WS_CLOSE_REVOKED,
  PAVRA_FAMILY_WS_MAX_CLIENT_FRAME_BYTES,
  PAVRA_FAMILY_WS_MAX_SERVER_FRAME_BYTES,
  PavraFamilyActorRef,
  PavraFamilyAttachableWorker,
  PavraFamilyChatEvent,
  PavraFamilyChatMemberCommand,
  PavraFamilyChatMemberResult,
  PavraFamilyChatOwnerCommand,
  PavraFamilyChatOwnerEvent,
  PavraFamilyChatOwnerResult,
  PavraFamilyDirectoryEntry,
  PavraFamilyFileRequest,
  PavraFamilyInvocation,
  PavraFamilyMention,
  PavraFamilyMentionInput,
  PavraFamilyMessage,
  PavraFamilyRoomDetail,
  PavraFamilyRoomOrigin,
  PavraFamilyRoomSummary,
  PavraFamilyRoomWorker,
  PavraFamilySharedFile,
  PavraFamilyWsClientFrame,
  PavraFamilyWsServerFrame,
  pavraFamilyFileProofInput,
  pavraFamilyWsProofInput,
} from "./pavraFamilyChat.ts";

const STRICT = { onExcessProperty: "error" } as const;
const utf8Encoder = new TextEncoder();

const decodeActorRef = Schema.decodeUnknownExit(PavraFamilyActorRef);
const decodeDirectoryEntry = Schema.decodeUnknownExit(PavraFamilyDirectoryEntry);
const decodeMentionInput = Schema.decodeUnknownExit(PavraFamilyMentionInput);
const decodeMention = Schema.decodeUnknownExit(PavraFamilyMention);
const decodeSharedFile = Schema.decodeUnknownExit(PavraFamilySharedFile);
const decodeOrigin = Schema.decodeUnknownExit(PavraFamilyRoomOrigin);
const decodeRoomSummary = Schema.decodeUnknownExit(PavraFamilyRoomSummary);
const decodeRoomDetail = Schema.decodeUnknownExit(PavraFamilyRoomDetail);
const decodeInvocation = Schema.decodeUnknownExit(PavraFamilyInvocation);
const decodeMessage = Schema.decodeUnknownExit(PavraFamilyMessage);
const decodeMemberCommand = Schema.decodeUnknownExit(PavraFamilyChatMemberCommand);
const decodeOwnerCommand = Schema.decodeUnknownExit(PavraFamilyChatOwnerCommand);
const decodeMemberResult = Schema.decodeUnknownExit(PavraFamilyChatMemberResult);
const decodeOwnerResult = Schema.decodeUnknownExit(PavraFamilyChatOwnerResult);
const decodeFileRequest = Schema.decodeUnknownExit(PavraFamilyFileRequest);
const decodeMemberEvent = Schema.decodeUnknownExit(PavraFamilyChatEvent);
const decodeOwnerEvent = Schema.decodeUnknownExit(PavraFamilyChatOwnerEvent);
const decodeWsClientFrame = Schema.decodeUnknownExit(PavraFamilyWsClientFrame);
const decodeWsServerFrame = Schema.decodeUnknownExit(PavraFamilyWsServerFrame);
const decodePhase2Session = Schema.decodeUnknownExit(PavraFamilySession);

const HOST_ID = "a".repeat(64);
const MACHINE_ID = "b".repeat(64);
const NONCE = "c".repeat(64);
const FILE_SHA = "d".repeat(64);
const NOW_UTC = "2026-12-18T02:00:00.000Z";

const makeUuid = (index: number): string => {
  const hex = index.toString(16).padStart(12, "0");
  return `11111111-1111-4111-8111-${hex}`;
};

const MEMBER_1 = makeUuid(1);
const MEMBER_2 = makeUuid(2);
const DEVICE_1 = makeUuid(10);
const ROOM_1 = makeUuid(20);
const ROOM_2 = makeUuid(21);
const MSG_1 = makeUuid(30);
const MSG_2 = makeUuid(31);
const CLIENT_MSG_1 = makeUuid(40);
const INVOCATION_1 = makeUuid(50);
const EXCERPT_1 = makeUuid(60);
const FILE_1 = makeUuid(70);
const REQ_1 = makeUuid(80);

const SAMPLE_OWNER_REF = {
  kind: "owner" as const,
  id: "owner" as const,
  name: "妈妈",
  avatar: "🌻" as const,
};

const SAMPLE_MEMBER_REF = {
  kind: "member" as const,
  id: MEMBER_1,
  name: "小明",
  avatar: "🐱" as const,
};

const SAMPLE_PAVRA_REF = {
  kind: "pavra" as const,
  id: "pavra" as const,
  name: "Pavra",
  avatar: null,
};

const SAMPLE_SHARED_FILE = {
  id: FILE_1,
  name: "行程计划 (1).pdf",
  mimeType: "application/pdf" as const,
  sizeBytes: 4_096,
  sha256: FILE_SHA,
};

const SAMPLE_ROOM_SUMMARY = {
  id: ROOM_1,
  kind: "group" as const,
  title: "周末出行",
  participantIds: ["owner" as const, MEMBER_1, MEMBER_2],
  createdBy: "owner" as const,
  createdAt: NOW_UTC,
  lastActivityAt: NOW_UTC,
  lastSeq: 3,
  lastMessagePreview: "明天九点出发",
  assistantEnabled: true,
  readOnly: false,
  originSummary: null,
};

const SAMPLE_ROOM_DETAIL = {
  ...SAMPLE_ROOM_SUMMARY,
  origin: null,
  readCursors: [
    { actorId: "owner" as const, lastReadSeq: 3, readAt: NOW_UTC },
    { actorId: MEMBER_1, lastReadSeq: 2, readAt: NOW_UTC },
  ],
  mentionCandidates: [
    {
      target: { kind: "human" as const, actorId: "owner" as const },
      label: "妈妈",
      avatar: "🌻" as const,
      invocable: false,
    },
    {
      target: { kind: "pavra" as const, targetId: "pavra" as const },
      label: "Pavra",
      avatar: null,
      invocable: true,
    },
  ],
};

const SAMPLE_INVOCATION = {
  id: INVOCATION_1,
  roomId: ROOM_1,
  triggerMessageId: MSG_1,
  targetKind: "pavra" as const,
  status: "queued" as const,
  replyMessageId: null,
  errorCode: null,
  createdAt: NOW_UTC,
  updatedAt: NOW_UTC,
};

const SAMPLE_MESSAGE = {
  id: MSG_1,
  roomId: ROOM_1,
  seq: 1,
  clientMessageId: CLIENT_MSG_1,
  author: SAMPLE_MEMBER_REF,
  text: "  @Pavra 帮我们整理一下周六行程\n\t带雨伞 👨‍👩‍👧‍👦",
  mentions: [
    {
      target: { kind: "pavra" as const, targetId: "pavra" as const },
      displayLabel: "Pavra",
      offset: 2,
      length: 6,
    },
  ],
  replyToMessageId: null,
  invocationId: INVOCATION_1,
  createdAt: NOW_UTC,
};

describe("Pavra family chat contracts", () => {
  it("exports exact paths, asymmetric WS caps, limits, close codes, MIME allowlist, and proof helpers", () => {
    expect(PAVRA_FAMILY_CHAT_WS_PATH).toBe("/ws/pavra-family");
    expect(PAVRA_FAMILY_FILE_PATH).toBe("/api/pavra/family/file");
    expect(PAVRA_FAMILY_CHAT_PROTOCOL_VERSION).toBe(1);
    expect(PAVRA_FAMILY_CHAT_CAPABILITY).toBe("family-chat-v1");
    expect(PAVRA_FAMILY_WS_MAX_CLIENT_FRAME_BYTES).toBe(64 * 1024);
    expect(PAVRA_FAMILY_WS_MAX_SERVER_FRAME_BYTES).toBe(512 * 1024);
    expect(PAVRA_FAMILY_FILE_REQ_MAX_BYTES).toBe(2 * 1024);
    expect(PAVRA_FAMILY_SHARED_FILE_MAX_BYTES).toBe(2 * 1024 * 1024);
    expect(PAVRA_FAMILY_FILES_TOTAL_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(PAVRA_FAMILY_SHARED_FILES_MAX).toBe(4);
    expect(PAVRA_FAMILY_SHARED_EXCERPTS_MAX).toBe(6);
    expect(PAVRA_FAMILY_EXCERPT_MAX_CHARS).toBe(2_000);
    expect(PAVRA_FAMILY_EXCERPT_LABEL_MAX_CHARS).toBe(80);
    expect(PAVRA_FAMILY_SEED_QUOTE_MAX_CHARS).toBe(500);
    expect(PAVRA_FAMILY_MESSAGE_MAX_CHARS).toBe(8_000);
    expect(PAVRA_FAMILY_MESSAGE_PREVIEW_MAX_CHARS).toBe(160);
    expect(PAVRA_FAMILY_ROOM_TITLE_MAX).toBe(80);
    expect(PAVRA_FAMILY_ROOMS_MAX).toBe(128);
    expect(PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX).toBe(33);
    expect(PAVRA_FAMILY_ROOM_MESSAGES_MAX).toBe(2_000);
    expect(PAVRA_FAMILY_MENTIONS_MAX).toBe(8);
    expect(PAVRA_FAMILY_INVOCABLE_MENTIONS_MAX).toBe(1);
    expect(PAVRA_FAMILY_PAGE_MAX).toBe(50);
    expect(PAVRA_FAMILY_PAGE_MAX_BYTES).toBe(256 * 1024);
    expect(PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED).toBe(4001);
    expect(PAVRA_FAMILY_WS_CLOSE_REPLACED).toBe(4002);
    expect(PAVRA_FAMILY_WS_CLOSE_REVOKED).toBe(4003);

    expect(pavraFamilyWsProofInput(HOST_ID, DEVICE_1, NONCE)).toBe(
      `pavra-family-ws-v1:${HOST_ID}:${DEVICE_1}:${NONCE}`,
    );
    expect(pavraFamilyFileProofInput('{"roomId":"1"}')).toBe('pavra-family-file-v1:{"roomId":"1"}');

    expect(PAVRA_FAMILY_SHARED_FILE_MIME_TYPES).toEqual([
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
    ]);
    for (const forbidden of [
      "image/svg+xml",
      "text/html",
      "application/xhtml+xml",
      "application/javascript",
    ]) {
      expect(PAVRA_FAMILY_SHARED_FILE_MIME_TYPES).not.toContain(forbidden);
    }
  });

  it("enforces actor kind/id binding and keeps member directory entries strictly public", () => {
    for (const valid of [SAMPLE_OWNER_REF, SAMPLE_MEMBER_REF, SAMPLE_PAVRA_REF]) {
      expect(Exit.isSuccess(decodeActorRef(valid, STRICT))).toBe(true);
    }
    for (const invalid of [
      { kind: "owner", id: MEMBER_1, name: "Spoof", avatar: null },
      { kind: "pavra", id: "owner", name: "Spoof", avatar: null },
      { kind: "member", id: "owner", name: "Spoof", avatar: null },
      { kind: "member", id: "not-a-uuid", name: "Spoof", avatar: null },
      { ...SAMPLE_MEMBER_REF, devices: [] },
    ]) {
      expect(Exit.isFailure(decodeActorRef(invalid, STRICT))).toBe(true);
    }

    expect(Exit.isSuccess(decodeDirectoryEntry(SAMPLE_OWNER_REF, STRICT))).toBe(true);
    expect(Exit.isSuccess(decodeDirectoryEntry(SAMPLE_MEMBER_REF, STRICT))).toBe(true);
    for (const badDir of [
      SAMPLE_PAVRA_REF,
      { ...SAMPLE_MEMBER_REF, devices: [] },
      { ...SAMPLE_MEMBER_REF, thumbprint: "abc" },
      { ...SAMPLE_MEMBER_REF, invites: [] },
    ]) {
      expect(Exit.isFailure(decodeDirectoryEntry(badDir, STRICT))).toBe(true);
    }
  });

  it("rejects displayLabel on PavraFamilyMentionInput and validates mention spans and targets", () => {
    const validInputs = [
      { target: { kind: "human", actorId: "owner" } },
      { target: { kind: "human", actorId: MEMBER_1 }, offset: 0, length: 4 },
      { target: { kind: "pavra", targetId: "pavra" }, offset: 2, length: 6 },
      { target: { kind: "machine", machineId: MACHINE_ID } },
    ];
    for (const input of validInputs) {
      expect(Exit.isSuccess(decodeMentionInput(input, STRICT))).toBe(true);
    }

    // Client-supplied displayLabel MUST be rejected on PavraFamilyMentionInput.
    expect(
      Exit.isFailure(
        decodeMentionInput(
          {
            target: { kind: "pavra", targetId: "pavra" },
            displayLabel: "Spoofed Admin",
          },
          STRICT,
        ),
      ),
    ).toBe(true);

    // Server-stamped PavraFamilyMention requires displayLabel and validates optional paired spans.
    expect(
      Exit.isSuccess(
        decodeMention(
          {
            target: { kind: "pavra", targetId: "pavra" },
            displayLabel: "Pavra",
            offset: 0,
            length: 6,
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeMention(
          {
            target: { kind: "pavra", targetId: "pavra" },
          },
          STRICT,
        ),
      ),
    ).toBe(true);

    for (const badSpan of [
      { target: { kind: "pavra", targetId: "pavra" }, offset: 0 },
      { target: { kind: "pavra", targetId: "pavra" }, length: 6 },
      { target: { kind: "pavra", targetId: "pavra" }, offset: -1, length: 6 },
      { target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 1 },
      {
        target: { kind: "pavra", targetId: "pavra" },
        offset: PAVRA_FAMILY_MESSAGE_MAX_CHARS - 2,
        length: 3,
      },
      { target: { kind: "machine", machineId: "NOT-HEX" } },
      { target: { kind: "pavra", targetId: "other" } },
    ]) {
      expect(Exit.isFailure(decodeMentionInput(badSpan, STRICT))).toBe(true);
    }
  });

  it("validates sendMessage mention bounds, email/path exclusion, text hygiene, and preserves offsets", () => {
    const sampleText = "  你好，@Pavra 请看下\n\t👨‍👩‍👧‍👦 @小明";
    const pavraOffset = sampleText.indexOf("@Pavra");
    const memberOffset = sampleText.indexOf("@小明");
    const validLeadingSpace = decodeMemberCommand(
      {
        command: "sendMessage",
        roomId: ROOM_1,
        clientMessageId: CLIENT_MSG_1,
        text: sampleText,
        mentions: [
          { target: { kind: "pavra", targetId: "pavra" }, offset: pavraOffset, length: 6 },
          { target: { kind: "human", actorId: MEMBER_1 }, offset: memberOffset, length: 3 },
        ],
        replyToMessageId: MSG_2,
      },
      STRICT,
    );
    expect(Exit.isSuccess(validLeadingSpace)).toBe(true);
    if (Exit.isSuccess(validLeadingSpace) && validLeadingSpace.value.command === "sendMessage") {
      // Leading whitespace must not be trimmed so mention offsets stay exact.
      expect(validLeadingSpace.value.text.startsWith("  ")).toBe(true);
      expect(validLeadingSpace.value.text[pavraOffset]).toBe("@");
      expect(validLeadingSpace.value.text[memberOffset]).toBe("@");
    }

    // Machine mentions decode on the wire so the server can return 403 denied in Phase 3.
    expect(
      Exit.isSuccess(
        decodeMemberCommand(
          {
            command: "sendMessage",
            roomId: ROOM_1,
            clientMessageId: CLIENT_MSG_1,
            text: "@Mac check build",
            mentions: [
              { target: { kind: "machine", machineId: MACHINE_ID }, offset: 0, length: 4 },
            ],
          },
          STRICT,
        ),
      ),
    ).toBe(true);

    const invalidSendPayloads = [
      // Whitespace-only or control/BiDi/CR characters
      { text: "   \n\t  ", mentions: [] },
      { text: "hello\r\nworld", mentions: [] },
      { text: "hello\0world", mentions: [] },
      { text: "hello\u001Bworld", mentions: [] },
      { text: "hello\u007Fworld", mentions: [] },
      { text: "hello\u0085world", mentions: [] },
      { text: "hello\u00ADworld", mentions: [] },
      { text: "hello\u200Bworld", mentions: [] },
      { text: "hello\u202Eworld", mentions: [] },
      { text: "hello\u2066world", mentions: [] },
      { text: "hello\uFEFFworld", mentions: [] },
      { text: "a".repeat(PAVRA_FAMILY_MESSAGE_MAX_CHARS + 1), mentions: [] },
      // Client-supplied displayLabel on mention
      {
        text: "@Pavra hi",
        mentions: [
          {
            target: { kind: "pavra", targetId: "pavra" },
            displayLabel: "Pavra",
            offset: 0,
            length: 6,
          },
        ],
      },
      // Duplicate target
      {
        text: "@小明 @小明",
        mentions: [
          { target: { kind: "human", actorId: MEMBER_1 }, offset: 0, length: 3 },
          { target: { kind: "human", actorId: MEMBER_1 }, offset: 4, length: 3 },
        ],
      },
      // More than 1 invocable AI target
      {
        text: "@Pavra @Mac",
        mentions: [
          { target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 },
          { target: { kind: "machine", machineId: MACHINE_ID }, offset: 7, length: 4 },
        ],
      },
      // Span does not start with '@'
      {
        text: "Pavra hi",
        mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 5 }],
      },
      // Span exceeds text length
      {
        text: "@Pavra",
        mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 7 }],
      },
      // Email / path / identifier prefix before '@'
      {
        text: "alice@Pavra.com",
        mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 5, length: 6 }],
      },
      {
        text: "packages/@Pavra/core",
        mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 9, length: 6 }],
      },
      {
        text: "foo-bar@Pavra",
        mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 7, length: 6 }],
      },
      // Overlapping or unsorted spans
      {
        text: "@Pavra @小明",
        mentions: [
          { target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 8 },
          { target: { kind: "human", actorId: MEMBER_1 }, offset: 7, length: 3 },
        ],
      },
      {
        text: "@Pavra @小明",
        mentions: [
          { target: { kind: "human", actorId: MEMBER_1 }, offset: 7, length: 3 },
          { target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 },
        ],
      },
      // More than PAVRA_FAMILY_MENTIONS_MAX mentions
      {
        text: "hi",
        mentions: Array.from({ length: PAVRA_FAMILY_MENTIONS_MAX + 1 }, (_, i) => ({
          target: { kind: "human", actorId: makeUuid(200 + i) },
        })),
      },
    ];

    for (const bad of invalidSendPayloads) {
      expect(
        Exit.isFailure(
          decodeMemberCommand(
            {
              command: "sendMessage",
              roomId: ROOM_1,
              clientMessageId: CLIENT_MSG_1,
              ...bad,
            },
            STRICT,
          ),
        ),
      ).toBe(true);
    }

    // Non-human (Pavra) messages must never carry mentions (zero recursion invariant).
    expect(
      Exit.isSuccess(
        decodeMessage(
          {
            ...SAMPLE_MESSAGE,
            author: SAMPLE_PAVRA_REF,
            mentions: [],
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeMessage(
          {
            ...SAMPLE_MESSAGE,
            author: SAMPLE_PAVRA_REF,
            mentions: SAMPLE_MESSAGE.mentions,
          },
          STRICT,
        ),
      ),
    ).toBe(true);
  });

  it("validates shared files, MIME allowlist, safe room origins, rooms, and invocations", () => {
    for (const mimeType of PAVRA_FAMILY_SHARED_FILE_MIME_TYPES) {
      expect(Exit.isSuccess(decodeSharedFile({ ...SAMPLE_SHARED_FILE, mimeType }, STRICT))).toBe(
        true,
      );
    }

    for (const badFile of [
      { ...SAMPLE_SHARED_FILE, mimeType: "image/svg+xml" },
      { ...SAMPLE_SHARED_FILE, mimeType: "text/html" },
      { ...SAMPLE_SHARED_FILE, mimeType: "application/xhtml+xml" },
      { ...SAMPLE_SHARED_FILE, mimeType: "application/javascript" },
      { ...SAMPLE_SHARED_FILE, mimeType: "IMAGE/PNG" },
      { ...SAMPLE_SHARED_FILE, mimeType: "text/plain; charset=utf-8" },
      { ...SAMPLE_SHARED_FILE, name: "../secret.txt" },
      { ...SAMPLE_SHARED_FILE, name: "spoof\u202Efdp.png" },
      { ...SAMPLE_SHARED_FILE, sizeBytes: 0 },
      { ...SAMPLE_SHARED_FILE, sizeBytes: PAVRA_FAMILY_SHARED_FILE_MAX_BYTES + 1 },
      { ...SAMPLE_SHARED_FILE, sha256: "D".repeat(64) },
      { ...SAMPLE_SHARED_FILE, path: "/etc/passwd" },
    ]) {
      expect(Exit.isFailure(decodeSharedFile(badFile, STRICT))).toBe(true);
    }

    expect(
      Exit.isSuccess(
        decodeOrigin(
          {
            kind: "room-topic",
            sourceRoomTitle: "周末出行",
            seedQuote: "记得查天气预报",
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeOrigin(
          {
            kind: "owner-excerpt",
            excerpts: [{ id: EXCERPT_1, label: "备忘", text: "周六上午十点集合" }],
            files: [SAMPLE_SHARED_FILE],
          },
          STRICT,
        ),
      ),
    ).toBe(true);

    // Reject empty owner-excerpt or private metadata leakage in origin.
    for (const badOrigin of [
      { kind: "owner-excerpt", excerpts: [], files: [] },
      {
        kind: "owner-excerpt",
        excerpts: [{ id: EXCERPT_1, label: "备忘", text: "内容" }],
        files: [],
        sourceThreadId: "pavra-assistant-side-1",
      },
      {
        kind: "owner-excerpt",
        excerpts: [{ id: EXCERPT_1, label: "备忘", text: "内容" }],
        files: [],
        projectId: "pavra-home-1",
      },
      {
        kind: "owner-excerpt",
        excerpts: [{ id: EXCERPT_1, label: "备忘", text: "内容" }],
        files: [],
        cwd: "/Users/owner/private",
      },
      {
        kind: "room-topic",
        sourceRoomTitle: "周末出行",
        seedQuote: "a".repeat(PAVRA_FAMILY_SEED_QUOTE_MAX_CHARS + 1),
      },
    ]) {
      expect(Exit.isFailure(decodeOrigin(badOrigin, STRICT))).toBe(true);
    }

    // Room kinds & duplicate participant/cursor rejection.
    for (const kind of ["direct-pavra", "dm", "group", "topic"] as const) {
      expect(Exit.isSuccess(decodeRoomSummary({ ...SAMPLE_ROOM_SUMMARY, kind }, STRICT))).toBe(
        true,
      );
    }
    expect(Exit.isSuccess(decodeRoomDetail(SAMPLE_ROOM_DETAIL, STRICT))).toBe(true);
    expect(
      Exit.isFailure(
        decodeRoomSummary({ ...SAMPLE_ROOM_SUMMARY, participantIds: [MEMBER_1, MEMBER_1] }, STRICT),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeRoomDetail(
          {
            ...SAMPLE_ROOM_DETAIL,
            readCursors: [
              { actorId: MEMBER_1, lastReadSeq: 1, readAt: NOW_UTC },
              { actorId: MEMBER_1, lastReadSeq: 2, readAt: NOW_UTC },
            ],
          },
          STRICT,
        ),
      ),
    ).toBe(true);

    for (const status of ["queued", "running", "completed", "failed"] as const) {
      expect(
        Exit.isSuccess(
          decodeInvocation(
            {
              ...SAMPLE_INVOCATION,
              status,
              replyMessageId: status === "completed" ? MSG_2 : null,
              errorCode: status === "failed" ? "unavailable" : null,
            },
            STRICT,
          ),
        ),
      ).toBe(true);
    }
    expect(
      Exit.isFailure(decodeInvocation({ ...SAMPLE_INVOCATION, status: "cancelled" }, STRICT)),
    ).toBe(true);
  });

  it("keeps worst-case 128-room x 33-participant sync frame well under the 512 KiB WS server cap", () => {
    const memberIds = Array.from({ length: PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX - 1 }, (_, i) =>
      makeUuid(1000 + i),
    );
    const allParticipantIds = ["owner" as const, ...memberIds];
    const cjk40 = "家".repeat(40);
    const cjk80 = "话".repeat(PAVRA_FAMILY_ROOM_TITLE_MAX);
    const cjk160 = "消".repeat(PAVRA_FAMILY_MESSAGE_PREVIEW_MAX_CHARS);

    const directory = [
      { kind: "owner" as const, id: "owner" as const, name: cjk40, avatar: "🌻" as const },
      ...memberIds.map((id) => ({
        kind: "member" as const,
        id,
        name: cjk40,
        avatar: "🐱" as const,
      })),
    ];

    const rooms = Array.from({ length: PAVRA_FAMILY_ROOMS_MAX }, (_, i) => ({
      id: makeUuid(2000 + i),
      kind: "topic" as const,
      title: cjk80,
      participantIds: allParticipantIds,
      createdBy: "owner" as const,
      createdAt: NOW_UTC,
      lastActivityAt: NOW_UTC,
      lastSeq: PAVRA_FAMILY_ROOM_MESSAGES_MAX,
      lastMessagePreview: cjk160,
      assistantEnabled: true,
      readOnly: false,
      originSummary: {
        kind: "room-topic" as const,
        sourceRoomTitle: cjk80,
        hasSeedQuote: true,
      },
    }));

    const readCursors = rooms.map((room) => ({
      roomId: room.id,
      lastReadSeq: PAVRA_FAMILY_ROOM_MESSAGES_MAX,
      readAt: NOW_UTC,
    }));

    const activeInvocations = Array.from({ length: 16 }, (_, i) => ({
      ...SAMPLE_INVOCATION,
      id: makeUuid(3000 + i),
      roomId: rooms[i]!.id,
      triggerMessageId: makeUuid(4000 + i),
      status: "running" as const,
    }));

    const frame = {
      type: "res" as const,
      requestId: REQ_1,
      ok: true as const,
      result: {
        command: "sync" as const,
        selfActorId: memberIds[0]!,
        directory,
        rooms,
        readCursors,
        activeInvocations,
      },
    };

    expect(Exit.isSuccess(decodeWsServerFrame(frame, STRICT))).toBe(true);
    const wireBytes = utf8Encoder.encode(JSON.stringify(frame)).byteLength;
    expect(wireBytes).toBeLessThan(PAVRA_FAMILY_WS_MAX_SERVER_FRAME_BYTES);
    // Leaves comfortable headroom (>100 KiB) below the 512 KiB outbound cap.
    expect(wireBytes).toBeLessThan(420 * 1024);
  });

  it("separates member WS commands/events from owner RPC commands/events and validates WS frames", () => {
    const memberCommands = [
      { command: "sync" },
      { command: "getMessages", roomId: ROOM_1, beforeSeq: 10, limit: PAVRA_FAMILY_PAGE_MAX },
      { command: "createDm", peerActorId: "owner" },
      { command: "createGroup", title: "  家人们  ", participantIds: ["owner", MEMBER_1] },
      {
        command: "createTopic",
        sourceRoomId: ROOM_1,
        title: "周六买菜",
        participantIds: [MEMBER_1, MEMBER_2],
        seedMessageId: MSG_1,
        seedQuote: "买点苹果和牛奶",
        assistantEnabled: false,
      },
      {
        command: "sendMessage",
        roomId: ROOM_1,
        clientMessageId: CLIENT_MSG_1,
        text: "收到",
        mentions: [],
      },
      { command: "markRead", roomId: ROOM_1, lastReadSeq: 5 },
      { command: "leaveRoom", roomId: ROOM_1 },
    ];

    for (const payload of memberCommands) {
      expect(Exit.isSuccess(decodeMemberCommand(payload, STRICT))).toBe(true);
      expect(Exit.isSuccess(decodeOwnerCommand(payload, STRICT))).toBe(true);
      expect(
        Exit.isSuccess(decodeWsClientFrame({ type: "req", requestId: REQ_1, payload }, STRICT)),
      ).toBe(true);
    }

    const ownerOnlyCommands = [
      { command: "setAssistantEnabled", roomId: ROOM_1, enabled: true },
      { command: "updateGroupParticipants", roomId: ROOM_1, participantIds: ["owner", MEMBER_1] },
      {
        command: "shareSideChat",
        sourceThreadId: ThreadId.make("pavra-assistant-side-1"),
        title: "旅行参考",
        participantIds: ["owner", MEMBER_1],
        excerpts: [{ label: "要点", text: "高铁 09:00 发车" }],
        files: [{ itemId: TurnItemId.make("item-1"), attachmentId: "att-1" }],
        assistantEnabled: false,
        confirmed: true,
      },
      { command: "readFile", roomId: ROOM_1, fileId: FILE_1 },
    ];

    for (const payload of ownerOnlyCommands) {
      expect(Exit.isFailure(decodeMemberCommand(payload, STRICT))).toBe(true);
      expect(
        Exit.isFailure(decodeWsClientFrame({ type: "req", requestId: REQ_1, payload }, STRICT)),
      ).toBe(true);
      expect(Exit.isSuccess(decodeOwnerCommand(payload, STRICT))).toBe(true);
    }

    // shareSideChat must require confirmed: true and at least one excerpt or file.
    expect(
      Exit.isFailure(
        decodeOwnerCommand(
          {
            command: "shareSideChat",
            sourceThreadId: "pavra-assistant-side-1",
            title: "空分享",
            participantIds: ["owner", MEMBER_1],
            excerpts: [],
            files: [],
            assistantEnabled: false,
            confirmed: true,
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeOwnerCommand(
          {
            command: "shareSideChat",
            sourceThreadId: "pavra-assistant-side-1",
            title: "未确认",
            participantIds: ["owner", MEMBER_1],
            excerpts: [{ label: "要点", text: "内容" }],
            files: [],
            assistantEnabled: false,
            confirmed: false,
          },
          STRICT,
        ),
      ),
    ).toBe(true);

    // Member/owner results & readFile base64 validation.
    expect(
      Exit.isSuccess(
        decodeMemberResult(
          {
            command: "getMessages",
            room: {
              ...SAMPLE_ROOM_DETAIL,
              origin: {
                kind: "owner-excerpt",
                excerpts: [{ id: EXCERPT_1, label: "要点", text: "高铁 09:00 发车" }],
                files: [SAMPLE_SHARED_FILE],
              },
            },
            messages: [SAMPLE_MESSAGE],
            invocations: [SAMPLE_INVOCATION],
            hasMore: true,
            nextBeforeSeq: 1,
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeOwnerResult(
          {
            command: "updateGroupParticipants",
            roomId: ROOM_1,
            room: null,
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeOwnerResult(
          {
            command: "readFile",
            roomId: ROOM_1,
            file: SAMPLE_SHARED_FILE,
            dataBase64: "SGVsbG8h",
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    for (const badBase64 of ["", "abc", "not*base64==", "SGVsbG8"]) {
      expect(
        Exit.isFailure(
          decodeOwnerResult(
            {
              command: "readFile",
              roomId: ROOM_1,
              file: SAMPLE_SHARED_FILE,
              dataBase64: badBase64,
            },
            STRICT,
          ),
        ),
      ).toBe(true);
    }

    // File download HTTP request.
    expect(
      Exit.isSuccess(
        decodeFileRequest(
          { hostId: HOST_ID, deviceId: DEVICE_1, roomId: ROOM_1, fileId: FILE_1 },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeFileRequest(
          {
            hostId: HOST_ID,
            deviceId: DEVICE_1,
            roomId: ROOM_1,
            fileId: FILE_1,
            memberId: MEMBER_1,
          },
          STRICT,
        ),
      ),
    ).toBe(true);

    // Realtime events: `revoked` is member WS only.
    const sharedEvents = [
      { type: "room.upsert", room: SAMPLE_ROOM_SUMMARY },
      { type: "room.removed", roomId: ROOM_2 },
      { type: "message.created", message: SAMPLE_MESSAGE, invocation: SAMPLE_INVOCATION },
      { type: "invocation.updated", invocation: SAMPLE_INVOCATION },
      { type: "read.updated", roomId: ROOM_1, actorId: MEMBER_1, lastReadSeq: 4, readAt: NOW_UTC },
      { type: "directory.updated", directory: [SAMPLE_OWNER_REF, SAMPLE_MEMBER_REF] },
    ];
    for (const event of sharedEvents) {
      expect(Exit.isSuccess(decodeMemberEvent(event, STRICT))).toBe(true);
      expect(Exit.isSuccess(decodeOwnerEvent(event, STRICT))).toBe(true);
    }
    expect(Exit.isSuccess(decodeMemberEvent({ type: "revoked" }, STRICT))).toBe(true);
    expect(Exit.isFailure(decodeOwnerEvent({ type: "revoked" }, STRICT))).toBe(true);

    // WS auth, ping, challenge (forward-compatible capabilities), authOk/authError, error res, pong.
    expect(
      Exit.isSuccess(
        decodeWsClientFrame(
          { type: "auth", hostId: HOST_ID, deviceId: DEVICE_1, proof: "eyJ.eyJ.sig" },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(Exit.isSuccess(decodeWsClientFrame({ type: "ping", ts: 12345 }, STRICT))).toBe(true);
    expect(
      Exit.isFailure(
        decodeWsClientFrame(
          { type: "auth", hostId: HOST_ID, deviceId: DEVICE_1, proof: "ok", memberId: MEMBER_1 },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeWsServerFrame(
          {
            type: "challenge",
            protocolVersion: 1,
            capabilities: [PAVRA_FAMILY_CHAT_CAPABILITY, "family-tasks-v1"],
            hostId: HOST_ID,
            nonce: NONCE,
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeWsServerFrame(
          {
            type: "challenge",
            protocolVersion: 1,
            capabilities: ["INVALID CAP!"],
            hostId: HOST_ID,
            nonce: NONCE,
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeWsServerFrame({ type: "authOk", deviceId: DEVICE_1, memberId: MEMBER_1 }, STRICT),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(decodeWsServerFrame({ type: "authError", error: "denied" }, STRICT)),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeWsServerFrame(
          { type: "res", requestId: REQ_1, ok: false, error: "conflict" },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(decodeWsServerFrame({ type: "event", event: { type: "revoked" } }, STRICT)),
    ).toBe(true);
    expect(Exit.isSuccess(decodeWsServerFrame({ type: "pong" }, STRICT))).toBe(true);

    // Phase 2 PavraFamilySession remains untouched and strictly rejects Phase 3 excess fields.
    expect(
      Exit.isFailure(
        decodePhase2Session(
          {
            state: "active",
            deviceId: DEVICE_1,
            member: {
              id: MEMBER_1,
              name: "小明",
              avatar: "🐱",
              joinedAt: NOW_UTC,
              devices: [{ id: DEVICE_1, label: "Phone", addedAt: NOW_UTC }],
            },
            invites: [],
            chatSupported: true,
          },
          STRICT,
        ),
      ),
    ).toBe(true);
  });

  it("validates Phase 2 named worker mentions, zero-mention worker replies, owner-only worker commands, and safe projections", () => {
    const WORKER_1 = "e".repeat(64);
    const WORKER_2 = "f".repeat(64);
    const decodeAttachable = Schema.decodeUnknownExit(PavraFamilyAttachableWorker);
    const decodeRoomWorker = Schema.decodeUnknownExit(PavraFamilyRoomWorker);

    const validAttachable = {
      workerId: WORKER_1,
      workerName: "前端",
      machineName: "MacBook Pro",
      status: "completed" as const,
      kind: "project" as const,
    };
    expect(Exit.isSuccess(decodeAttachable(validAttachable, STRICT))).toBe(true);
    for (const leaky of [
      { ...validAttachable, workspaceRoot: "/Users/owner/secret" },
      { ...validAttachable, projectId: "proj-1" },
      { ...validAttachable, threadId: "pavra-worker-1" },
      { ...validAttachable, machineId: HOST_ID },
      { ...validAttachable, pendingAttention: "approval" },
    ]) {
      expect(Exit.isFailure(decodeAttachable(leaky, STRICT))).toBe(true);
    }

    const validRoomWorker = {
      workerId: WORKER_1,
      workerName: "前端",
      machineName: "MacBook Pro",
      allowMemberMentions: false,
      joinedAfterSeq: 4,
      joinedAt: NOW_UTC,
    };
    expect(Exit.isSuccess(decodeRoomWorker(validRoomWorker, STRICT))).toBe(true);
    expect(
      Exit.isFailure(decodeRoomWorker({ ...validRoomWorker, threadId: "pavra-worker-1" }, STRICT)),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeMemberCommand(
          {
            command: "sendMessage",
            roomId: ROOM_1,
            clientMessageId: CLIENT_MSG_1,
            text: "@前端 @小明 请看一下",
            mentions: [
              { target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 3 },
              { target: { kind: "human", actorId: MEMBER_1 }, offset: 4, length: 3 },
            ],
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    for (const multiAi of [
      {
        text: "@Pavra @前端",
        mentions: [
          { target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 },
          { target: { kind: "worker", workerId: WORKER_1 }, offset: 7, length: 3 },
        ],
      },
      {
        text: "@前端 @测试",
        mentions: [
          { target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 3 },
          { target: { kind: "worker", workerId: WORKER_2 }, offset: 4, length: 3 },
        ],
      },
    ]) {
      expect(
        Exit.isFailure(
          decodeMemberCommand(
            {
              command: "sendMessage",
              roomId: ROOM_1,
              clientMessageId: CLIENT_MSG_1,
              ...multiAi,
            },
            STRICT,
          ),
        ),
      ).toBe(true);
    }

    // Worker author messages enforce zero mentions (zero recursive loops).
    const workerAuthor = {
      kind: "worker" as const,
      id: WORKER_1,
      name: "前端",
      avatar: null,
      machineName: "MacBook Pro",
    };
    expect(
      Exit.isSuccess(
        decodeMessage({ ...SAMPLE_MESSAGE, author: workerAuthor, mentions: [] }, STRICT),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeMessage(
          {
            ...SAMPLE_MESSAGE,
            author: { kind: "worker" as const, id: WORKER_1, name: "前端", avatar: null },
            mentions: [],
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeMessage(
          {
            ...SAMPLE_MESSAGE,
            author: workerAuthor,
            mentions: [
              {
                target: { kind: "worker", workerId: WORKER_2 },
                displayLabel: "测试",
                offset: 0,
                length: 3,
              },
            ],
          },
          STRICT,
        ),
      ),
    ).toBe(true);

    // Worker invocations carry workerId + workerName; pavra invocations reject them.
    expect(
      Exit.isSuccess(
        decodeInvocation(
          {
            ...SAMPLE_INVOCATION,
            targetKind: "worker",
            workerId: WORKER_1,
            workerName: "前端",
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(decodeInvocation({ ...SAMPLE_INVOCATION, targetKind: "worker" }, STRICT)),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeInvocation(
          { ...SAMPLE_INVOCATION, targetKind: "pavra", workerId: WORKER_1, workerName: "前端" },
          STRICT,
        ),
      ),
    ).toBe(true);

    // Room summary allows optional workers (<= 8 unique).
    expect(
      Exit.isSuccess(
        decodeRoomSummary({ ...SAMPLE_ROOM_SUMMARY, workers: [validRoomWorker] }, STRICT),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeRoomSummary(
          { ...SAMPLE_ROOM_SUMMARY, workers: [validRoomWorker, validRoomWorker] },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeRoomSummary(
          {
            ...SAMPLE_ROOM_SUMMARY,
            workers: Array.from({ length: PAVRA_FAMILY_ROOM_WORKERS_MAX + 1 }, (_, i) => ({
              ...validRoomWorker,
              workerId: i.toString(16).padStart(64, "0"),
              workerName: `w-${i}`,
            })),
          },
          STRICT,
        ),
      ),
    ).toBe(true);

    const ownerWorkerCommands = [
      { command: "listAttachableWorkers" },
      { command: "addRoomWorker", roomId: ROOM_1, workerId: WORKER_1 },
      { command: "addRoomWorker", roomId: ROOM_1, workerId: WORKER_1, allowMemberMentions: true },
      { command: "removeRoomWorker", roomId: ROOM_1, workerId: WORKER_1 },
      {
        command: "setRoomWorkerPermissions",
        roomId: ROOM_1,
        workerId: WORKER_1,
        allowMemberMentions: true,
      },
    ];
    for (const payload of ownerWorkerCommands) {
      expect(Exit.isFailure(decodeMemberCommand(payload, STRICT))).toBe(true);
      expect(
        Exit.isFailure(decodeWsClientFrame({ type: "req", requestId: REQ_1, payload }, STRICT)),
      ).toBe(true);
      expect(Exit.isSuccess(decodeOwnerCommand(payload, STRICT))).toBe(true);
    }

    expect(
      Exit.isSuccess(
        decodeOwnerResult({ command: "listAttachableWorkers", workers: [validAttachable] }, STRICT),
      ),
    ).toBe(true);
    for (const cmd of ["addRoomWorker", "removeRoomWorker", "setRoomWorkerPermissions"] as const) {
      expect(
        Exit.isSuccess(
          decodeOwnerResult(
            { command: cmd, room: { ...SAMPLE_ROOM_DETAIL, workers: [validRoomWorker] } },
            STRICT,
          ),
        ),
      ).toBe(true);
    }

    expect(
      Exit.isSuccess(
        decodeWsServerFrame(
          {
            type: "challenge",
            protocolVersion: 1,
            capabilities: [PAVRA_FAMILY_CHAT_CAPABILITY, PAVRA_FAMILY_WORKERS_CAPABILITY],
            hostId: HOST_ID,
            nonce: NONCE,
          },
          STRICT,
        ),
      ),
    ).toBe(true);
  });
});
