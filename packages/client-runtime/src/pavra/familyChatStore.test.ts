import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PavraFamilyChatEvent,
  PavraFamilyChatOwnerCommand,
  PavraFamilyChatOwnerResult,
  PavraFamilyDirectoryEntry,
  PavraFamilyInvocation,
  PavraFamilyMessage,
  PavraFamilyRoomDetail,
  PavraFamilyRoomSummary,
} from "@t3tools/contracts/pavraFamilyChat";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PavraFamilyError } from "./family.ts";
import { createFamilyChatController } from "./familyChatStore.ts";
import type {
  DownloadedFamilyFile,
  FamilyChatCommandResult,
  FamilyChatConnectionState,
  FamilyChatTransport,
  FamilyChatTransportListeners,
  FamilyChatTransportRole,
} from "./familyChatTransport.ts";

const MEMBER_ALICE = "11111111-1111-4111-8111-000000000010";
const MEMBER_BOB = "11111111-1111-4111-8111-000000000011";
const ROOM_PAVRA = "22222222-2222-4222-8222-000000000001";
const ROOM_GROUP = "22222222-2222-4222-8222-000000000002";
const ROOM_TOPIC = "22222222-2222-4222-8222-000000000003";
const MSG_1 = "33333333-3333-4333-8333-000000000001";
const MSG_2 = "33333333-3333-4333-8333-000000000002";
const MSG_3 = "33333333-3333-4333-8333-000000000003";
const MSG_4 = "33333333-3333-4333-8333-000000000004";
const CLIENT_MSG_1 = "44444444-4444-4444-8444-000000000001";
const CLIENT_MSG_2 = "44444444-4444-4444-8444-000000000002";
const CLIENT_MSG_3 = "44444444-4444-4444-8444-000000000003";
const INV_1 = "55555555-5555-4555-8555-000000000001";
const EXCERPT_1 = "66666666-6666-4666-8666-000000000001";

const T1 = "2026-12-18T02:00:00.000Z";
const T2 = "2026-12-18T02:05:00.000Z";
const T3 = "2026-12-18T02:10:00.000Z";

const DIRECTORY: readonly PavraFamilyDirectoryEntry[] = [
  { kind: "owner", id: "owner", name: "妈妈", avatar: "🌻" },
  { kind: "member", id: MEMBER_ALICE, name: "Alice", avatar: "🐱" },
  { kind: "member", id: MEMBER_BOB, name: "Bob", avatar: "🦊" },
];

const ROOM_PAVRA_SUMMARY: PavraFamilyRoomSummary = {
  id: ROOM_PAVRA,
  kind: "direct-pavra",
  title: "Pavra",
  participantIds: [MEMBER_ALICE],
  createdBy: MEMBER_ALICE,
  createdAt: T1,
  lastActivityAt: T1,
  lastSeq: 2,
  lastMessagePreview: "Hi Pavra",
  assistantEnabled: true,
  readOnly: false,
  originSummary: null,
};

const ROOM_GROUP_SUMMARY: PavraFamilyRoomSummary = {
  id: ROOM_GROUP,
  kind: "group",
  title: "周末出行",
  participantIds: ["owner", MEMBER_ALICE, MEMBER_BOB],
  createdBy: "owner",
  createdAt: T1,
  lastActivityAt: T3,
  lastSeq: 5,
  lastMessagePreview: "周六集合",
  assistantEnabled: true,
  readOnly: false,
  originSummary: null,
};

const ROOM_GROUP_DETAIL: PavraFamilyRoomDetail = {
  ...ROOM_GROUP_SUMMARY,
  origin: null,
  readCursors: [
    { actorId: "owner", lastReadSeq: 5, readAt: T3 },
    { actorId: MEMBER_ALICE, lastReadSeq: 2, readAt: T2 },
  ],
  mentionCandidates: [
    {
      target: { kind: "human", actorId: "owner" },
      label: "妈妈",
      avatar: "🌻",
      invocable: false,
    },
    {
      target: { kind: "pavra", targetId: "pavra" },
      label: "Pavra",
      avatar: null,
      invocable: true,
    },
  ],
};

