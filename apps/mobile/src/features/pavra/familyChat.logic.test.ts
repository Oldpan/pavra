import {
  createFamilyChatController,
  type FamilyChatResolvedRoom,
} from "@t3tools/client-runtime/pavra/familyChatStore";
import {
  createMemberFamilyChatTransport,
  type FamilyChatWebSocketLike,
} from "@t3tools/client-runtime/pavra/familyChatTransport";
import {
  buildFamilyMentionInputs,
  detectFamilyMentionTrigger,
  reconcileFamilyMentionsOnTextChange,
  removeFamilyMention,
  splitPlainTextMentions,
} from "@t3tools/client-runtime/pavra/familyMentions";
import type { AssistantMessage } from "@t3tools/client-runtime/pavra/workspace";
import type { DpopProof } from "@t3tools/client-runtime/relay";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_FAMILY_CHAT_CAPABILITY,
  PAVRA_FAMILY_CHAT_PROTOCOL_VERSION,
  PAVRA_FAMILY_CHAT_WS_PATH,
  PAVRA_FAMILY_SHARED_EXCERPTS_MAX,
  PAVRA_FAMILY_SHARED_FILE_MAX_BYTES,
  PAVRA_FAMILY_SHARED_FILES_MAX,
  PAVRA_FAMILY_WS_CLOSE_REVOKED,
  pavraFamilyWsProofInput,
  type PavraFamilyDirectoryEntry,
  type PavraFamilyMentionCandidate,
  type PavraFamilyMessage,
  type PavraFamilyRoomDetail,
} from "@t3tools/contracts/pavraFamilyChat";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  applyManualFamilyMentionPick,
  buildMobileFamilyChatWebSocketFactory,
  canStartTopicFromRoom,
  computeLatestSelfReadReceipt,
  computeNewMessagesBoundarySeq,
  extractShareableSideChatItems,
  filterFamilyRooms,
  filterPermittedFamilyMentionCandidates,
  normalizeSafeDownloadMimeType,
  pruneDisallowedFamilyMentions,
  resolveDirectPavraRoom,
  resolveRoomDisplayTitle,
  sanitizeFamilySeedQuote,
  shouldPresentWelcomeAfterSignOut,
  shouldPresentWelcomeOnLaunch,
  shouldRenderFamilyMemberShell,
  shouldShowFamilyMemberTabs,
  shouldWaitForFamilyPresenceOnLaunch,
  validateFamilyMessageDraft,
  validateFamilyRoomTitle,
  validateShareSideChatDraft,
} from "./familyChat.logic";

const TEST_CRYPTO_LAYER = Layer.mergeAll(Digest.layerWebCrypto, SecureRandom.layerWebCrypto);
const HOST_PUBLIC_KEY = new Uint8Array(32).fill(11);
const ORIGIN = pavraRelayOrigin("wss://relay.example.test", HOST_PUBLIC_KEY);
const HOST_ID = pavraHostId(HOST_PUBLIC_KEY);
const DEVICE_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_MEMBER_ID = "33333333-3333-4333-8333-333333333333";
const ROOM_ID = "44444444-4444-4444-8444-444444444444";
const GROUP_ID = "55555555-5555-4555-8555-555555555555";
const TOPIC_ID = "66666666-6666-4666-8666-666666666666";

class FakeWebSocket implements FamilyChatWebSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  readonly closedWith: Array<{ readonly code?: number; readonly reason?: string }> = [];
  readonly #listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(readonly url: string) {}

  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void {
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void {
    this.#listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith.push({ code, reason });
  }

  emitOpen(): void {
    this.readyState = 1;
    this.#emit("open", {});
  }

  emitFrame(frame: unknown): void {
    this.#emit("message", { data: JSON.stringify(frame) });
  }

  emitError(message: string): void {
    this.#emit("error", { message });
  }

  emitClose(code: number, reason = ""): void {
    this.readyState = 3;
    this.#emit("close", { code, reason });
  }

  #emit(type: string, event: unknown): void {
    for (const listener of Array.from(this.#listeners.get(type) ?? [])) {
      listener(event);
    }
  }
}

