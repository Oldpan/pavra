// oxlint-disable effecttsgo/global-timers -- Imperative read-receipt debounce and outbox retry timers must arm and cancel synchronously on room exit, backgrounding, or revocation.
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraFamilyErrorCode } from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_MESSAGE_PREVIEW_MAX_CHARS,
  type PavraFamilyChatAddRoomWorkerResult,
  type PavraFamilyChatCreateDmResult,
  type PavraFamilyChatCreateGroupResult,
  type PavraFamilyChatCreateTopicResult,
  type PavraFamilyChatEvent,
  type PavraFamilyChatLeaveRoomResult,
  type PavraFamilyChatListAttachableWorkersResult,
  type PavraFamilyChatMessagesResult,
  type PavraFamilyChatOwnerCommand,
  type PavraFamilyChatRemoveRoomWorkerResult,
  type PavraFamilyChatSetAssistantEnabledResult,
  type PavraFamilyChatSetRoomWorkerPermissionsResult,
  type PavraFamilyChatShareSideChatResult,
  type PavraFamilyChatSyncResult,
  type PavraFamilyChatUpdateGroupParticipantsResult,
  type PavraFamilyClientMessageId,
  type PavraFamilyDirectoryEntry,
  type PavraFamilyHumanActorId,
  type PavraFamilyInvocation,
  type PavraFamilyMentionCandidate,
  type PavraFamilyMentionInput,
  type PavraFamilyMentionTarget,
  type PavraFamilyMessage,
  type PavraFamilyMessageId,
  type PavraFamilyReadCursor,
  type PavraFamilyRoomDetail,
  type PavraFamilyRoomId,
  type PavraFamilyRoomSummary,
  type PavraFamilySharedExcerptInput,
  type PavraFamilySharedFileId,
  type PavraFamilyShareFileRef,
} from "@t3tools/contracts/pavraFamilyChat";
import type { PavraFamilyOutboxStatus } from "@t3tools/shared/pavra/familyChatCopy";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";

import { familyErrorCode, PavraFamilyError } from "./family.ts";
import type {
  DownloadedFamilyFile,
  FamilyChatConnectionState,
  FamilyChatTransport,
  FamilyChatTransportRole,
} from "./familyChatTransport.ts";
import { resolvePavraRandomBytes } from "./random.ts";

const DEFAULT_READ_DEBOUNCE_MS = 400;
const DEFAULT_MAX_TRANSIENT_RETRIES = 3;
const DEFAULT_OUTBOX_RETRY_BASE_DELAY_MS = 500;

export type FamilyChatOutboxStatus = PavraFamilyOutboxStatus;

export interface FamilyChatOutboxEntry {
  readonly clientMessageId: PavraFamilyClientMessageId;
  readonly roomId: PavraFamilyRoomId;
  readonly text: string;
  readonly mentions: readonly PavraFamilyMentionInput[];
  readonly replyToMessageId?: PavraFamilyMessageId | undefined;
  readonly status: FamilyChatOutboxStatus;
  readonly attempts: number;
  readonly errorCode: PavraFamilyErrorCode | null;
  readonly createdAt: string;
}

export interface FamilyChatResolvedRoom extends PavraFamilyRoomSummary {
  readonly participants: readonly PavraFamilyDirectoryEntry[];
  readonly unreadCount: number;
  readonly selfLastReadSeq: number;
}

export interface FamilyChatRoomPaginationState {
  readonly loaded: boolean;
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly hasMore: boolean;
  readonly nextBeforeSeq: number | null;
}

export interface FamilyChatSnapshot {
  readonly role: FamilyChatTransportRole;
  readonly connectionState: FamilyChatConnectionState;
  readonly chatSupported: boolean;
  readonly workersSupported: boolean;
  readonly synced: boolean;
  readonly syncing: boolean;
  readonly syncErrorCode: PavraFamilyErrorCode | null;
  readonly selfActorId: PavraFamilyHumanActorId | null;
  readonly directoryById: Readonly<Record<string, PavraFamilyDirectoryEntry>>;
  readonly directory: readonly PavraFamilyDirectoryEntry[];
  readonly roomsById: Readonly<Record<string, FamilyChatResolvedRoom>>;
  readonly roomIds: readonly PavraFamilyRoomId[];
  readonly roomDetailsById: Readonly<Record<string, PavraFamilyRoomDetail>>;
  readonly messagesByRoomId: Readonly<Record<string, readonly PavraFamilyMessage[]>>;
  readonly paginationByRoomId: Readonly<Record<string, FamilyChatRoomPaginationState>>;
  readonly invocationsById: Readonly<Record<string, PavraFamilyInvocation>>;
  readonly selfReadSeqByRoomId: Readonly<Record<string, number>>;
  readonly unreadCountByRoomId: Readonly<Record<string, number>>;
  readonly totalUnreadCount: number;
  readonly outboxByClientMessageId: Readonly<Record<string, FamilyChatOutboxEntry>>;
  readonly outboxByRoomId: Readonly<Record<string, readonly FamilyChatOutboxEntry[]>>;
}

export interface SendFamilyChatMessageInput {
  readonly roomId: PavraFamilyRoomId;
  readonly text: string;
  readonly mentions?: readonly PavraFamilyMentionInput[] | undefined;
  readonly replyToMessageId?: PavraFamilyMessageId | undefined;
  readonly clientMessageId?: PavraFamilyClientMessageId | undefined;
}

export interface FamilyChatControllerOptions {
  readonly transport: FamilyChatTransport<PavraFamilyChatOwnerCommand> | FamilyChatTransport;
  readonly autoSyncOnConnect?: boolean | undefined;
  readonly readDebounceMs?: number | undefined;
  readonly maxTransientRetries?: number | undefined;
  readonly outboxRetryBaseDelayMs?: number | undefined;
  readonly createClientMessageId?: (() => PavraFamilyClientMessageId) | undefined;
  readonly onRevoked?: (() => void) | undefined;
}