function makeMessage(
  overrides: Partial<PavraFamilyMessage> & { readonly id: string; readonly seq: number },
): PavraFamilyMessage {
  return {
    id: overrides.id,
    roomId: overrides.roomId ?? ROOM_GROUP,
    seq: overrides.seq,
    clientMessageId: overrides.clientMessageId ?? null,
    author: overrides.author ?? {
      kind: "member",
      id: MEMBER_ALICE,
      name: "Alice",
      avatar: "🐱",
    },
    text: overrides.text ?? `msg-${overrides.seq}`,
    mentions: overrides.mentions ?? [],
    replyToMessageId: overrides.replyToMessageId ?? null,
    invocationId: overrides.invocationId ?? null,
    createdAt: overrides.createdAt ?? T2,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeFamilyChatTransport implements FamilyChatTransport<PavraFamilyChatOwnerCommand> {
  readonly role: FamilyChatTransportRole;
  readonly commands: Array<{
    readonly command: PavraFamilyChatOwnerCommand;
    readonly signal?: AbortSignal | undefined;
  }> = [];
  stopCount = 0;

  #state: FamilyChatConnectionState;
  #chatSupported: boolean;
  readonly #listeners = new Set<FamilyChatTransportListeners>();
  #handler: (
    command: PavraFamilyChatOwnerCommand,
    options?: { readonly signal?: AbortSignal | undefined },
  ) => Promise<PavraFamilyChatOwnerResult>;

  constructor(options: {
    readonly role?: FamilyChatTransportRole;
    readonly initialState?: FamilyChatConnectionState;
    readonly chatSupported?: boolean;
    readonly handler: (
      command: PavraFamilyChatOwnerCommand,
      options?: { readonly signal?: AbortSignal | undefined },
    ) => Promise<PavraFamilyChatOwnerResult>;
  }) {
    this.role = options.role ?? "member";
    this.#state = options.initialState ?? "offline";
    this.#chatSupported = options.chatSupported ?? true;
    this.#handler = options.handler;
  }

  getState(): FamilyChatConnectionState {
    return this.#state;
  }

  isChatSupported(): boolean {
    return this.#chatSupported;
  }

  setHandler(
    handler: (
      command: PavraFamilyChatOwnerCommand,
      options?: { readonly signal?: AbortSignal | undefined },
    ) => Promise<PavraFamilyChatOwnerResult>,
  ): void {
    this.#handler = handler;
  }

  setState(next: FamilyChatConnectionState, chatSupported?: boolean): void {
    this.#state = next;
    if (chatSupported !== undefined) this.#chatSupported = chatSupported;
    for (const listener of Array.from(this.#listeners)) {
      listener.onStateChange?.(next);
    }
  }

  emitEvent(event: PavraFamilyChatEvent): void {
    for (const listener of Array.from(this.#listeners)) {
      listener.onEvent?.(event);
    }
  }

  start(): void {
    // Driven explicitly by tests via setState.
  }

  stop(): void {
    this.stopCount += 1;
  }

  reconnect(): void {
    this.setState("connecting");
  }

  subscribe(listener: FamilyChatTransportListeners): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async send<C extends PavraFamilyChatOwnerCommand>(
    command: C,
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<FamilyChatCommandResult<C>> {
    this.commands.push({ command, signal: options?.signal });
    const result = await this.#handler(command, options);
    return result as FamilyChatCommandResult<C>;
  }

  async downloadFile(): Promise<DownloadedFamilyFile> {
    return {
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: "text/plain",
      sha256: "a".repeat(64),
      filename: "sample.txt",
    };
  }
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createFamilyChatController", () => {
  it("syncs directory, resolves room participants, pins direct-pavra, tracks unread counts, and supports dual-bounded pagination", async () => {
    const activeInvocation: PavraFamilyInvocation = {
      id: INV_1,
      roomId: ROOM_GROUP,
      triggerMessageId: MSG_3,
      targetKind: "pavra",
      status: "running",
      replyMessageId: null,
      errorCode: null,
      createdAt: T2,
      updatedAt: T2,
    };

    const transport = new FakeFamilyChatTransport({
      role: "member",
      handler: async (command): Promise<PavraFamilyChatOwnerResult> => {
        if (command.command === "sync") {
          return {
            command: "sync",
            selfActorId: MEMBER_ALICE,
            directory: DIRECTORY,
            rooms: [ROOM_GROUP_SUMMARY, ROOM_PAVRA_SUMMARY],
            readCursors: [
              { roomId: ROOM_PAVRA, lastReadSeq: 1, readAt: T1 },
              { roomId: ROOM_GROUP, lastReadSeq: 2, readAt: T2 },
            ],
            activeInvocations: [activeInvocation],
          };
        }
        if (command.command === "getMessages") {
          if (command.beforeSeq === undefined) {
            // Dual-bounded page: only 2 messages returned even though limit is 50, yet hasMore is true!
            return {
              command: "getMessages",
              room: ROOM_GROUP_DETAIL,
              messages: [
                makeMessage({ id: MSG_3, seq: 5, text: "newest" }),
                makeMessage({ id: MSG_2, seq: 4, text: "fourth" }),
              ],
              invocations: [activeInvocation],
              hasMore: true,
              nextBeforeSeq: 4,
            };
          }
          expect(command.beforeSeq).toBe(4);
          return {
            command: "getMessages",
            room: ROOM_GROUP_DETAIL,
            messages: [makeMessage({ id: MSG_1, seq: 3, text: "older" })],
            invocations: [],
            hasMore: false,
            nextBeforeSeq: null,
          };
        }
        throw new PavraFamilyError({ code: "invalid" });
      },
    });

    const controller = createFamilyChatController({ transport });
    transport.setState("connected");
    await flushMicrotasks();

    const snap1 = controller.getSnapshot();
    expect(snap1.synced).toBe(true);
    expect(snap1.selfActorId).toBe(MEMBER_ALICE);
    expect(snap1.directoryById["owner"]?.name).toBe("妈妈");
    // direct-pavra is pinned first even though group has a newer lastActivityAt.
    expect(snap1.roomIds).toEqual([ROOM_PAVRA, ROOM_GROUP]);
    expect(snap1.roomsById[ROOM_GROUP]?.participants.map((p) => p.name)).toEqual([
      "妈妈",
      "Alice",
      "Bob",
    ]);
    expect(snap1.unreadCountByRoomId[ROOM_PAVRA]).toBe(1);
    expect(snap1.unreadCountByRoomId[ROOM_GROUP]).toBe(3);
    expect(snap1.totalUnreadCount).toBe(4);
    expect(snap1.invocationsById[INV_1]?.status).toBe("running");

    // Open room -> loads roomDetailsById, messages ordered by seq asc, dual-bounded hasMore cursor.
    await controller.openRoom(ROOM_GROUP);
    const snap2 = controller.getSnapshot();
    expect(snap2.roomDetailsById[ROOM_GROUP]?.mentionCandidates).toHaveLength(2);
    expect(snap2.messagesByRoomId[ROOM_GROUP]?.map((m) => m.seq)).toEqual([4, 5]);
    expect(snap2.paginationByRoomId[ROOM_GROUP]).toEqual({
      loaded: true,
      loading: false,
      loadingMore: false,
      hasMore: true,
      nextBeforeSeq: 4,
    });

    // Load older page -> prepends in strict seq order and updates hasMore: false.
    await controller.loadOlderMessages(ROOM_GROUP);
    const snap3 = controller.getSnapshot();
    expect(snap3.messagesByRoomId[ROOM_GROUP]?.map((m) => m.seq)).toEqual([3, 4, 5]);
    expect(snap3.paginationByRoomId[ROOM_GROUP]?.hasMore).toBe(false);

    // Calling loadOlderMessages when hasMore is false is a no-op.
    expect(await controller.loadOlderMessages(ROOM_GROUP)).toBeNull();
    controller.dispose();
  });

  it("queues offline sends with frozen payloads, flushes sequentially on reconnect, reconciles without duplicates, and handles bounded retries + manual retry + discard", async () => {
    vi.useFakeTimers();

    const firstSendGate = deferred<PavraFamilyChatOwnerResult>();
    const secondSendGate = deferred<PavraFamilyChatOwnerResult>();
    const sentClientIds: Array<string> = [];
    let sendCallIndex = 0;

    const transport = new FakeFamilyChatTransport({
      role: "member",
      initialState: "offline",
      handler: async (command): Promise<PavraFamilyChatOwnerResult> => {
        if (command.command === "sync") {
          return {
            command: "sync",
            selfActorId: MEMBER_ALICE,
            directory: DIRECTORY,
            rooms: [ROOM_GROUP_SUMMARY],
            readCursors: [{ roomId: ROOM_GROUP, lastReadSeq: 5, readAt: T3 }],
            activeInvocations: [],
          };
        }
        if (command.command === "sendMessage") {
          sentClientIds.push(command.clientMessageId);
          sendCallIndex += 1;
          if (sendCallIndex === 1) return firstSendGate.promise;
          if (sendCallIndex === 2) return secondSendGate.promise;
          throw new PavraFamilyError({ code: "unavailable" });
        }
        throw new PavraFamilyError({ code: "invalid" });
      },
    });

    const controller = createFamilyChatController({
      transport,
      maxTransientRetries: 3,
      outboxRetryBaseDelayMs: 100,
    });

    // Submit two messages while offline; verify mentions array is frozen against caller mutation.
    const mutableMentions: Array<{
      target: { kind: "pavra"; targetId: "pavra" };
      offset: number;
      length: number;
    }> = [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 }];
    const draft1 = controller.sendMessage({
      roomId: ROOM_GROUP,
      clientMessageId: CLIENT_MSG_1,
      text: "@Pavra first offline",
      mentions: mutableMentions,
      replyToMessageId: MSG_1,
    });
    mutableMentions.length = 0;
    const draft2 = controller.sendMessage({
      roomId: ROOM_GROUP,
      clientMessageId: CLIENT_MSG_2,
      text: "second offline",
    });

    expect(draft1.status).toBe("queued");
    expect(draft1.mentions).toHaveLength(1);
    expect(draft2.status).toBe("queued");
    expect(
      controller.getSnapshot().outboxByRoomId[ROOM_GROUP]?.map((e) => e.clientMessageId),
    ).toEqual([CLIENT_MSG_1, CLIENT_MSG_2]);

    // Reconnect -> auto-sync -> flushes msg 1 FIRST (msg 2 waits sequentially).
    transport.setState("connected");
    await flushMicrotasks();
    expect(sentClientIds).toEqual([CLIENT_MSG_1]);
    expect(controller.getSnapshot().outboxByClientMessageId[CLIENT_MSG_1]?.status).toBe("sending");
    expect(controller.getSnapshot().outboxByClientMessageId[CLIENT_MSG_2]?.status).toBe("queued");

    // Reconcile msg 1 via realtime message.created BEFORE command ack arrives -> zero duplicates!
    const msg1Server = makeMessage({
      id: MSG_2,
      seq: 6,
      clientMessageId: CLIENT_MSG_1,
      text: "@Pavra first offline",
    });
    transport.emitEvent({ type: "message.created", message: msg1Server, invocation: null });
    expect(controller.getSnapshot().outboxByClientMessageId[CLIENT_MSG_1]).toBeUndefined();
    expect(controller.getSnapshot().messagesByRoomId[ROOM_GROUP]).toHaveLength(1);

    // Command ack for msg 1 arrives next -> still zero duplicates, and msg 2 starts sending!
    firstSendGate.resolve({
      command: "sendMessage",
      message: msg1Server,
      invocation: null,
      deduplicated: false,
    });
    await flushMicrotasks();
    expect(controller.getSnapshot().messagesByRoomId[ROOM_GROUP]).toHaveLength(1);
    expect(sentClientIds).toEqual([CLIENT_MSG_1, CLIENT_MSG_2]);

    // Reconcile msg 2 via ack first, then late message.created -> still zero duplicates!
    const msg2Server = makeMessage({
      id: MSG_3,
      seq: 7,
      clientMessageId: CLIENT_MSG_2,
      text: "second offline",
    });
    secondSendGate.resolve({
      command: "sendMessage",
      message: msg2Server,
      invocation: null,
      deduplicated: false,
    });
    await flushMicrotasks();
    transport.emitEvent({ type: "message.created", message: msg2Server, invocation: null });
    expect(controller.getSnapshot().outboxByClientMessageId[CLIENT_MSG_2]).toBeUndefined();
    expect(controller.getSnapshot().messagesByRoomId[ROOM_GROUP]?.map((m) => m.id)).toEqual([
      MSG_2,
      MSG_3,
    ]);

    // Transient failures retry up to 3 times (4 attempts total) then settle to "failed".
    const transientAttempts: Array<string> = [];
    transport.setHandler(async (command) => {
      if (command.command === "sendMessage") {
        transientAttempts.push(command.clientMessageId);
        throw new PavraFamilyError({ code: "unavailable" });
      }
      throw new PavraFamilyError({ code: "invalid" });
    });

    controller.sendMessage({
      roomId: ROOM_GROUP,
      clientMessageId: CLIENT_MSG_3,
      text: "flaky message",
    });
    await flushMicrotasks();
    expect(transientAttempts).toEqual([CLIENT_MSG_3]);
    expect(controller.getSnapshot().outboxByClientMessageId[CLIENT_MSG_3]?.status).toBe("retrying");

    await vi.advanceTimersByTimeAsync(100); // retry 1
    await flushMicrotasks();
    expect(transientAttempts).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(200); // retry 2
    await flushMicrotasks();
    expect(transientAttempts).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(400); // retry 3 -> exhausts retries -> failed
    await flushMicrotasks();
    expect(transientAttempts).toHaveLength(4);
    expect(controller.getSnapshot().outboxByClientMessageId[CLIENT_MSG_3]).toMatchObject({
      status: "failed",
      errorCode: "unavailable",
      attempts: 4,
    });

    // Manual retry reuses the EXACT clientMessageId and succeeds!
    const retryIds: Array<string> = [];
    transport.setHandler(async (command) => {
      if (command.command === "sendMessage") {
        retryIds.push(command.clientMessageId);
        return {
          command: "sendMessage",
          message: makeMessage({
            id: MSG_4,
            seq: 8,
            clientMessageId: command.clientMessageId,
            text: command.text,
          }),
          invocation: null,
          deduplicated: false,
        };
      }
      throw new PavraFamilyError({ code: "invalid" });
    });
    expect(controller.retryOutboxMessage(CLIENT_MSG_3)).toBe(true);
    await flushMicrotasks();
    expect(retryIds).toEqual([CLIENT_MSG_3]);
    expect(controller.getSnapshot().outboxByClientMessageId[CLIENT_MSG_3]).toBeUndefined();

    // Non-transient 4xx (denied) settles immediately to "failed" with 0 retries, then discard removes it.
    let deniedCalls = 0;
    transport.setHandler(async () => {
      deniedCalls += 1;
      throw new PavraFamilyError({ code: "denied" });
    });
    const deniedDraft = controller.sendMessage({
      roomId: ROOM_GROUP,
      text: "forbidden @Pavra",
    });
    await flushMicrotasks();
    expect(deniedCalls).toBe(1);
    expect(
      controller.getSnapshot().outboxByClientMessageId[deniedDraft.clientMessageId],
    ).toMatchObject({
      status: "failed",
      errorCode: "denied",
      attempts: 1,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(deniedCalls).toBe(1);

    expect(controller.discardOutboxMessage(deniedDraft.clientMessageId)).toBe(true);
    expect(
      controller.getSnapshot().outboxByClientMessageId[deniedDraft.clientMessageId],
    ).toBeUndefined();

    controller.dispose();
  });

  it("debounces monotonic read receipts by 400ms and flushes immediately on room exit or backgrounding", async () => {
    vi.useFakeTimers();
    const markReadCalls: Array<{ readonly roomId: string; readonly lastReadSeq: number }> = [];

    const transport = new FakeFamilyChatTransport({
      role: "member",
      handler: async (command): Promise<PavraFamilyChatOwnerResult> => {
        if (command.command === "sync") {
          return {
            command: "sync",
            selfActorId: MEMBER_ALICE,
            directory: DIRECTORY,
            rooms: [ROOM_GROUP_SUMMARY],
            readCursors: [{ roomId: ROOM_GROUP, lastReadSeq: 2, readAt: T2 }],
            activeInvocations: [],
          };
        }
        if (command.command === "markRead") {
          markReadCalls.push({ roomId: command.roomId, lastReadSeq: command.lastReadSeq });
          return {
            command: "markRead",
            roomId: command.roomId,
            lastReadSeq: command.lastReadSeq,
            readAt: T3,
          };
        }
        throw new PavraFamilyError({ code: "invalid" });
      },
    });

    const controller = createFamilyChatController({ transport, readDebounceMs: 400 });
    transport.setState("connected");
    await flushMicrotasks();

    // Regressions (<= sentReadSeq = 2) are ignored.
    controller.markRoomRead(ROOM_GROUP, 1);
    controller.markRoomRead(ROOM_GROUP, 2);
    await vi.advanceTimersByTimeAsync(500);
    expect(markReadCalls).toEqual([]);

    // Rapid advances coalesce into a single markRead after 400ms.
    controller.markRoomRead(ROOM_GROUP, 3);
    await vi.advanceTimersByTimeAsync(200);
    controller.markRoomRead(ROOM_GROUP, 4);
    await vi.advanceTimersByTimeAsync(399);
    expect(markReadCalls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(markReadCalls).toEqual([{ roomId: ROOM_GROUP, lastReadSeq: 4 }]);
    expect(controller.getSnapshot().unreadCountByRoomId[ROOM_GROUP]).toBe(1);

    // Backgrounding (setAppActive(false)) or explicit flushReadReceipts() sends immediately.
    controller.markRoomRead(ROOM_GROUP, 5);
    expect(markReadCalls).toHaveLength(1);
    controller.setAppActive(false);
    await flushMicrotasks();
    expect(markReadCalls).toEqual([
      { roomId: ROOM_GROUP, lastReadSeq: 4 },
      { roomId: ROOM_GROUP, lastReadSeq: 5 },
    ]);
    expect(controller.getSnapshot().unreadCountByRoomId[ROOM_GROUP]).toBe(0);

    // Repeating seq 5 is a monotonic no-op.
    controller.markRoomRead(ROOM_GROUP, 5);
    await controller.flushReadReceipts();
    expect(markReadCalls).toHaveLength(2);

    controller.dispose();
  });

  it("supports owner-only mutations and rejects them on member controllers", async () => {
    const sharedRoom: PavraFamilyRoomDetail = {
      ...ROOM_GROUP_DETAIL,
      id: ROOM_TOPIC,
      kind: "topic",
      title: "Shared excerpt",
      assistantEnabled: false,
      originSummary: { kind: "owner-excerpt", excerptCount: 1, fileCount: 0 },
      origin: {
        kind: "owner-excerpt",
        excerpts: [{ id: EXCERPT_1, label: "Summary", text: "Saturday 10am" }],
        files: [],
      },
    };

    const ownerTransport = new FakeFamilyChatTransport({
      role: "owner",
      initialState: "connected",
      handler: async (command): Promise<PavraFamilyChatOwnerResult> => {
        if (command.command === "shareSideChat") {
          return { command: "shareSideChat", room: sharedRoom };
        }
        if (command.command === "setAssistantEnabled") {
          return {
            command: "setAssistantEnabled",
            room: { ...sharedRoom, assistantEnabled: command.enabled },
          };
        }
        if (command.command === "updateGroupParticipants") {
          // Owner removed themselves -> server returns room: null.
          return { command: "updateGroupParticipants", roomId: command.roomId, room: null };
        }
        throw new PavraFamilyError({ code: "invalid" });
      },
    });

    const ownerController = createFamilyChatController({
      transport: ownerTransport,
      autoSyncOnConnect: false,
    });

    await ownerController.shareSideChat({
      sourceThreadId: ThreadId.make("pavra-assistant-side-1"),
      title: "Shared excerpt",
      participantIds: ["owner", MEMBER_ALICE],
      excerpts: [{ label: "Summary", text: "Saturday 10am" }],
      files: [],
      assistantEnabled: false,
      confirmed: true,
    });
    expect(ownerController.getSnapshot().roomsById[ROOM_TOPIC]?.assistantEnabled).toBe(false);

    await ownerController.setAssistantEnabled(ROOM_TOPIC, true);
    expect(ownerController.getSnapshot().roomsById[ROOM_TOPIC]?.assistantEnabled).toBe(true);

    await ownerController.updateGroupParticipants(ROOM_TOPIC, [MEMBER_ALICE]);
    expect(ownerController.getSnapshot().roomsById[ROOM_TOPIC]).toBeUndefined();
    ownerController.dispose();

    // Member controller refuses owner-only commands locally.
    const memberTransport = new FakeFamilyChatTransport({
      role: "member",
      initialState: "connected",
      handler: async () => {
        throw new PavraFamilyError({ code: "invalid" });
      },
    });
    const memberController = createFamilyChatController({
      transport: memberTransport,
      autoSyncOnConnect: false,
    });
    await expect(memberController.setAssistantEnabled(ROOM_GROUP, true)).rejects.toMatchObject({
      code: "denied",
    });
    expect(memberTransport.commands).toHaveLength(0);
    memberController.dispose();
  });

  it("immediately closes transport, cancels timers/in-flight requests, and wipes all state on revoked or reset", async () => {
    vi.useFakeTimers();
    const pendingOpen = deferred<PavraFamilyChatOwnerResult>();
    let capturedAbortSignal: AbortSignal | undefined;
    let revokedCallbackCount = 0;

    const transport = new FakeFamilyChatTransport({
      role: "member",
      handler: async (command, options): Promise<PavraFamilyChatOwnerResult> => {
        if (command.command === "sync") {
          return {
            command: "sync",
            selfActorId: MEMBER_ALICE,
            directory: DIRECTORY,
            rooms: [ROOM_GROUP_SUMMARY],
            readCursors: [{ roomId: ROOM_GROUP, lastReadSeq: 2, readAt: T2 }],
            activeInvocations: [],
          };
        }
        if (command.command === "getMessages") {
          capturedAbortSignal = options?.signal;
          return pendingOpen.promise;
        }
        throw new PavraFamilyError({ code: "unavailable" });
      },
    });

    const controller = createFamilyChatController({
      transport,
      onRevoked: () => {
        revokedCallbackCount += 1;
      },
    });

    transport.setState("connected");
    await flushMicrotasks();

    // Arm a read debounce timer, an outbox entry, and an in-flight openRoom request.
    controller.markRoomRead(ROOM_GROUP, 4);
    const openPromise = controller.openRoom(ROOM_GROUP);
    controller.sendMessage({ roomId: ROOM_GROUP, text: "queued draft" });
    await flushMicrotasks();

    expect(controller.getSnapshot().roomIds).toEqual([ROOM_GROUP]);
    expect(Object.keys(controller.getSnapshot().outboxByClientMessageId)).toHaveLength(1);
    expect(capturedAbortSignal?.aborted).toBe(false);

    // Revocation event immediately wipes everything and cancels timers & in-flight requests.
    transport.emitEvent({ type: "revoked" });

    expect(revokedCallbackCount).toBe(1);
    expect(transport.stopCount).toBe(1);
    expect(capturedAbortSignal?.aborted).toBe(true);
    const wiped = controller.getSnapshot();
    expect(wiped.connectionState).toBe("revoked");
    expect(wiped.selfActorId).toBeNull();
    expect(wiped.directory).toEqual([]);
    expect(wiped.roomIds).toEqual([]);
    expect(wiped.roomsById).toEqual({});
    expect(wiped.roomDetailsById).toEqual({});
    expect(wiped.messagesByRoomId).toEqual({});
    expect(wiped.invocationsById).toEqual({});
    expect(wiped.outboxByClientMessageId).toEqual({});
    expect(wiped.totalUnreadCount).toBe(0);

    // Late resolution of the pre-revocation in-flight request MUST NOT repopulate state.
    pendingOpen.resolve({
      command: "getMessages",
      room: ROOM_GROUP_DETAIL,
      messages: [makeMessage({ id: MSG_1, seq: 1 })],
      invocations: [],
      hasMore: false,
      nextBeforeSeq: null,
    });
    expect(await openPromise).toBeNull();
    expect(controller.getSnapshot().messagesByRoomId).toEqual({});

    // Advancing timers after wipe triggers zero markRead or outbox calls.
    const commandsAtRevoke = transport.commands.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transport.commands).toHaveLength(commandsAtRevoke);

    // Explicit reset() (e.g. logout / forgetLocal / coordinator switch) wipes state to offline too.
    const transport2 = new FakeFamilyChatTransport({
      role: "owner",
      handler: async () => ({
        command: "sync",
        selfActorId: "owner",
        directory: DIRECTORY,
        rooms: [ROOM_GROUP_SUMMARY],
        readCursors: [],
        activeInvocations: [],
      }),
    });
    const controller2 = createFamilyChatController({ transport: transport2 });
    transport2.setState("connected");
    await flushMicrotasks();
    expect(controller2.getSnapshot().roomIds).toEqual([ROOM_GROUP]);

    controller2.reset();
    expect(transport2.stopCount).toBe(1);
    expect(controller2.getSnapshot().connectionState).toBe("offline");
    expect(controller2.getSnapshot().roomIds).toEqual([]);
    expect(controller2.getSnapshot().directory).toEqual([]);

    controller.dispose();
    controller2.dispose();
  });

  it("syncs open room mentionCandidates on room.upsert and directory.updated and omits assistantEnabled for member createTopic", async () => {
    const createTopicPayloads: Array<
      Extract<PavraFamilyChatOwnerCommand, { command: "createTopic" }>
    > = [];
    const transport = new FakeFamilyChatTransport({
      role: "member",
      handler: async (command): Promise<PavraFamilyChatOwnerResult> => {
        if (command.command === "sync") {
          return {
            command: "sync",
            selfActorId: MEMBER_ALICE,
            directory: DIRECTORY,
            rooms: [ROOM_GROUP_SUMMARY],
            readCursors: [],
            activeInvocations: [],
          };
        }
        if (command.command === "getMessages") {
          return {
            command: "getMessages",
            room: ROOM_GROUP_DETAIL,
            messages: [],
            invocations: [],
            hasMore: false,
            nextBeforeSeq: null,
          };
        }
        if (command.command === "createTopic") {
          createTopicPayloads.push(command);
          return {
            command: "createTopic",
            room: {
              ...ROOM_GROUP_DETAIL,
              id: ROOM_TOPIC,
              kind: "topic",
              title: command.title,
              assistantEnabled: false,
            },
          };
        }
        throw new PavraFamilyError({ code: "invalid" });
      },
    });

    const controller = createFamilyChatController({ transport });
    transport.setState("connected");
    await flushMicrotasks();
    await controller.openRoom(ROOM_GROUP);

    expect(
      controller.getSnapshot().roomDetailsById[ROOM_GROUP]?.mentionCandidates.map((c) => c.target),
    ).toEqual([
      { kind: "human", actorId: "owner" },
      { kind: "pavra", targetId: "pavra" },
    ]);

    // Owner disables Pavra and removes Bob -> Pavra immediately disappears and human candidates match participantIds.
    transport.emitEvent({
      type: "room.upsert",
      room: {
        ...ROOM_GROUP_SUMMARY,
        assistantEnabled: false,
        participantIds: ["owner", MEMBER_ALICE],
      },
    });
    expect(
      controller.getSnapshot().roomDetailsById[ROOM_GROUP]?.mentionCandidates.map((c) => c.target),
    ).toEqual([{ kind: "human", actorId: "owner" }]);

    // Owner re-enables Pavra and adds Bob back -> both Bob and Pavra appear immediately.
    transport.emitEvent({
      type: "room.upsert",
      room: {
        ...ROOM_GROUP_SUMMARY,
        assistantEnabled: true,
        participantIds: ["owner", MEMBER_ALICE, MEMBER_BOB],
      },
    });
    expect(
      controller.getSnapshot().roomDetailsById[ROOM_GROUP]?.mentionCandidates.map((c) => c.target),
    ).toEqual([
      { kind: "human", actorId: "owner" },
      { kind: "human", actorId: MEMBER_BOB },
      { kind: "pavra", targetId: "pavra" },
    ]);

    // Directory rename updates mention candidate label live.
    transport.emitEvent({
      type: "directory.updated",
      directory: [
        { kind: "owner", id: "owner", name: "Mom", avatar: "🌻" },
        { kind: "member", id: MEMBER_ALICE, name: "Alice", avatar: "🐱" },
        { kind: "member", id: MEMBER_BOB, name: "Bobby", avatar: "🦊" },
      ],
    });
    expect(
      controller.getSnapshot().roomDetailsById[ROOM_GROUP]?.mentionCandidates.map((c) => c.label),
    ).toEqual(["Mom", "Bobby", "Pavra"]);

    // Read-only room clears mentionCandidates completely.
    transport.emitEvent({
      type: "room.upsert",
      room: { ...ROOM_GROUP_SUMMARY, readOnly: true },
    });
    expect(controller.getSnapshot().roomDetailsById[ROOM_GROUP]?.mentionCandidates).toEqual([]);

    // Defense-in-depth: member createTopic omits assistantEnabled even if caller passes true.
    await controller.createTopic({
      sourceRoomId: ROOM_GROUP,
      title: "Weekend prep",
      participantIds: ["owner", MEMBER_ALICE],
      assistantEnabled: true,
    });
    expect(createTopicPayloads).toHaveLength(1);
    expect("assistantEnabled" in createTopicPayloads[0]!).toBe(false);

    controller.dispose();
  });

  it("manages room workers on owner controller, blocks worker commands on member controller, and syncs live worker mention candidates", async () => {
    const WORKER_1 = "1".repeat(64);
    const attachedWorker = {
      workerId: WORKER_1,
      workerName: "前端",
      machineName: "Mac",
      allowMemberMentions: false,
      joinedAfterSeq: 5,
      joinedAt: T3,
    };

    const ownerTransport = new FakeFamilyChatTransport({
      role: "owner",
      initialState: "connected",
      handler: async (command): Promise<PavraFamilyChatOwnerResult> => {
        if (command.command === "sync") {
          return {
            command: "sync",
            selfActorId: "owner",
            directory: DIRECTORY,
            rooms: [ROOM_GROUP_SUMMARY],
            readCursors: [],
            activeInvocations: [],
          };
        }
        if (command.command === "listAttachableWorkers") {
          return {
            command: "listAttachableWorkers",
            workers: [
              {
                workerId: WORKER_1,
                workerName: "前端",
                machineName: "Mac",
                status: "completed",
                kind: "project",
              },
            ],
          };
        }
        if (command.command === "addRoomWorker") {
          return {
            command: "addRoomWorker",
            room: {
              ...ROOM_GROUP_DETAIL,
              workers: [attachedWorker],
              mentionCandidates: [
                ...ROOM_GROUP_DETAIL.mentionCandidates,
                {
                  target: { kind: "worker", workerId: WORKER_1 },
                  label: "前端",
                  avatar: null,
                  invocable: true,
                  machineName: "Mac",
                },
              ],
            },
          };
        }
        if (command.command === "setRoomWorkerPermissions") {
          return {
            command: "setRoomWorkerPermissions",
            room: {
              ...ROOM_GROUP_DETAIL,
              workers: [{ ...attachedWorker, allowMemberMentions: command.allowMemberMentions }],
            },
          };
        }
        if (command.command === "removeRoomWorker") {
          return {
            command: "removeRoomWorker",
            room: { ...ROOM_GROUP_DETAIL },
          };
        }
        throw new PavraFamilyError({ code: "invalid" });
      },
    });
    const ownerController = createFamilyChatController({ transport: ownerTransport });
    await ownerController.sync();

    const listed = await ownerController.listAttachableWorkers();
    expect(listed.workers).toHaveLength(1);

    await ownerController.addRoomWorker({ roomId: ROOM_GROUP, workerId: WORKER_1 });
    expect(ownerController.getSnapshot().roomsById[ROOM_GROUP]?.workers).toEqual([attachedWorker]);

    await ownerController.setRoomWorkerPermissions(ROOM_GROUP, WORKER_1, true);
    expect(
      ownerController.getSnapshot().roomsById[ROOM_GROUP]?.workers?.[0]?.allowMemberMentions,
    ).toBe(true);

    // Removing the last worker clears `workers` via both mutation response and room.upsert.
    await ownerController.removeRoomWorker(ROOM_GROUP, WORKER_1);
    expect(ownerController.getSnapshot().roomsById[ROOM_GROUP]?.workers).toBeUndefined();
    ownerController.dispose();

    // Member controller refuses owner-only worker commands and syncs member-visible worker candidates on room.upsert.
    const memberTransport = new FakeFamilyChatTransport({
      role: "member",
      handler: async (command): Promise<PavraFamilyChatOwnerResult> => {
        if (command.command === "sync") {
          return {
            command: "sync",
            selfActorId: MEMBER_ALICE,
            directory: DIRECTORY,
            rooms: [ROOM_GROUP_SUMMARY],
            readCursors: [],
            activeInvocations: [],
          };
        }
        if (command.command === "getMessages") {
          return {
            command: "getMessages",
            room: ROOM_GROUP_DETAIL,
            messages: [],
            invocations: [],
            hasMore: false,
            nextBeforeSeq: null,
          };
        }
        throw new PavraFamilyError({ code: "invalid" });
      },
    });
    const memberController = createFamilyChatController({ transport: memberTransport });
    memberTransport.setState("connected");
    await flushMicrotasks();
    await memberController.openRoom(ROOM_GROUP);

    await expect(memberController.listAttachableWorkers()).rejects.toMatchObject({
      code: "denied",
    });
    await expect(
      memberController.addRoomWorker({ roomId: ROOM_GROUP, workerId: WORKER_1 }),
    ).rejects.toMatchObject({ code: "denied" });
    await expect(memberController.removeRoomWorker(ROOM_GROUP, WORKER_1)).rejects.toMatchObject({
      code: "denied",
    });
    await expect(
      memberController.setRoomWorkerPermissions(ROOM_GROUP, WORKER_1, true),
    ).rejects.toMatchObject({ code: "denied" });

    // room.upsert with allowMemberMentions: false hides worker from member mentionCandidates.
    memberTransport.emitEvent({
      type: "room.upsert",
      room: { ...ROOM_GROUP_SUMMARY, workers: [attachedWorker] },
    });
    expect(
      memberController
        .getSnapshot()
        .roomDetailsById[ROOM_GROUP]?.mentionCandidates.some((c) => c.target.kind === "worker"),
    ).toBe(false);

    // room.upsert flipping allowMemberMentions: true exposes worker immediately!
    memberTransport.emitEvent({
      type: "room.upsert",
      room: {
        ...ROOM_GROUP_SUMMARY,
        workers: [{ ...attachedWorker, allowMemberMentions: true }],
      },
    });
    expect(
      memberController
        .getSnapshot()
        .roomDetailsById[ROOM_GROUP]?.mentionCandidates.filter((c) => c.target.kind === "worker")
        .map((c) => c.label),
    ).toEqual(["前端"]);

    // room.upsert omitting workers (last worker removed) clears room.workers & mention candidate!
    memberTransport.emitEvent({
      type: "room.upsert",
      room: ROOM_GROUP_SUMMARY,
    });
    expect(memberController.getSnapshot().roomDetailsById[ROOM_GROUP]?.workers).toBeUndefined();
    expect(
      memberController
        .getSnapshot()
        .roomDetailsById[ROOM_GROUP]?.mentionCandidates.some((c) => c.target.kind === "worker"),
    ).toBe(false);
    memberController.dispose();
  });
});