function createTestDpopKey(): DpopProof.DpopProofKey {
  return {
    publicJwk: {
      kty: "EC",
      crv: "P-256",
      x: "x".repeat(43),
      y: "y".repeat(43),
    },
    sign: () => Effect.succeed(new Uint8Array(64)),
  };
}

function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const payloadPart = jwt.split(".")[1] ?? "";
  const decoded = Buffer.from(payloadPart, "base64url").toString("utf8");
  return JSON.parse(decoded) as Record<string, unknown>;
}

describe("unpaired cold-launch skip-Welcome & 3-tab member vs 5-tab owner gating", () => {
  it("waits for family hydration on unpaired cold launch and skips Welcome when saved", () => {
    expect(
      shouldWaitForFamilyPresenceOnLaunch({
        isSignedIn: false,
        empty: true,
        isLoaded: true,
        familyPresence: "unknown",
        familyHydrated: false,
      }),
    ).toBe(true);

    expect(
      shouldWaitForFamilyPresenceOnLaunch({
        isSignedIn: false,
        empty: true,
        isLoaded: true,
        familyPresence: "saved",
        familyHydrated: false,
      }),
    ).toBe(false);

    expect(
      shouldPresentWelcomeOnLaunch({
        isSignedIn: false,
        empty: true,
        familyPresence: "saved",
      }),
    ).toBe(false);

    expect(
      shouldPresentWelcomeOnLaunch({
        isSignedIn: false,
        empty: true,
        familyPresence: "none",
      }),
    ).toBe(true);
  });

  it("skips WelcomeAfterSignOut when a saved family session remains", () => {
    expect(
      shouldPresentWelcomeAfterSignOut({
        isSignedIn: false,
        empty: true,
        wasSignedIn: true,
        familyPresence: "saved",
      }),
    ).toBe(false);

    expect(
      shouldPresentWelcomeAfterSignOut({
        isSignedIn: false,
        empty: true,
        wasSignedIn: true,
        familyPresence: "none",
      }),
    ).toBe(true);
  });

  it("renders FamilyMemberShell only for unpaired saved members outside the sidebar pane", () => {
    expect(
      shouldRenderFamilyMemberShell({
        hasConnections: false,
        familyPresence: "saved",
        paneRole: "content",
      }),
    ).toBe(true);

    // Wide split-view sidebar guard prevents duplicating chrome.
    expect(
      shouldRenderFamilyMemberShell({
        hasConnections: false,
        familyPresence: "saved",
        paneRole: "sidebar",
      }),
    ).toBe(false);

    // Paired owner keeps 5-tab workspace even if they also joined a family.
    expect(
      shouldRenderFamilyMemberShell({
        hasConnections: true,
        familyPresence: "saved",
        paneRole: "content",
      }),
    ).toBe(false);

    // Signed-out / revoked member falls back to Home -> FamilyHomeEntry.
    expect(
      shouldRenderFamilyMemberShell({
        hasConnections: false,
        familyPresence: "none",
        paneRole: "content",
      }),
    ).toBe(false);

    // 3-tab member shell & WS only activate once Phase 2 restore confirms "active" (never pending/unknown/offline).
    expect(shouldShowFamilyMemberTabs("active")).toBe(true);
    expect(shouldShowFamilyMemberTabs("pending")).toBe(false);
    expect(shouldShowFamilyMemberTabs("unknown")).toBe(false);
    expect(shouldShowFamilyMemberTabs("offline")).toBe(false);
    expect(shouldShowFamilyMemberTabs("signedOut")).toBe(false);
  });
});