export interface FamilyChatController {
  readonly role: FamilyChatTransportRole;
  readonly getSnapshot: () => FamilyChatSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly start: () => void;
  readonly stop: () => void;
  readonly reconnect: () => void;
  readonly setNetworkOnline: (online: boolean) => void;
  readonly setAppActive: (active: boolean) => void;
  readonly sync: () => Promise<PavraFamilyChatSyncResult | null>;
  readonly openRoom: (
    roomId: PavraFamilyRoomId,
    options?: { readonly limit?: number | undefined },
  ) => Promise<PavraFamilyChatMessagesResult | null>;
  readonly loadOlderMessages: (
    roomId: PavraFamilyRoomId,
    options?: { readonly limit?: number | undefined },
  ) => Promise<PavraFamilyChatMessagesResult | null>;
  readonly createDm: (
    peerActorId: PavraFamilyHumanActorId,
  ) => Promise<PavraFamilyChatCreateDmResult>;
  readonly createGroup: (input: {
    readonly title: string;
    readonly participantIds: readonly PavraFamilyHumanActorId[];
  }) => Promise<PavraFamilyChatCreateGroupResult>;
  readonly createTopic: (input: {
    readonly sourceRoomId: PavraFamilyRoomId;
    readonly title: string;
    readonly participantIds: readonly PavraFamilyHumanActorId[];
    readonly seedMessageId?: PavraFamilyMessageId | undefined;
    readonly seedQuote?: string | undefined;
    readonly assistantEnabled?: boolean | undefined;
  }) => Promise<PavraFamilyChatCreateTopicResult>;
  readonly leaveRoom: (roomId: PavraFamilyRoomId) => Promise<PavraFamilyChatLeaveRoomResult>;
  readonly setAssistantEnabled: (
    roomId: PavraFamilyRoomId,
    enabled: boolean,
  ) => Promise<PavraFamilyChatSetAssistantEnabledResult>;
  readonly updateGroupParticipants: (
    roomId: PavraFamilyRoomId,
    participantIds: readonly PavraFamilyHumanActorId[],
  ) => Promise<PavraFamilyChatUpdateGroupParticipantsResult>;
  readonly shareSideChat: (input: {
    readonly sourceThreadId: ThreadId;
    readonly title: string;
    readonly participantIds: readonly PavraFamilyHumanActorId[];
    readonly excerpts: readonly PavraFamilySharedExcerptInput[];
    readonly files: readonly PavraFamilyShareFileRef[];
    readonly assistantEnabled: boolean;
    readonly confirmed: true;
  }) => Promise<PavraFamilyChatShareSideChatResult>;
  readonly listAttachableWorkers: () => Promise<PavraFamilyChatListAttachableWorkersResult>;
  readonly addRoomWorker: (input: {
    readonly roomId: PavraFamilyRoomId;
    readonly workerId: string;
    readonly allowMemberMentions?: boolean | undefined;
  }) => Promise<PavraFamilyChatAddRoomWorkerResult>;
  readonly removeRoomWorker: (
    roomId: PavraFamilyRoomId,
    workerId: string,
  ) => Promise<PavraFamilyChatRemoveRoomWorkerResult>;
  readonly setRoomWorkerPermissions: (
    roomId: PavraFamilyRoomId,
    workerId: string,
    allowMemberMentions: boolean,
  ) => Promise<PavraFamilyChatSetRoomWorkerPermissionsResult>;
  readonly sendMessage: (input: SendFamilyChatMessageInput) => FamilyChatOutboxEntry;
  readonly retryOutboxMessage: (clientMessageId: PavraFamilyClientMessageId) => boolean;
  readonly discardOutboxMessage: (clientMessageId: PavraFamilyClientMessageId) => boolean;
  readonly markRoomRead: (roomId: PavraFamilyRoomId, seq: number) => void;
  readonly flushReadReceipts: (roomId?: PavraFamilyRoomId) => Promise<void>;
  readonly downloadFile: (input: {
    readonly roomId: PavraFamilyRoomId;
    readonly fileId: PavraFamilySharedFileId;
    readonly expectedSha256?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }) => Promise<DownloadedFamilyFile>;
  readonly reset: (options?: {
    readonly nextConnectionState?: FamilyChatConnectionState | undefined;
  }) => void;
  readonly dispose: () => void;
}

function familyError(code: PavraFamilyErrorCode): PavraFamilyError {
  return new PavraFamilyError({ code });
}