describe("explicit @ mention chip state & raw text exclusion", () => {
  const pavraCandidate: PavraFamilyMentionCandidate = {
    target: { kind: "pavra", targetId: "pavra" },
    label: "Pavra",
    avatar: null,
    invocable: true,
  };
  const aliceCandidate: PavraFamilyMentionCandidate = {
    target: { kind: "human", actorId: MEMBER_ID },
    label: "Alice",
    avatar: "🐱",
    invocable: false,
  };
  const secondAiCandidate: PavraFamilyMentionCandidate = {
    target: { kind: "machine", machineId: "a".repeat(64) },
    label: "Studio",
    avatar: null,
    invocable: true,
  };

  it("tracks manual @ picker insertion, blocks a second AI target, and removes chip on edit/dismiss", () => {
    const first = applyManualFamilyMentionPick({ text: "Hello", mentions: [] }, 5, pavraCandidate);
    expect(first.applied).toBe(true);
    if (!first.applied) return;
    expect(first.text).toBe("Hello @Pavra ");
    expect(buildFamilyMentionInputs(first.text, first.mentions)).toEqual([
      { target: { kind: "pavra", targetId: "pavra" }, offset: 6, length: 6 },
    ]);

    // Human mention can coexist with one AI mention.
    const second = applyManualFamilyMentionPick(
      { text: first.text, mentions: first.mentions },
      first.cursor,
      aliceCandidate,
    );
    expect(second.applied).toBe(true);
    if (!second.applied) return;
    expect(buildFamilyMentionInputs(second.text, second.mentions)).toHaveLength(2);

    // Second invocable AI target is rejected (max 1 invocable AI target).
    const third = applyManualFamilyMentionPick(
      { text: second.text, mentions: second.mentions },
      second.cursor,
      secondAiCandidate,
    );
    expect(third.applied).toBe(false);
    if (!third.applied) {
      expect(third.reason).toBe("max-invocable");
    }

    // Editing inside a mention span drops that explicit mention chip.
    const editedText = second.text.replace("@Pavra", "@Pavr");
    const reconciled = reconcileFamilyMentionsOnTextChange(
      second.text,
      editedText,
      second.mentions,
    );
    expect(reconciled.map((item) => item.displayLabel)).toEqual(["Alice"]);

    // Removing a chip removes its tracked text and span.
    const removed = removeFamilyMention(
      { text: editedText, mentions: reconciled },
      aliceCandidate.target,
      { removeText: true },
    );
    expect(removed.mentions).toEqual([]);
    expect(removed.text).not.toContain("@Alice");
  });

  it("keeps raw typed/pasted @Pavra, emails, paths, and code blocks out of structured mentions", () => {
    for (const rawText of [
      "@Pavra please reply",
      "Email alice@example.com about @Pavra",
      "Check src/@pavra/index.ts",
      "`@Pavra` inside inline code",
      "```\n@Pavra\n```",
    ]) {
      expect(buildFamilyMentionInputs(rawText, [])).toEqual([]);
    }

    expect(detectFamilyMentionTrigger("alice@example", 13)).toBeNull();
    expect(detectFamilyMentionTrigger("src/@pavra", 10)).toBeNull();
    expect(detectFamilyMentionTrigger("`@Pavra", 7)).toBeNull();
    expect(detectFamilyMentionTrigger("```\n@Pav", 8)).toBeNull();
    expect(detectFamilyMentionTrigger("Hi @Pav", 7)).toEqual({
      query: "Pav",
      rangeStart: 3,
      rangeEnd: 7,
    });
  });

  it("renders strict plain-text segments without interpreting HTML", () => {
    const xssText = '<script>alert("x")</script> @Pavra hi';
    const segments = splitPlainTextMentions(xssText, [
      {
        target: { kind: "pavra", targetId: "pavra" },
        displayLabel: "Pavra",
        offset: 28,
        length: 6,
      },
    ]);
    expect(segments).toEqual([
      { kind: "text", text: '<script>alert("x")</script> ' },
      {
        kind: "mention",
        text: "@Pavra",
        mention: {
          target: { kind: "pavra", targetId: "pavra" },
          displayLabel: "Pavra",
          offset: 28,
          length: 6,
        },
      },
      { kind: "text", text: " hi" },
    ]);
  });
});