function generateUuidV4(): string {
  const bytes = resolvePavraRandomBytes()(16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Hex.encode(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function currentIsoUtc(): string {
  return DateTime.formatIso(Effect.runSync(DateTime.now));
}

function cloneTarget(target: PavraFamilyMentionTarget): PavraFamilyMentionTarget {
  switch (target.kind) {
    case "human":
      return Object.freeze({ kind: "human", actorId: target.actorId });
    case "pavra":
      return Object.freeze({ kind: "pavra", targetId: target.targetId });
    case "worker":
      return Object.freeze({ kind: "worker", workerId: target.workerId });
    case "machine":
      return Object.freeze({ kind: "machine", machineId: target.machineId });
  }
}

function freezeMentionInputs(
  mentions: ReadonlyArray<PavraFamilyMentionInput> | undefined,
): readonly PavraFamilyMentionInput[] {
  if (mentions === undefined || mentions.length === 0) return Object.freeze([]);
  return Object.freeze(
    mentions.map((mention) =>
      Object.freeze({
        target: cloneTarget(mention.target),
        ...(mention.offset !== undefined && mention.length !== undefined
          ? { offset: mention.offset, length: mention.length }
          : {}),
      }),
    ),
  );
}

function extractSummaryFromDetail(detail: PavraFamilyRoomDetail): PavraFamilyRoomSummary {
  return {
    id: detail.id,
    kind: detail.kind,
    title: detail.title,
    participantIds: detail.participantIds,
    createdBy: detail.createdBy,
    createdAt: detail.createdAt,
    lastActivityAt: detail.lastActivityAt,
    lastSeq: detail.lastSeq,
    lastMessagePreview: detail.lastMessagePreview,
    assistantEnabled: detail.assistantEnabled,
    readOnly: detail.readOnly,
    originSummary: detail.originSummary,
    ...(detail.workers !== undefined && detail.workers.length > 0
      ? { workers: detail.workers }
      : {}),
  };
}

function derivePreview(text: string): string | null {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return null;
  return collapsed.slice(0, PAVRA_FAMILY_MESSAGE_PREVIEW_MAX_CHARS);
}

function syncRoomMentionCandidates(
  summary: PavraFamilyRoomSummary,
  existingCandidates: ReadonlyArray<PavraFamilyMentionCandidate>,
  directoryById: Readonly<Record<string, PavraFamilyDirectoryEntry>>,
  selfActorId: PavraFamilyHumanActorId | null,
): readonly PavraFamilyMentionCandidate[] {
  if (summary.readOnly) return [];

  const existingHumansById = new Map<string, PavraFamilyMentionCandidate>();
  let existingPavra: PavraFamilyMentionCandidate | undefined;
  for (const candidate of existingCandidates) {
    if (candidate.target.kind === "human") {
      existingHumansById.set(candidate.target.actorId, candidate);
    } else if (candidate.target.kind === "pavra") {
      existingPavra = candidate;
    }
  }
  const keepSelf = selfActorId !== null && existingHumansById.has(selfActorId);

  const next: Array<PavraFamilyMentionCandidate> = [];
  for (const actorId of summary.participantIds) {
    if (selfActorId !== null && actorId === selfActorId && !keepSelf) continue;
    const entry = directoryById[actorId];
    if (entry !== undefined) {
      next.push({
        target: { kind: "human", actorId },
        label: entry.name,
        avatar: entry.avatar,
        invocable: false,
      });
      continue;
    }
    const fallback = existingHumansById.get(actorId);
    if (fallback !== undefined) {
      next.push(fallback);
    }
  }

  const allowPavra =
    summary.kind === "direct-pavra" ||
    ((summary.kind === "group" || summary.kind === "topic") && summary.assistantEnabled);
  if (allowPavra) {
    next.push(
      existingPavra ?? {
        target: { kind: "pavra", targetId: "pavra" },
        label: PAVRA.name,
        avatar: null,
        invocable: true,
      },
    );
  }

  if ((summary.kind === "group" || summary.kind === "topic") && summary.workers) {
    const isOwnerViewer = selfActorId === "owner";
    for (const worker of summary.workers) {
      if (!isOwnerViewer && !worker.allowMemberMentions) continue;
      next.push({
        target: { kind: "worker", workerId: worker.workerId },
        label: worker.workerName,
        avatar: null,
        invocable: true,
        ...(isOwnerViewer && worker.machineName !== undefined
          ? { machineName: worker.machineName }
          : {}),
      });
    }
  }

  return next;
}

function mergeMessages(
  existing: ReadonlyArray<PavraFamilyMessage> | undefined,
  incoming: ReadonlyArray<PavraFamilyMessage>,
): readonly PavraFamilyMessage[] {
  if (incoming.length === 0) return existing ?? [];
  const byId = new Map<string, PavraFamilyMessage>();
  if (existing !== undefined) {
    for (const message of existing) {
      byId.set(message.id, message);
    }
  }
  for (const message of incoming) {
    byId.set(message.id, message);
  }
  return Array.from(byId.values()).sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));
}

function mergeReadCursors(
  existing: ReadonlyArray<PavraFamilyReadCursor>,
  incoming: ReadonlyArray<PavraFamilyReadCursor>,
): readonly PavraFamilyReadCursor[] {
  const byActor = new Map<string, PavraFamilyReadCursor>();
  for (const cursor of existing) {
    byActor.set(cursor.actorId, cursor);
  }
  for (const cursor of incoming) {
    const prev = byActor.get(cursor.actorId);
    if (prev === undefined || cursor.lastReadSeq > prev.lastReadSeq) {
      byActor.set(cursor.actorId, cursor);
    }
  }
  return [...byActor.values()];
}

function isTerminalInvocationStatus(status: PavraFamilyInvocation["status"]): boolean {
  return status === "completed" || status === "failed";
}

function shouldReplaceInvocation(
  previous: PavraFamilyInvocation | undefined,
  next: PavraFamilyInvocation,
): boolean {
  if (previous === undefined) return true;
  if (isTerminalInvocationStatus(previous.status) && !isTerminalInvocationStatus(next.status)) {
    return false;
  }
  if (!isTerminalInvocationStatus(previous.status) && isTerminalInvocationStatus(next.status)) {
    return true;
  }
  return next.updatedAt >= previous.updatedAt;
}

function compareRooms(a: PavraFamilyRoomSummary, b: PavraFamilyRoomSummary): number {
  const aPinned = a.kind === "direct-pavra" ? 0 : 1;
  const bPinned = b.kind === "direct-pavra" ? 0 : 1;
  if (aPinned !== bPinned) return aPinned - bPinned;
  if (a.lastActivityAt !== b.lastActivityAt) {
    return a.lastActivityAt > b.lastActivityAt ? -1 : 1;
  }
  return a.id.localeCompare(b.id);
}

function isTransientOutboxError(code: PavraFamilyErrorCode): boolean {
  return code === "unavailable";
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createFamilyChatController(
  options: FamilyChatControllerOptions,
): FamilyChatController {
  const transport = options.transport as FamilyChatTransport<PavraFamilyChatOwnerCommand>;
  const autoSyncOnConnect = options.autoSyncOnConnect ?? true;
  const readDebounceMs =
    options.readDebounceMs !== undefined &&
    Number.isFinite(options.readDebounceMs) &&
    options.readDebounceMs >= 0
      ? options.readDebounceMs
      : DEFAULT_READ_DEBOUNCE_MS;
  const maxTransientRetries =
    options.maxTransientRetries !== undefined &&
    Number.isInteger(options.maxTransientRetries) &&
    options.maxTransientRetries >= 0
      ? options.maxTransientRetries
      : DEFAULT_MAX_TRANSIENT_RETRIES;
  const outboxRetryBaseDelayMs =
    options.outboxRetryBaseDelayMs !== undefined &&
    Number.isFinite(options.outboxRetryBaseDelayMs) &&
    options.outboxRetryBaseDelayMs >= 0
      ? options.outboxRetryBaseDelayMs
      : DEFAULT_OUTBOX_RETRY_BASE_DELAY_MS;
  const createClientMessageId = options.createClientMessageId ?? generateUuidV4;

  const listeners = new Set<() => void>();
  const activeAbortControllers = new Set<AbortController>();
  const outboxRetryAbortControllers = new Map<PavraFamilyClientMessageId, AbortController>();
  const readDebounceTimers = new Map<PavraFamilyRoomId, ReturnType<typeof setTimeout>>();
  const sentReadSeqByRoomId = new Map<PavraFamilyRoomId, number>();
  const pendingReadSeqByRoomId = new Map<PavraFamilyRoomId, number>();
  const flushingRooms = new Set<PavraFamilyRoomId>();

  let epoch = 0;
  let revokedNotified = false;
  let disposed = false;

  let connectionState: FamilyChatConnectionState = transport.getState();
  let chatSupported = transport.isChatSupported();
  let workersSupported = transport.isWorkersSupported?.() ?? false;
  let synced = false;
  let syncing = false;
  let syncErrorCode: PavraFamilyErrorCode | null = null;
  let selfActorId: PavraFamilyHumanActorId | null = null;
  let directory: readonly PavraFamilyDirectoryEntry[] = [];
  let directoryById: Record<string, PavraFamilyDirectoryEntry> = {};
  const rawRoomsById = new Map<PavraFamilyRoomId, PavraFamilyRoomSummary>();
  const roomDetailsById = new Map<PavraFamilyRoomId, PavraFamilyRoomDetail>();
  const messagesByRoomId = new Map<PavraFamilyRoomId, readonly PavraFamilyMessage[]>();
  const paginationByRoomId = new Map<PavraFamilyRoomId, FamilyChatRoomPaginationState>();
  const invocationsById = new Map<string, PavraFamilyInvocation>();
  const selfReadSeqByRoomId = new Map<PavraFamilyRoomId, number>();
  const outboxOrder: Array<PavraFamilyClientMessageId> = [];
  const outboxById = new Map<PavraFamilyClientMessageId, FamilyChatOutboxEntry>();

  let snapshot: FamilyChatSnapshot = buildSnapshot();

  function buildSnapshot(): FamilyChatSnapshot {
    const sortedSummaries = Array.from(rawRoomsById.values()).sort(compareRooms);
    const roomsRecord: Record<string, FamilyChatResolvedRoom> = {};
    const roomIds: Array<PavraFamilyRoomId> = [];
    const selfReadRecord: Record<string, number> = {};
    const unreadRecord: Record<string, number> = {};
    let totalUnreadCount = 0;

    for (const summary of sortedSummaries) {
      roomIds.push(summary.id);
      const participants: Array<PavraFamilyDirectoryEntry> = [];
      for (const participantId of summary.participantIds) {
        const entry = directoryById[participantId];
        if (entry !== undefined) participants.push(entry);
      }
      const selfLastReadSeq = selfReadSeqByRoomId.get(summary.id) ?? 0;
      const unreadCount = Math.max(0, summary.lastSeq - selfLastReadSeq);
      selfReadRecord[summary.id] = selfLastReadSeq;
      unreadRecord[summary.id] = unreadCount;
      totalUnreadCount += unreadCount;
      roomsRecord[summary.id] = {
        ...summary,
        participants,
        unreadCount,
        selfLastReadSeq,
      };
    }

    const detailsRecord: Record<string, PavraFamilyRoomDetail> = {};
    for (const [id, detail] of roomDetailsById) {
      detailsRecord[id] = detail;
    }

    const messagesRecord: Record<string, readonly PavraFamilyMessage[]> = {};
    for (const [id, messages] of messagesByRoomId) {
      messagesRecord[id] = messages;
    }

    const paginationRecord: Record<string, FamilyChatRoomPaginationState> = {};
    for (const [id, page] of paginationByRoomId) {
      paginationRecord[id] = page;
    }

    const invocationsRecord: Record<string, PavraFamilyInvocation> = {};
    for (const [id, invocation] of invocationsById) {
      invocationsRecord[id] = invocation;
    }

    const outboxByClientMessageId: Record<string, FamilyChatOutboxEntry> = {};
    const outboxGroups = new Map<PavraFamilyRoomId, Array<FamilyChatOutboxEntry>>();
    for (const id of outboxOrder) {
      const entry = outboxById.get(id);
      if (entry === undefined) continue;
      outboxByClientMessageId[id] = entry;
      let group = outboxGroups.get(entry.roomId);
      if (group === undefined) {
        group = [];
        outboxGroups.set(entry.roomId, group);
      }
      group.push(entry);
    }
    const outboxByRoomId: Record<string, readonly FamilyChatOutboxEntry[]> = {};
    for (const [roomId, entries] of outboxGroups) {
      outboxByRoomId[roomId] = entries;
    }

    return {
      role: transport.role,
      connectionState,
      chatSupported,
      workersSupported,
      synced,
      syncing,
      syncErrorCode,
      selfActorId,
      directoryById,
      directory,
      roomsById: roomsRecord,
      roomIds,
      roomDetailsById: detailsRecord,
      messagesByRoomId: messagesRecord,
      paginationByRoomId: paginationRecord,
      invocationsById: invocationsRecord,
      selfReadSeqByRoomId: selfReadRecord,
      unreadCountByRoomId: unreadRecord,
      totalUnreadCount,
      outboxByClientMessageId,
      outboxByRoomId,
    };
  }

  function emit(): void {
    snapshot = buildSnapshot();
    for (const listener of Array.from(listeners)) {
      listener();
    }
  }

  function clearAllReadTimers(): void {
    for (const timer of readDebounceTimers.values()) {
      clearTimeout(timer);
    }
    readDebounceTimers.clear();
  }

  function abortOutboxRetryWaits(): void {
    for (const controller of Array.from(outboxRetryAbortControllers.values())) {
      controller.abort();
    }
    outboxRetryAbortControllers.clear();
  }

  function abortAllInFlight(): void {
    abortOutboxRetryWaits();
    for (const controller of Array.from(activeAbortControllers)) {
      controller.abort();
    }
    activeAbortControllers.clear();
  }

  function trackAbortController(externalSignal?: AbortSignal): {
    readonly controller: AbortController;
    readonly release: () => void;
  } {
    const controller = new AbortController();
    activeAbortControllers.add(controller);
    const onExternalAbort = () => controller.abort();
    if (externalSignal !== undefined) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    return {
      controller,
      release: () => {
        activeAbortControllers.delete(controller);
        externalSignal?.removeEventListener("abort", onExternalAbort);
      },
    };
  }

  function wipeState(nextState: FamilyChatConnectionState): void {
    epoch += 1;
    clearAllReadTimers();
    abortAllInFlight();
    flushingRooms.clear();

    connectionState = nextState;
    chatSupported = nextState === "unsupported" ? false : transport.isChatSupported();
    workersSupported =
      nextState === "unsupported" ? false : (transport.isWorkersSupported?.() ?? false);
    synced = false;
    syncing = false;
    syncErrorCode = null;
    selfActorId = null;
    directory = [];
    directoryById = {};
    rawRoomsById.clear();
    roomDetailsById.clear();
    messagesByRoomId.clear();
    paginationByRoomId.clear();
    invocationsById.clear();
    selfReadSeqByRoomId.clear();
    sentReadSeqByRoomId.clear();
    pendingReadSeqByRoomId.clear();
    outboxOrder.length = 0;
    outboxById.clear();
  }

  function handleRevoked(): void {
    transport.stop();
    wipeState("revoked");
    emit();
    if (!revokedNotified) {
      revokedNotified = true;
      options.onRevoked?.();
    }
  }

  function setDirectory(entries: readonly PavraFamilyDirectoryEntry[]): void {
    directory = entries;
    const nextMap: Record<string, PavraFamilyDirectoryEntry> = {};
    for (const entry of entries) {
      nextMap[entry.id] = entry;
    }
    directoryById = nextMap;
    for (const [roomId, detail] of Array.from(roomDetailsById.entries())) {
      const summary = rawRoomsById.get(roomId) ?? extractSummaryFromDetail(detail);
      roomDetailsById.set(roomId, {
        ...detail,
        mentionCandidates: syncRoomMentionCandidates(
          summary,
          detail.mentionCandidates,
          directoryById,
          selfActorId,
        ),
      });
    }
  }

  function advanceSelfReadSeq(roomId: PavraFamilyRoomId, seq: number, confirmed: boolean): void {
    const prevSelf = selfReadSeqByRoomId.get(roomId) ?? 0;
    if (seq > prevSelf) {
      selfReadSeqByRoomId.set(roomId, seq);
    }
    if (confirmed) {
      const prevSent = sentReadSeqByRoomId.get(roomId) ?? 0;
      if (seq > prevSent) {
        sentReadSeqByRoomId.set(roomId, seq);
      }
      const pending = pendingReadSeqByRoomId.get(roomId);
      if (pending !== undefined && pending <= (sentReadSeqByRoomId.get(roomId) ?? 0)) {
        pendingReadSeqByRoomId.delete(roomId);
      }
    }
  }

  function upsertRoomSummary(summary: PavraFamilyRoomSummary): void {
    rawRoomsById.set(summary.id, summary);
    const existingDetail = roomDetailsById.get(summary.id);
    if (existingDetail !== undefined) {
      // Explicitly drop prior `workers` before merging `summary` so removing the last worker clears it.
      const { workers: _prevWorkers, ...restDetail } = existingDetail;
      roomDetailsById.set(summary.id, {
        ...restDetail,
        ...summary,
        mentionCandidates: syncRoomMentionCandidates(
          summary,
          existingDetail.mentionCandidates,
          directoryById,
          selfActorId,
        ),
      });
    }
  }

  function upsertRoomDetail(detail: PavraFamilyRoomDetail): void {
    const existingDetail = roomDetailsById.get(detail.id);
    const mergedDetail: PavraFamilyRoomDetail =
      existingDetail === undefined
        ? detail
        : {
            ...detail,
            readCursors: mergeReadCursors(existingDetail.readCursors, detail.readCursors),
          };
    roomDetailsById.set(detail.id, mergedDetail);
    rawRoomsById.set(detail.id, extractSummaryFromDetail(mergedDetail));
    if (selfActorId !== null) {
      const selfCursor = mergedDetail.readCursors.find((cursor) => cursor.actorId === selfActorId);
      if (selfCursor !== undefined) {
        advanceSelfReadSeq(detail.id, selfCursor.lastReadSeq, true);
      }
    }
  }

  function removeRoomLocally(roomId: PavraFamilyRoomId): void {
    const timer = readDebounceTimers.get(roomId);
    if (timer !== undefined) {
      clearTimeout(timer);
      readDebounceTimers.delete(roomId);
    }
    rawRoomsById.delete(roomId);
    roomDetailsById.delete(roomId);
    messagesByRoomId.delete(roomId);
    paginationByRoomId.delete(roomId);
    selfReadSeqByRoomId.delete(roomId);
    sentReadSeqByRoomId.delete(roomId);
    pendingReadSeqByRoomId.delete(roomId);
    for (const [id, inv] of Array.from(invocationsById.entries())) {
      if (inv.roomId === roomId) {
        invocationsById.delete(id);
      }
    }
    for (let i = outboxOrder.length - 1; i >= 0; i -= 1) {
      const id = outboxOrder[i]!;
      if (outboxById.get(id)?.roomId === roomId) {
        outboxById.delete(id);
        outboxOrder.splice(i, 1);
      }
    }
  }

  function removeOutboxEntry(clientMessageId: PavraFamilyClientMessageId): boolean {
    const retryAbort = outboxRetryAbortControllers.get(clientMessageId);
    if (retryAbort !== undefined) {
      outboxRetryAbortControllers.delete(clientMessageId);
      retryAbort.abort();
    }
    if (!outboxById.has(clientMessageId)) return false;
    outboxById.delete(clientMessageId);
    const index = outboxOrder.indexOf(clientMessageId);
    if (index !== -1) outboxOrder.splice(index, 1);
    return true;
  }

  function upsertInvocation(invocation: PavraFamilyInvocation | null): void {
    if (invocation === null) return;
    const prev = invocationsById.get(invocation.id);
    if (shouldReplaceInvocation(prev, invocation)) {
      invocationsById.set(invocation.id, invocation);
    }
  }

  function applyIncomingMessage(
    message: PavraFamilyMessage,
    invocation: PavraFamilyInvocation | null,
  ): void {
    if (message.clientMessageId !== null) {
      const existingOutbox = outboxById.get(message.clientMessageId);
      if (existingOutbox !== undefined && existingOutbox.roomId === message.roomId) {
        removeOutboxEntry(message.clientMessageId);
      }
    }

    const nextMessages = mergeMessages(messagesByRoomId.get(message.roomId), [message]);
    messagesByRoomId.set(message.roomId, nextMessages);
    upsertInvocation(invocation);

    const existingSummary = rawRoomsById.get(message.roomId);
    if (existingSummary !== undefined && message.seq >= existingSummary.lastSeq) {
      upsertRoomSummary({
        ...existingSummary,
        lastSeq: message.seq,
        lastActivityAt: message.createdAt,
        lastMessagePreview: derivePreview(message.text),
      });
    }

    if (selfActorId !== null && message.author.id === selfActorId) {
      advanceSelfReadSeq(message.roomId, message.seq, false);
    }
  }

  function applyEvent(event: PavraFamilyChatEvent): void {
    if (disposed) return;
    switch (event.type) {
      case "revoked":
        handleRevoked();
        return;
      case "directory.updated":
        setDirectory(event.directory);
        emit();
        return;
      case "room.upsert":
        upsertRoomSummary(event.room);
        emit();
        return;
      case "room.removed":
        removeRoomLocally(event.roomId);
        emit();
        return;
      case "message.created":
        applyIncomingMessage(event.message, event.invocation);
        emit();
        return;
      case "invocation.updated":
        upsertInvocation(event.invocation);
        emit();
        return;
      case "read.updated": {
        const detail = roomDetailsById.get(event.roomId);
        if (detail !== undefined) {
          roomDetailsById.set(event.roomId, {
            ...detail,
            readCursors: mergeReadCursors(detail.readCursors, [
              {
                actorId: event.actorId,
                lastReadSeq: event.lastReadSeq,
                readAt: event.readAt,
              },
            ]),
          });
        }
        if (selfActorId !== null && event.actorId === selfActorId) {
          advanceSelfReadSeq(event.roomId, event.lastReadSeq, true);
        }
        emit();
        return;
      }
    }
  }

  async function flushRoomOutbox(roomId: PavraFamilyRoomId): Promise<void> {
    if (flushingRooms.has(roomId) || disposed || connectionState !== "connected") return;
    const startEpoch = epoch;
    flushingRooms.add(roomId);
    try {
      while (!disposed && startEpoch === epoch && connectionState === "connected") {
        const nextEntryId = outboxOrder.find((id) => {
          const item = outboxById.get(id);
          return (
            item !== undefined &&
            item.roomId === roomId &&
            (item.status === "queued" || item.status === "retrying")
          );
        });
        if (nextEntryId === undefined) return;

        let entry = outboxById.get(nextEntryId);
        if (entry === undefined) continue;

        let retriesUsed = 0;
        while (!disposed && startEpoch === epoch && connectionState === "connected") {
          const current = outboxById.get(nextEntryId);
          if (current === undefined) break;
          entry = Object.freeze({
            ...current,
            status: retriesUsed === 0 ? "sending" : "retrying",
            attempts: current.attempts + 1,
            errorCode: null,
          });
          outboxById.set(nextEntryId, entry);
          emit();

          const tracked = trackAbortController();
          let result: Awaited<ReturnType<typeof transport.send>> | null = null;
          let caughtError: unknown = null;
          try {
            result = await transport.send(
              {
                command: "sendMessage",
                roomId: entry.roomId,
                clientMessageId: entry.clientMessageId,
                text: entry.text,
                mentions: entry.mentions,
                ...(entry.replyToMessageId !== undefined
                  ? { replyToMessageId: entry.replyToMessageId }
                  : {}),
              },
              { signal: tracked.controller.signal },
            );
          } catch (error) {
            caughtError = error;
          } finally {
            tracked.release();
          }

          if (disposed || startEpoch !== epoch) return;

          if (result !== null && result.command === "sendMessage") {
            removeOutboxEntry(entry.clientMessageId);
            applyIncomingMessage(result.message, result.invocation);
            emit();
            break;
          }

          const code = familyErrorCode(caughtError);
          if (code === "revoked") {
            handleRevoked();
            return;
          }

          // A matching message.created event may have already reconciled this outbox entry.
          const stillPresent = outboxById.get(nextEntryId);
          if (stillPresent === undefined) break;

          if (!isTransientOutboxError(code)) {
            outboxById.set(
              nextEntryId,
              Object.freeze({
                ...stillPresent,
                status: "failed",
                errorCode: code,
              }),
            );
            emit();
            break;
          }

          // If transport disconnected mid-flight, re-queue rather than burning retries offline.
          if (connectionState !== "connected") {
            outboxById.set(
              nextEntryId,
              Object.freeze({
                ...stillPresent,
                status: "queued",
                errorCode: null,
              }),
            );
            emit();
            return;
          }

          if (retriesUsed >= maxTransientRetries) {
            outboxById.set(
              nextEntryId,
              Object.freeze({
                ...stillPresent,
                status: "failed",
                errorCode: code,
              }),
            );
            emit();
            break;
          }

          const delayMs = outboxRetryBaseDelayMs * 2 ** retriesUsed;
          retriesUsed += 1;
          outboxById.set(
            nextEntryId,
            Object.freeze({
              ...stillPresent,
              status: "retrying",
              errorCode: code,
            }),
          );
          emit();

          const retryWait = trackAbortController();
          outboxRetryAbortControllers.set(nextEntryId, retryWait.controller);
          const waited = await sleepAbortable(delayMs, retryWait.controller.signal);
          if (outboxRetryAbortControllers.get(nextEntryId) === retryWait.controller) {
            outboxRetryAbortControllers.delete(nextEntryId);
          }
          retryWait.release();
          if (disposed || startEpoch !== epoch) return;
          if (!waited) {
            if (connectionState !== "connected") {
              const latest = outboxById.get(nextEntryId);
              if (latest !== undefined && latest.status === "retrying") {
                outboxById.set(
                  nextEntryId,
                  Object.freeze({
                    ...latest,
                    status: "queued",
                    errorCode: null,
                  }),
                );
                emit();
              }
            }
            return;
          }

          if (connectionState !== "connected") {
            const latest = outboxById.get(nextEntryId);
            if (latest !== undefined) {
              outboxById.set(
                nextEntryId,
                Object.freeze({
                  ...latest,
                  status: "queued",
                  errorCode: null,
                }),
              );
              emit();
            }
            return;
          }
        }
      }
    } finally {
      flushingRooms.delete(roomId);
    }
  }

  function flushAllPendingOutboxes(): void {
    if (disposed || connectionState !== "connected") return;
    const roomsToFlush = new Set<PavraFamilyRoomId>();
    for (const id of outboxOrder) {
      const entry = outboxById.get(id);
      if (entry !== undefined && (entry.status === "queued" || entry.status === "retrying")) {
        roomsToFlush.add(entry.roomId);
      }
    }
    for (const roomId of roomsToFlush) {
      void flushRoomOutbox(roomId);
    }
  }

  async function flushSingleRoomReadReceipt(roomId: PavraFamilyRoomId): Promise<void> {
    const timer = readDebounceTimers.get(roomId);
    if (timer !== undefined) {
      clearTimeout(timer);
      readDebounceTimers.delete(roomId);
    }
    if (disposed || connectionState !== "connected") return;

    const pending = pendingReadSeqByRoomId.get(roomId);
    const prevSent = sentReadSeqByRoomId.get(roomId) ?? 0;
    if (pending === undefined || pending <= prevSent) {
      pendingReadSeqByRoomId.delete(roomId);
      return;
    }

    const startEpoch = epoch;
    sentReadSeqByRoomId.set(roomId, pending);
    pendingReadSeqByRoomId.delete(roomId);

    const tracked = trackAbortController();
    try {
      const result = await transport.send(
        { command: "markRead", roomId, lastReadSeq: pending },
        { signal: tracked.controller.signal },
      );
      if (disposed || startEpoch !== epoch) return;
      advanceSelfReadSeq(roomId, result.lastReadSeq, true);
      const detail = roomDetailsById.get(roomId);
      if (detail !== undefined && selfActorId !== null) {
        roomDetailsById.set(roomId, {
          ...detail,
          readCursors: mergeReadCursors(detail.readCursors, [
            {
              actorId: selfActorId,
              lastReadSeq: result.lastReadSeq,
              readAt: result.readAt,
            },
          ]),
        });
      }
      emit();
    } catch (error) {
      if (disposed || startEpoch !== epoch) return;
      const code = familyErrorCode(error);
      if (code === "revoked") {
        handleRevoked();
        return;
      }
      if (code === "unavailable") {
        if (sentReadSeqByRoomId.get(roomId) === pending) {
          sentReadSeqByRoomId.set(roomId, prevSent);
        }
        const currentPending = pendingReadSeqByRoomId.get(roomId) ?? 0;
        if (pending > currentPending) {
          pendingReadSeqByRoomId.set(roomId, pending);
        }
      }
    } finally {
      tracked.release();
    }
  }

  async function flushReadReceipts(roomId?: PavraFamilyRoomId): Promise<void> {
    if (roomId !== undefined) {
      await flushSingleRoomReadReceipt(roomId);
      return;
    }
    const targetRooms = new Set<PavraFamilyRoomId>([
      ...readDebounceTimers.keys(),
      ...pendingReadSeqByRoomId.keys(),
    ]);
    await Promise.all([...targetRooms].map((id) => flushSingleRoomReadReceipt(id)));
  }

  async function sync(): Promise<PavraFamilyChatSyncResult | null> {
    if (disposed || connectionState === "revoked" || !chatSupported) return null;
    const startEpoch = epoch;
    syncing = true;
    syncErrorCode = null;
    emit();

    const tracked = trackAbortController();
    try {
      const result = await transport.send(
        { command: "sync" },
        { signal: tracked.controller.signal },
      );
      if (disposed || startEpoch !== epoch) return null;

      selfActorId = result.selfActorId;
      setDirectory(result.directory);

      const nextRoomIds = new Set<PavraFamilyRoomId>();
      for (const room of result.rooms) {
        nextRoomIds.add(room.id);
        upsertRoomSummary(room);
      }
      for (const existingRoomId of Array.from(rawRoomsById.keys())) {
        if (!nextRoomIds.has(existingRoomId)) {
          removeRoomLocally(existingRoomId);
        }
      }

      for (const cursor of result.readCursors) {
        advanceSelfReadSeq(cursor.roomId, cursor.lastReadSeq, true);
      }
      for (const invocation of result.activeInvocations) {
        upsertInvocation(invocation);
      }

      synced = true;
      syncing = false;
      syncErrorCode = null;
      emit();

      flushAllPendingOutboxes();
      void flushReadReceipts();
      return result;
    } catch (error) {
      if (disposed || startEpoch !== epoch) return null;
      const code = familyErrorCode(error);
      if (code === "revoked") {
        handleRevoked();
        return null;
      }
      syncing = false;
      syncErrorCode = code;
      emit();
      return null;
    } finally {
      tracked.release();
    }
  }

  async function runTrackedCommand<C extends PavraFamilyChatOwnerCommand>(
    command: C,
  ): Promise<
    Extract<Awaited<ReturnType<typeof transport.send>>, { readonly command: C["command"] }>
  > {
    if (disposed || connectionState === "revoked") {
      throw familyError(connectionState === "revoked" ? "revoked" : "unavailable");
    }
    const startEpoch = epoch;
    const tracked = trackAbortController();
    try {
      const result = await transport.send(command, { signal: tracked.controller.signal });
      if (disposed || startEpoch !== epoch) {
        throw familyError("conflict");
      }
      return result as Extract<
        Awaited<ReturnType<typeof transport.send>>,
        { readonly command: C["command"] }
      >;
    } catch (error) {
      if (startEpoch === epoch && familyErrorCode(error) === "revoked") {
        handleRevoked();
      }
      throw error;
    } finally {
      tracked.release();
    }
  }

  const unsubscribeTransport = transport.subscribe({
    onStateChange: (nextState) => {
      if (disposed) return;
      if (nextState === "revoked") {
        handleRevoked();
        return;
      }
      connectionState = nextState;
      chatSupported = nextState === "unsupported" ? false : transport.isChatSupported();
      workersSupported =
        nextState === "unsupported" ? false : (transport.isWorkersSupported?.() ?? false);
      if (nextState !== "connected") {
        abortOutboxRetryWaits();
        for (const id of outboxOrder) {
          const entry = outboxById.get(id);
          if (entry !== undefined && entry.status === "retrying") {
            outboxById.set(
              id,
              Object.freeze({
                ...entry,
                status: "queued",
                errorCode: null,
              }),
            );
          }
        }
      }
      emit();
      if (nextState === "connected") {
        if (autoSyncOnConnect) {
          void sync();
        } else {
          flushAllPendingOutboxes();
          void flushReadReceipts();
        }
      }
    },
    onCapabilitiesChange: () => {
      if (disposed) return;
      const nextWorkersSupported = transport.isWorkersSupported?.() ?? false;
      if (workersSupported !== nextWorkersSupported) {
        workersSupported = nextWorkersSupported;
        emit();
      }
    },
    onEvent: (event) => {
      applyEvent(event);
    },
  });

  return {
    role: transport.role,
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start: () => {
      if (disposed) return;
      transport.start();
      connectionState = transport.getState();
      chatSupported = transport.isChatSupported();
      workersSupported = transport.isWorkersSupported?.() ?? false;
      emit();
      if (connectionState === "connected") {
        if (autoSyncOnConnect) {
          void sync();
        } else {
          flushAllPendingOutboxes();
          void flushReadReceipts();
        }
      }
    },
    stop: () => {
      transport.stop();
      clearAllReadTimers();
      abortAllInFlight();
      connectionState = transport.getState();
      chatSupported = transport.isChatSupported();
      workersSupported = transport.isWorkersSupported?.() ?? false;
      emit();
    },
    reconnect: () => {
      if (disposed) return;
      transport.reconnect();
      connectionState = transport.getState();
      chatSupported = transport.isChatSupported();
      workersSupported = transport.isWorkersSupported?.() ?? false;
      emit();
    },
    setNetworkOnline: (online: boolean) => {
      transport.setNetworkOnline?.(online);
    },
    setAppActive: (active: boolean) => {
      if (!active) {
        void flushReadReceipts();
      }
      transport.setAppActive?.(active);
    },
    sync,
    openRoom: async (roomId, openOptions) => {
      if (disposed || connectionState === "revoked") return null;
      const startEpoch = epoch;
      const prevPage = paginationByRoomId.get(roomId);
      paginationByRoomId.set(roomId, {
        loaded: prevPage?.loaded ?? false,
        loading: true,
        loadingMore: false,
        hasMore: prevPage?.hasMore ?? false,
        nextBeforeSeq: prevPage?.nextBeforeSeq ?? null,
      });
      emit();

      const tracked = trackAbortController();
      try {
        const result = await transport.send(
          {
            command: "getMessages",
            roomId,
            ...(openOptions?.limit !== undefined ? { limit: openOptions.limit } : {}),
          },
          { signal: tracked.controller.signal },
        );
        if (disposed || startEpoch !== epoch) return null;

        upsertRoomDetail(result.room);
        const mergedMessages = mergeMessages(messagesByRoomId.get(roomId), result.messages);
        messagesByRoomId.set(roomId, mergedMessages);
        for (const msg of result.messages) {
          if (msg.clientMessageId !== null) {
            const existingOutbox = outboxById.get(msg.clientMessageId);
            if (existingOutbox !== undefined && existingOutbox.roomId === roomId) {
              removeOutboxEntry(msg.clientMessageId);
            }
          }
        }
        for (const invocation of result.invocations) {
          upsertInvocation(invocation);
        }
        paginationByRoomId.set(roomId, {
          loaded: true,
          loading: false,
          loadingMore: false,
          hasMore: result.hasMore,
          nextBeforeSeq: result.nextBeforeSeq,
        });
        emit();
        return result;
      } catch (error) {
        if (disposed || startEpoch !== epoch) return null;
        const code = familyErrorCode(error);
        if (code === "revoked") {
          handleRevoked();
          return null;
        }
        const currentPage = paginationByRoomId.get(roomId);
        if (currentPage !== undefined) {
          paginationByRoomId.set(roomId, { ...currentPage, loading: false });
          emit();
        }
        throw error;
      } finally {
        tracked.release();
      }
    },
    loadOlderMessages: async (roomId, loadOptions) => {
      if (disposed || connectionState === "revoked") return null;
      const currentPage = paginationByRoomId.get(roomId);
      if (
        currentPage === undefined ||
        !currentPage.hasMore ||
        currentPage.nextBeforeSeq === null ||
        currentPage.loading ||
        currentPage.loadingMore
      ) {
        return null;
      }
      const startEpoch = epoch;
      paginationByRoomId.set(roomId, { ...currentPage, loadingMore: true });
      emit();

      const tracked = trackAbortController();
      try {
        const result = await transport.send(
          {
            command: "getMessages",
            roomId,
            beforeSeq: currentPage.nextBeforeSeq,
            ...(loadOptions?.limit !== undefined ? { limit: loadOptions.limit } : {}),
          },
          { signal: tracked.controller.signal },
        );
        if (disposed || startEpoch !== epoch) return null;

        upsertRoomDetail(result.room);
        const mergedMessages = mergeMessages(messagesByRoomId.get(roomId), result.messages);
        messagesByRoomId.set(roomId, mergedMessages);
        for (const invocation of result.invocations) {
          upsertInvocation(invocation);
        }
        paginationByRoomId.set(roomId, {
          loaded: true,
          loading: false,
          loadingMore: false,
          hasMore: result.hasMore,
          nextBeforeSeq: result.nextBeforeSeq,
        });
        emit();
        return result;
      } catch (error) {
        if (disposed || startEpoch !== epoch) return null;
        const code = familyErrorCode(error);
        if (code === "revoked") {
          handleRevoked();
          return null;
        }
        const latestPage = paginationByRoomId.get(roomId);
        if (latestPage !== undefined) {
          paginationByRoomId.set(roomId, { ...latestPage, loadingMore: false });
          emit();
        }
        throw error;
      } finally {
        tracked.release();
      }
    },
    createDm: async (peerActorId) => {
      const result = await runTrackedCommand({ command: "createDm", peerActorId });
      upsertRoomDetail(result.room);
      emit();
      return result;
    },
    createGroup: async (input) => {
      const result = await runTrackedCommand({
        command: "createGroup",
        title: input.title,
        participantIds: [...input.participantIds],
      });
      upsertRoomDetail(result.room);
      emit();
      return result;
    },
    createTopic: async (input) => {
      const result = await runTrackedCommand({
        command: "createTopic",
        sourceRoomId: input.sourceRoomId,
        title: input.title,
        participantIds: [...input.participantIds],
        ...(input.seedMessageId !== undefined ? { seedMessageId: input.seedMessageId } : {}),
        ...(input.seedQuote !== undefined ? { seedQuote: input.seedQuote } : {}),
        ...(transport.role === "owner" && input.assistantEnabled !== undefined
          ? { assistantEnabled: input.assistantEnabled }
          : {}),
      });
      upsertRoomDetail(result.room);
      emit();
      return result;
    },
    leaveRoom: async (roomId) => {
      const result = await runTrackedCommand({ command: "leaveRoom", roomId });
      removeRoomLocally(roomId);
      emit();
      return result;
    },
    setAssistantEnabled: async (roomId, enabled) => {
      if (transport.role !== "owner") throw familyError("denied");
      const result = await runTrackedCommand({
        command: "setAssistantEnabled",
        roomId,
        enabled,
      });
      upsertRoomDetail(result.room);
      emit();
      return result;
    },
    updateGroupParticipants: async (roomId, participantIds) => {
      if (transport.role !== "owner") throw familyError("denied");
      const result = await runTrackedCommand({
        command: "updateGroupParticipants",
        roomId,
        participantIds: [...participantIds],
      });
      if (result.room === null) {
        removeRoomLocally(result.roomId);
      } else {
        upsertRoomDetail(result.room);
      }
      emit();
      return result;
    },
    shareSideChat: async (input) => {
      if (transport.role !== "owner") throw familyError("denied");
      const result = await runTrackedCommand({
        command: "shareSideChat",
        sourceThreadId: input.sourceThreadId,
        title: input.title,
        participantIds: [...input.participantIds],
        excerpts: [...input.excerpts],
        files: [...input.files],
        assistantEnabled: input.assistantEnabled,
        confirmed: input.confirmed,
      });
      upsertRoomDetail(result.room);
      emit();
      return result;
    },
    listAttachableWorkers: async () => {
      if (transport.role !== "owner") throw familyError("denied");
      return await runTrackedCommand({ command: "listAttachableWorkers" });
    },
    addRoomWorker: async (input) => {
      if (transport.role !== "owner") throw familyError("denied");
      const result = await runTrackedCommand({
        command: "addRoomWorker",
        roomId: input.roomId,
        workerId: input.workerId,
        ...(input.allowMemberMentions !== undefined
          ? { allowMemberMentions: input.allowMemberMentions }
          : {}),
      });
      upsertRoomDetail(result.room);
      emit();
      return result;
    },
    removeRoomWorker: async (roomId, workerId) => {
      if (transport.role !== "owner") throw familyError("denied");
      const result = await runTrackedCommand({
        command: "removeRoomWorker",
        roomId,
        workerId,
      });
      upsertRoomDetail(result.room);
      emit();
      return result;
    },
    setRoomWorkerPermissions: async (roomId, workerId, allowMemberMentions) => {
      if (transport.role !== "owner") throw familyError("denied");
      const result = await runTrackedCommand({
        command: "setRoomWorkerPermissions",
        roomId,
        workerId,
        allowMemberMentions,
      });
      upsertRoomDetail(result.room);
      emit();
      return result;
    },
    sendMessage: (input) => {
      if (disposed || connectionState === "revoked") {
        throw familyError(connectionState === "revoked" ? "revoked" : "unavailable");
      }
      const clientMessageId = input.clientMessageId ?? createClientMessageId();
      const existing = outboxById.get(clientMessageId);
      if (existing !== undefined) return existing;
      const entry: FamilyChatOutboxEntry = Object.freeze({
        clientMessageId,
        roomId: input.roomId,
        text: input.text,
        mentions: freezeMentionInputs(input.mentions),
        ...(input.replyToMessageId !== undefined
          ? { replyToMessageId: input.replyToMessageId }
          : {}),
        status: "queued",
        attempts: 0,
        errorCode: null,
        createdAt: currentIsoUtc(),
      });
      outboxById.set(clientMessageId, entry);
      outboxOrder.push(clientMessageId);
      emit();
      if (connectionState === "connected" && !syncing) {
        void flushRoomOutbox(input.roomId);
      }
      return entry;
    },
    retryOutboxMessage: (clientMessageId) => {
      if (disposed || connectionState === "revoked") return false;
      const existing = outboxById.get(clientMessageId);
      if (existing === undefined || existing.status !== "failed") return false;
      outboxById.set(
        clientMessageId,
        Object.freeze({
          ...existing,
          status: "queued",
          attempts: 0,
          errorCode: null,
        }),
      );
      emit();
      if (connectionState === "connected" && !syncing) {
        void flushRoomOutbox(existing.roomId);
      }
      return true;
    },
    discardOutboxMessage: (clientMessageId) => {
      if (!removeOutboxEntry(clientMessageId)) return false;
      emit();
      return true;
    },
    markRoomRead: (roomId, seq) => {
      if (disposed || connectionState === "revoked") return;
      if (!Number.isInteger(seq) || seq <= 0) return;
      if (!rawRoomsById.has(roomId)) return;
      const sent = sentReadSeqByRoomId.get(roomId) ?? 0;
      const pending = pendingReadSeqByRoomId.get(roomId) ?? 0;
      if (seq <= Math.max(sent, pending)) return;

      pendingReadSeqByRoomId.set(roomId, seq);
      advanceSelfReadSeq(roomId, seq, false);
      emit();

      const existingTimer = readDebounceTimers.get(roomId);
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer);
      }
      const startEpoch = epoch;
      const timer = setTimeout(() => {
        readDebounceTimers.delete(roomId);
        if (disposed || startEpoch !== epoch) return;
        void flushSingleRoomReadReceipt(roomId);
      }, readDebounceMs);
      readDebounceTimers.set(roomId, timer);
    },
    flushReadReceipts,
    downloadFile: async (input) => {
      if (disposed || connectionState === "revoked") {
        throw familyError(connectionState === "revoked" ? "revoked" : "unavailable");
      }
      const startEpoch = epoch;
      const tracked = trackAbortController(input.signal);
      try {
        return await transport.downloadFile({
          roomId: input.roomId,
          fileId: input.fileId,
          expectedSha256: input.expectedSha256,
          signal: tracked.controller.signal,
        });
      } catch (error) {
        if (startEpoch === epoch && familyErrorCode(error) === "revoked") {
          handleRevoked();
        }
        throw error;
      } finally {
        tracked.release();
      }
    },
    reset: (resetOptions) => {
      transport.stop();
      wipeState(resetOptions?.nextConnectionState ?? "offline");
      emit();
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unsubscribeTransport();
      transport.stop();
      wipeState("offline");
      listeners.clear();
    },
  };
}