describe("safe side-chat excerpt sharing & text validation", () => {
  it("extracts only non-streaming messages and allowlisted bounded files", () => {
    const messages: AssistantMessage[] = [
      {
        id: "m1",
        itemId: TurnItemId.make("item-1"),
        text: "Plan for weekend\u202Etrip",
        updatedAt: "2026-12-18T00:00:00.000Z",
        role: "assistant",
        sourceThreadId: ThreadId.make("pavra-side-1"),
        streaming: false,
        attachments: [
          {
            type: "image",
            id: "att-png",
            name: "map.png",
            mimeType: "image/png",
            sizeBytes: 1024,
          },
          {
            type: "image",
            id: "att-svg",
            name: "vector.svg",
            mimeType: "image/svg+xml",
            sizeBytes: 512,
          },
          {
            type: "file",
            id: "att-html",
            name: "page.html",
            mimeType: "text/html",
            sizeBytes: 512,
          },
          {
            type: "file",
            id: "att-huge",
            name: "huge.pdf",
            mimeType: "application/pdf",
            sizeBytes: PAVRA_FAMILY_SHARED_FILE_MAX_BYTES + 1,
          },
          {
            type: "file",
            id: "att-pdf",
            name: "itinerary.pdf",
            mimeType: "application/pdf",
            sizeBytes: 4096,
          },
        ],
      },
      {
        id: "m2",
        itemId: TurnItemId.make("item-2"),
        text: "Still streaming…",
        updatedAt: "2026-12-18T00:01:00.000Z",
        role: "assistant",
        sourceThreadId: ThreadId.make("pavra-side-1"),
        streaming: true,
        attachments: [],
      },
      {
        id: "m-other-thread",
        itemId: TurnItemId.make("item-other"),
        text: "Secret delegated task output from another thread",
        updatedAt: "2026-12-18T00:02:00.000Z",
        role: "assistant",
        sourceThreadId: ThreadId.make("delegated-child-thread"),
        streaming: false,
        attachments: [
          {
            type: "file",
            id: "att-other",
            name: "secret.pdf",
            mimeType: "application/pdf",
            sizeBytes: 1024,
          },
        ],
      },
    ];

    const extracted = extractShareableSideChatItems(messages, {
      userLabel: "You",
      assistantLabel: "Pavra",
      sourceThreadId: ThreadId.make("pavra-side-1"),
    });

    expect(extracted.excerpts).toHaveLength(1);
    expect(extracted.excerpts[0]?.messageId).toBe("m1");
    expect(extracted.excerpts[0]?.text).toBe("Plan for weekendtrip");
    expect(extracted.files.map((file) => file.attachmentId)).toEqual(["att-png", "att-pdf"]);
  });

  it("enforces room-permission mention filtering, stale chip pruning, Start topic rules, and download MIME allowlist", () => {
    const candidates: PavraFamilyMentionCandidate[] = [
      {
        target: { kind: "pavra", targetId: "pavra" },
        label: "Pavra",
        avatar: null,
        invocable: true,
      },
      {
        target: { kind: "worker", workerId: "w".repeat(64).replaceAll("w", "1") },
        label: "前端",
        avatar: null,
        invocable: true,
        machineName: "Mac",
      },
      {
        target: { kind: "worker", workerId: "2".repeat(64) },
        label: "只读子线程",
        avatar: null,
        invocable: false,
        machineName: "Spark",
      },
      {
        target: { kind: "human", actorId: OTHER_MEMBER_ID },
        label: "Bob",
        avatar: "🐻",
        invocable: false,
      },
      {
        target: { kind: "machine", machineId: "mac-1" },
        label: "Mac",
        avatar: null,
        invocable: true,
      },
    ];

    // Read-only rooms permit zero mention candidates.
    expect(
      filterPermittedFamilyMentionCandidates(candidates, {
        roomKind: "dm",
        assistantEnabled: true,
        readOnly: true,
      }),
    ).toEqual([]);

    // Human DMs never permit Pavra, workers, or machine candidates.
    expect(
      filterPermittedFamilyMentionCandidates(candidates, {
        roomKind: "dm",
        assistantEnabled: false,
        readOnly: false,
      }).map((c) => c.label),
    ).toEqual(["Bob"]);

    // Group with assistantEnabled=false excludes Pavra, non-invocable workers, and machines,
    // while permitting invocable attached workers!
    const groupNoAi = filterPermittedFamilyMentionCandidates(candidates, {
      roomKind: "group",
      assistantEnabled: false,
      readOnly: false,
    });
    expect(groupNoAi.map((c) => c.label)).toEqual(["前端", "Bob"]);

    const groupWithAi = filterPermittedFamilyMentionCandidates(candidates, {
      roomKind: "group",
      assistantEnabled: true,
      readOnly: false,
    });
    expect(groupWithAi.map((c) => c.label)).toEqual(["Pavra", "前端", "Bob"]);

    // Direct Pavra allows Pavra, never workers or machines.
    expect(
      filterPermittedFamilyMentionCandidates(candidates, {
        roomKind: "direct-pavra",
        assistantEnabled: true,
        readOnly: false,
      }).map((c) => c.target.kind),
    ).toEqual(["pavra", "human"]);

    // Stale chips are pruned immediately when assistantEnabled flips off or a participant leaves.
    const pickPavra = applyManualFamilyMentionPick({ text: "", mentions: [] }, 0, candidates[0]!);
    expect(pickPavra.applied).toBe(true);
    // Worker and Pavra cannot coexist in the same message (max 1 invocable AI target).
    const pickWorkerAfterPavra = applyManualFamilyMentionPick(
      { text: pickPavra.text, mentions: pickPavra.mentions },
      pickPavra.cursor,
      candidates[1]!,
    );
    expect(pickWorkerAfterPavra.applied).toBe(false);
    const pickBob = applyManualFamilyMentionPick(
      { text: pickPavra.text, mentions: pickPavra.mentions },
      pickPavra.cursor,
      candidates[3]!,
    );
    expect(pickBob.applied).toBe(true);
    expect(pruneDisallowedFamilyMentions(pickBob.mentions, groupNoAi).map((m) => m.target)).toEqual(
      [{ kind: "human", actorId: OTHER_MEMBER_ID }],
    );

    // Start topic is disallowed on direct-pavra and read-only rooms.
    expect(canStartTopicFromRoom({ kind: "direct-pavra", readOnly: false })).toBe(false);
    expect(canStartTopicFromRoom({ kind: "dm", readOnly: true })).toBe(false);
    expect(canStartTopicFromRoom({ kind: "dm", readOnly: false })).toBe(true);
    expect(canStartTopicFromRoom({ kind: "group", readOnly: false })).toBe(true);
    expect(canStartTopicFromRoom({ kind: "topic", readOnly: false })).toBe(true);

    // Download MIME allowlist strips parameters and falls back to application/octet-stream on unexpected MIME.
    expect(normalizeSafeDownloadMimeType("text/plain; charset=utf-8")).toBe("text/plain");
    expect(normalizeSafeDownloadMimeType("image/png")).toBe("image/png");
    expect(normalizeSafeDownloadMimeType("image/svg+xml")).toBe("application/octet-stream");
    expect(normalizeSafeDownloadMimeType("text/html; charset=utf-8")).toBe(
      "application/octet-stream",
    );
  });

  it("enforces mandatory selection, participant count, and bounded caps on shareSideChat draft", () => {
    expect(
      validateShareSideChatDraft({
        title: "Trip",
        participantIds: [],
        excerpts: [{ label: "Pavra", text: "Hello" }],
        files: [],
      }),
    ).toEqual({ ok: false, reason: "no-participants" });

    expect(
      validateShareSideChatDraft({
        title: "Trip",
        participantIds: [MEMBER_ID],
        excerpts: [],
        files: [],
      }),
    ).toEqual({ ok: false, reason: "nothing-selected" });

    expect(
      validateShareSideChatDraft({
        title: "Trip",
        participantIds: [MEMBER_ID],
        excerpts: Array.from({ length: PAVRA_FAMILY_SHARED_EXCERPTS_MAX + 1 }, () => ({
          label: "Pavra",
          text: "Item",
        })),
        files: [],
      }),
    ).toEqual({ ok: false, reason: "too-many-excerpts" });

    expect(
      validateShareSideChatDraft({
        title: "Trip",
        participantIds: [MEMBER_ID],
        excerpts: [],
        files: Array.from({ length: PAVRA_FAMILY_SHARED_FILES_MAX + 1 }, (_, i) => ({
          itemId: TurnItemId.make(`item-${i}`),
          attachmentId: `att-${i}`,
        })),
      }),
    ).toEqual({ ok: false, reason: "too-many-files" });

    const valid = validateShareSideChatDraft({
      title: "  Weekend trip  ",
      participantIds: [MEMBER_ID],
      excerpts: [{ label: "Pavra", text: "Meet at 9am." }],
      files: [{ itemId: TurnItemId.make("item-1"), attachmentId: "att-pdf" }],
    });
    expect(valid).toEqual({
      ok: true,
      title: "Weekend trip",
      participantIds: [MEMBER_ID, "owner"],
      excerpts: [{ label: "Pavra", text: "Meet at 9am." }],
      files: [{ itemId: TurnItemId.make("item-1"), attachmentId: "att-pdf" }],
    });
  });

  it("validates titles, message drafts, and seed quotes against disallowed control/BiDi chars", () => {
    expect(validateFamilyRoomTitle("Family\u202EChat")).toEqual({
      ok: false,
      reason: "invalidChars",
    });
    expect(validateFamilyRoomTitle("   ")).toEqual({ ok: false, reason: "empty" });
    expect(validateFamilyRoomTitle("Dinner")).toEqual({ ok: true, value: "Dinner" });

    expect(validateFamilyMessageDraft("Line 1\r\nLine 2")).toEqual({
      ok: true,
      text: "Line 1\nLine 2",
    });
    expect(validateFamilyMessageDraft("bad\u0000nul")).toEqual({
      ok: false,
      reason: "invalidChars",
    });
    expect(sanitizeFamilySeedQuote("Hello\u202Eworld")).toBe("Helloworld");
  });
});

describe("room filters, read receipts & new-messages divider", () => {
  const directoryById: Record<string, PavraFamilyDirectoryEntry> = {
    owner: { kind: "owner", id: "owner", name: "Host", avatar: "🌻" },
    [MEMBER_ID]: { kind: "member", id: MEMBER_ID, name: "Alice", avatar: "🐱" },
    [OTHER_MEMBER_ID]: { kind: "member", id: OTHER_MEMBER_ID, name: "Bob", avatar: "🐶" },
  };

  it("filters rooms, pins Direct Pavra, and computes display titles & read receipts", () => {
    const rooms: FamilyChatResolvedRoom[] = [
      {
        id: ROOM_ID,
        kind: "direct-pavra",
        title: "Pavra",
        participantIds: [MEMBER_ID],
        participants: [directoryById[MEMBER_ID]!],
        createdBy: MEMBER_ID,
        createdAt: "2026-12-18T00:00:00.000Z",
        lastActivityAt: "2026-12-18T00:01:00.000Z",
        lastSeq: 1,
        lastMessagePreview: "Hi",
        assistantEnabled: true,
        readOnly: false,
        originSummary: null,
        unreadCount: 0,
        selfLastReadSeq: 1,
      },
      {
        id: GROUP_ID,
        kind: "group",
        title: "Family",
        participantIds: ["owner", MEMBER_ID, OTHER_MEMBER_ID],
        participants: [
          directoryById.owner!,
          directoryById[MEMBER_ID]!,
          directoryById[OTHER_MEMBER_ID]!,
        ],
        createdBy: "owner",
        createdAt: "2026-12-18T00:00:00.000Z",
        lastActivityAt: "2026-12-18T00:02:00.000Z",
        lastSeq: 3,
        lastMessagePreview: "Dinner?",
        assistantEnabled: false,
        readOnly: false,
        originSummary: null,
        unreadCount: 2,
        selfLastReadSeq: 1,
      },
      {
        id: TOPIC_ID,
        kind: "topic",
        title: "Saturday",
        participantIds: ["owner", MEMBER_ID],
        participants: [directoryById.owner!, directoryById[MEMBER_ID]!],
        createdBy: MEMBER_ID,
        createdAt: "2026-12-18T00:00:00.000Z",
        lastActivityAt: "2026-12-18T00:03:00.000Z",
        lastSeq: 1,
        lastMessagePreview: null,
        assistantEnabled: false,
        readOnly: false,
        originSummary: { kind: "room-topic", sourceRoomTitle: "Family", hasSeedQuote: true },
        unreadCount: 0,
        selfLastReadSeq: 1,
      },
    ];

    expect(resolveDirectPavraRoom(rooms)?.id).toBe(ROOM_ID);
    expect(filterFamilyRooms(rooms, "all")).toHaveLength(3);
    expect(filterFamilyRooms(rooms, "groups").map((r) => r.id)).toEqual([GROUP_ID]);
    expect(filterFamilyRooms(rooms, "topics").map((r) => r.id)).toEqual([TOPIC_ID]);
    expect(
      resolveRoomDisplayTitle(
        { kind: "dm", title: "Alice · Bob", participantIds: [MEMBER_ID, OTHER_MEMBER_ID] },
        directoryById,
        MEMBER_ID,
      ),
    ).toBe("Bob");

    const messages: PavraFamilyMessage[] = [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
        roomId: GROUP_ID,
        seq: 1,
        clientMessageId: null,
        author: { kind: "member", id: MEMBER_ID, name: "Alice", avatar: "🐱" },
        text: "Hello",
        mentions: [],
        replyToMessageId: null,
        invocationId: null,
        createdAt: "2026-12-18T00:01:00.000Z",
      },
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
        roomId: GROUP_ID,
        seq: 2,
        clientMessageId: null,
        author: { kind: "owner", id: "owner", name: "Host", avatar: "🌻" },
        text: "Welcome!",
        mentions: [],
        replyToMessageId: null,
        invocationId: null,
        createdAt: "2026-12-18T00:02:00.000Z",
      },
    ];

    expect(computeNewMessagesBoundarySeq(messages, 1, MEMBER_ID)).toBe(2);
    expect(computeNewMessagesBoundarySeq(messages, 2, MEMBER_ID)).toBeNull();

    const detail: PavraFamilyRoomDetail = {
      ...rooms[1]!,
      origin: null,
      readCursors: [
        { actorId: "owner", lastReadSeq: 2, readAt: "2026-12-18T00:02:00.000Z" },
        { actorId: OTHER_MEMBER_ID, lastReadSeq: 1, readAt: "2026-12-18T00:01:30.000Z" },
      ],
      mentionCandidates: [],
    };
    const receipt = computeLatestSelfReadReceipt(messages, detail, MEMBER_ID, directoryById);
    expect(receipt?.messageId).toBe(messages[0]!.id);
    expect(receipt?.readers.map((reader) => reader.id)).toEqual(["owner", OTHER_MEMBER_ID]);
  });
});

describe("relay WS dialing, outbox retry/discard, Phase 2 unsupported, and revocation wipe", () => {
  it("dials verified *.pavra.invalid with canonical https DPoP htu and rejects untrusted remote hosts", () => {
    const loopbackFactory = vi.fn((url: string) => new FakeWebSocket(url));
    const factory = buildMobileFamilyChatWebSocketFactory({ loopbackWebSocket: loopbackFactory });

    expect(() => factory("wss://evil.example/ws/pavra-family")).toThrow(TypeError);
    expect(loopbackFactory).not.toHaveBeenCalled();

    const localSocket = factory("ws://127.0.0.1:24873/ws/pavra-family");
    expect(localSocket).toBeInstanceOf(FakeWebSocket);
    expect(loopbackFactory).toHaveBeenCalledTimes(1);
  });

  it("authenticates with canonical https htu, retries/discards outbox with exact clientMessageId, and wipes state on revocation", async () => {
    const key = createTestDpopKey();
    const sockets: FakeWebSocket[] = [];
    const onRevoked = vi.fn();

    const transport = createMemberFamilyChatTransport({
      origin: ORIGIN,
      deviceId: DEVICE_ID,
      loadKey: () => Effect.succeed(key),
      cryptoLayer: TEST_CRYPTO_LAYER,
      createWebSocket: (url) => {
        const socket = new FakeWebSocket(url);
        sockets.push(socket);
        return socket;
      },
      handshakeTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
    });
    const controller = createFamilyChatController({
      transport,
      autoSyncOnConnect: false,
      onRevoked,
    });

    controller.start();
    expect(sockets).toHaveLength(1);
    const ws = sockets[0]!;
    expect(ws.url).toBe(`${ORIGIN.replace("https://", "wss://")}${PAVRA_FAMILY_CHAT_WS_PATH}`);

    ws.emitOpen();
    const nonce = "ab".repeat(32);
    ws.emitFrame({
      type: "challenge",
      protocolVersion: PAVRA_FAMILY_CHAT_PROTOCOL_VERSION,
      capabilities: [PAVRA_FAMILY_CHAT_CAPABILITY],
      hostId: HOST_ID,
      nonce,
    });

    await vi.waitFor(() => expect(ws.sent).toHaveLength(1));
    const authFrame = JSON.parse(ws.sent[0]!) as {
      type: string;
      hostId: string;
      deviceId: string;
      proof: string;
    };
    expect(authFrame.type).toBe("auth");
    expect(authFrame.hostId).toBe(HOST_ID);
    expect(authFrame.deviceId).toBe(DEVICE_ID);
    const jwtPayload = decodeJwtPayload(authFrame.proof);
    expect(jwtPayload.htm).toBe("GET");
    expect(jwtPayload.htu).toBe(`${ORIGIN}${PAVRA_FAMILY_CHAT_WS_PATH}`);
    expect(typeof jwtPayload.ath).toBe("string");
    expect(pavraFamilyWsProofInput(HOST_ID, DEVICE_ID, nonce)).toContain(nonce);

    ws.emitFrame({ type: "authOk", deviceId: DEVICE_ID, memberId: MEMBER_ID });
    expect(controller.getSnapshot().connectionState).toBe("connected");

    // Send a message, force non-retryable denied -> failed -> retry reuses exact clientMessageId -> discard works.
    const outboxEntry = controller.sendMessage({
      roomId: ROOM_ID,
      text: "Hello family",
      mentions: [],
    });
    await vi.waitFor(() => expect(ws.sent).toHaveLength(2));
    const firstReq = JSON.parse(ws.sent[1]!) as {
      requestId: string;
      payload: { clientMessageId: string };
    };
    expect(firstReq.payload.clientMessageId).toBe(outboxEntry.clientMessageId);

    ws.emitFrame({ type: "res", requestId: firstReq.requestId, ok: false, error: "denied" });
    await vi.waitFor(() =>
      expect(
        controller.getSnapshot().outboxByClientMessageId[outboxEntry.clientMessageId]?.status,
      ).toBe("failed"),
    );

    expect(controller.retryOutboxMessage(outboxEntry.clientMessageId)).toBe(true);
    await vi.waitFor(() => expect(ws.sent).toHaveLength(3));
    const retryReq = JSON.parse(ws.sent[2]!) as {
      requestId: string;
      payload: { clientMessageId: string };
    };
    expect(retryReq.payload.clientMessageId).toBe(outboxEntry.clientMessageId);

    // Discard another draft before revocation.
    const draft2 = controller.sendMessage({ roomId: ROOM_ID, text: "Draft to drop", mentions: [] });
    expect(controller.discardOutboxMessage(draft2.clientMessageId)).toBe(true);
    expect(
      controller.getSnapshot().outboxByClientMessageId[draft2.clientMessageId],
    ).toBeUndefined();

    // Immediate teardown & wipe on revocation.
    ws.emitClose(PAVRA_FAMILY_WS_CLOSE_REVOKED, "revoked");
    expect(onRevoked).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().connectionState).toBe("revoked");
    expect(controller.getSnapshot().roomIds).toEqual([]);
    expect(Object.keys(controller.getSnapshot().outboxByClientMessageId)).toEqual([]);
    controller.dispose();
  });

  it("detects Phase 2 coordinator chatSupported: false without revoking the member session", async () => {
    const key = createTestDpopKey();
    const sockets: FakeWebSocket[] = [];
    const onRevoked = vi.fn();

    const transport = createMemberFamilyChatTransport({
      origin: ORIGIN,
      deviceId: DEVICE_ID,
      loadKey: () => Effect.succeed(key),
      cryptoLayer: TEST_CRYPTO_LAYER,
      createWebSocket: (url) => {
        const socket = new FakeWebSocket(url);
        sockets.push(socket);
        return socket;
      },
      probeHostReachable: async () => "active",
    });
    const controller = createFamilyChatController({ transport, onRevoked });
    controller.start();
    sockets[0]!.emitError("Unexpected server response: 404");
    sockets[0]!.emitClose(1006, "404 Not Found");

    await vi.waitFor(() => {
      expect(controller.getSnapshot().chatSupported).toBe(false);
      expect(controller.getSnapshot().connectionState).toBe("unsupported");
    });
    expect(onRevoked).not.toHaveBeenCalled();
    controller.dispose();
  });
});
