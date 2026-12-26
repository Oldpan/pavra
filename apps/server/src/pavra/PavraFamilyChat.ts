// oxlint-disable effecttsgo/node-builtin-import -- shareSideChat copies owner attachments with O_NOFOLLOW before writing room snapshots.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import { PavraTaskDeliveryName, isPavraTaskSettled } from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_FAMILY_NAME_MAX,
  type PavraFamilyErrorCode,
  PavraFamilyFailure,
  type PavraFamilyMember,
} from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_PAGE_MAX,
  PAVRA_FAMILY_PAGE_MAX_BYTES,
  PAVRA_FAMILY_ROOM_TITLE_MAX,
  PAVRA_FAMILY_ROOM_WORKERS_MAX,
  PAVRA_FAMILY_ROOMS_MAX,
  PAVRA_FAMILY_SAFE_SINGLE_LINE_PATTERN,
  PAVRA_FAMILY_SHARED_FILE_MAX_BYTES,
  PAVRA_FAMILY_WS_CLOSE_REPLACED,
  PavraFamilyChatMemberCommand,
  type PavraFamilyChatMemberResult,
  PavraFamilyChatOwnerCommand,
  type PavraFamilyChatOwnerEvent,
  type PavraFamilyChatOwnerResult,
  type PavraFamilyChatEvent,
  type PavraFamilyDirectoryEntry,
  type PavraFamilyHumanActorId,
  type PavraFamilyInvocation,
  type PavraFamilyMessage,
  type PavraFamilyRoomDetail,
  type PavraFamilyRoomId,
  type PavraFamilyRoomSummary,
  type PavraFamilyRoomWorker,
  type PavraFamilySharedExcerpt,
  type PavraFamilySharedFile,
  type PavraFamilySharedFileId,
} from "@t3tools/contracts/pavraFamilyChat";
import { isLocalWorkspaceMessage } from "@t3tools/shared/pavra/results";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraFamily from "./PavraFamily.ts";
import * as PavraFamilyResponder from "./PavraFamilyResponder.ts";
import {
  PAVRA_FAMILY_ASSISTANT_NAME,
  PAVRA_FAMILY_OWNER_NAME,
  buildMentionCandidates,
  canonicalDmPairKey,
  encodedUtf8Bytes,
  formatMessagePreview,
  hasRoomWorkerNameCollision,
  paginateRoomMessages,
  projectFamilyMessageForViewer,
  redactFamilyMessagePreview,
  redactHistoricalFamilyMessagePreview,
  sanitizeAndRedactFamilyWorkerReply,
  sanitizeAndRedactHistoricalFamilyAssistantReply,
  sanitizeFamilyMessageText,
  sniffAndVerifySharedFileMime,
  sortRoomSummaries,
  summarizeRoomOrigin,
  truncateCodeUnitsSafely,
  truncateMessageToFitBudget,
  validateAndStampMentions,
  validateCreateGroupParticipants,
  validateCreateTopicParticipants,
  validateShareSideChatParticipants,
} from "./familyChatLogic.ts";
import {
  PAVRA_FAMILY_PENDING_RECOVERY_BACKPRESSURE_LIMIT,
  appendPendingAckRoomDeliveries,
  appendPendingRoomCancellations,
  appendPendingSilentReturnCleanupKeys,
  buildRepairedRoomFromMessage,
  canonicalContentDigest,
  defaultStoredFamilyChatRoomData,
  familyChatStore,
  isCanonicalMemberSafeMessage,
  isFamilyChatStoreError,
  pendingRecoveryEntryKey,
  resolveWorkerInvocationTriggerAuthor,
  type FamilyFileSnapshotWriteInput,
  type StoredFamilyChatIndex,
  type StoredFamilyChatRoom,
  type StoredFamilyChatRoomData,
  type StoredPendingAckRoomDelivery,
  type StoredPendingRoomCancellation,
  type StoredPendingRoomCancellationReason,
  type StoredPendingSilentReturnCleanupKey,
} from "./familyChatStore.ts";
import { PavraFamilyWorkerBridge } from "./familyWorkerBridge.ts";
import { taskKey } from "./taskLedger.ts";

const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_SEND_PER_DEVICE = 30;
const RATE_LIMIT_CREATE_PER_DEVICE = 10;
const RATE_LIMIT_MARK_READ_PER_DEVICE = 60;
const RATE_LIMIT_AI_PER_ACTOR = 6;
const RATE_LIMIT_AI_GLOBAL = 15;
const MAX_ACTIVE_FAMILY_WS = 24;
const MAX_PENDING_AUTH_WS = 16;
const AI_CONCURRENCY_LIMIT = 2;
const WORKER_CONCURRENCY_LIMIT = 2;

const utf8Encoder = new TextEncoder();
const decodeMemberCommand = Schema.decodeUnknownOption(PavraFamilyChatMemberCommand, {
  errors: "first",
  onExcessProperty: "error",
});
const decodeOwnerCommand = Schema.decodeUnknownOption(PavraFamilyChatOwnerCommand, {
  errors: "first",
  onExcessProperty: "error",
});
const decodeDeliveryName = Schema.decodeUnknownOption(PavraTaskDeliveryName);
const isPavraFamilyFailure = Schema.is(PavraFamilyFailure);
const OWNER_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  "setAssistantEnabled",
  "updateGroupParticipants",
  "shareSideChat",
  "readFile",
  "listAttachableWorkers",
  "addRoomWorker",
  "removeRoomWorker",
  "setRoomWorkerPermissions",
]);

const fail = (code: PavraFamilyErrorCode) => Effect.fail(new PavraFamilyFailure({ code }));

export interface PendingWsReservation {
  readonly id: string;
  deviceId: string | undefined;
  memberId: string | undefined;
  revoked: boolean;
}

export interface ActiveWsSessionHandle {
  readonly deviceId: string;
  readonly memberId: string;
  readonly revocationVersion: number;
  readonly supportsWorkers?: boolean;
  readonly sendEvent: (event: PavraFamilyChatEvent) => void;
  readonly close: (code: number, reason: string) => void;
  readonly onRevoked: () => void;
}

export type PromoteWsResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "revoked" | "version_changed" | "limit" };

export interface PavraFamilyViewerCapabilities {
  readonly supportsWorkers?: boolean;
  readonly responseEnvelopeOverheadBytes?: number;
}

export class PavraFamilyChat extends Context.Service<
  PavraFamilyChat,
  {
    readonly ownerCommand: (
      input: PavraFamilyChatOwnerCommand,
    ) => Effect.Effect<PavraFamilyChatOwnerResult, PavraFamilyFailure>;
    readonly memberCommand: (
      memberId: string,
      deviceId: string,
      input: PavraFamilyChatMemberCommand,
      options?: PavraFamilyViewerCapabilities,
    ) => Effect.Effect<PavraFamilyChatMemberResult, PavraFamilyFailure>;
    readonly readRoomFile: (
      actorId: PavraFamilyHumanActorId,
      roomId: PavraFamilyRoomId,
      fileId: PavraFamilySharedFileId,
    ) => Effect.Effect<
      { readonly file: PavraFamilySharedFile; readonly bytes: Uint8Array },
      PavraFamilyFailure
    >;
    readonly subscribeOwnerEvents: (
      options?: PavraFamilyViewerCapabilities,
    ) => Stream.Stream<PavraFamilyChatOwnerEvent, PavraFamilyFailure>;
    readonly reconcileOrphans: Effect.Effect<number>;
    readonly tick: Effect.Effect<void>;
    readonly acquirePendingWs: () => PendingWsReservation | null;
    readonly registerPendingWsDevice: (reservation: PendingWsReservation, deviceId: string) => void;
    readonly promoteWsSession: (
      reservation: PendingWsReservation,
      session: ActiveWsSessionHandle,
    ) => PromoteWsResult;
    readonly releaseWsSession: (reservation: PendingWsReservation) => void;
  }
>()("t3/pavra/PavraFamilyChat") {}

class SlidingWindowLimiter {
  private readonly buckets = new Map<string, number[]>();

  consume(key: string, limit: number, nowMs: number): boolean {
    const cutoff = nowMs - RATE_WINDOW_MS;
    const existing = this.buckets.get(key);
    const active = existing ? existing.filter((ts) => ts > cutoff) : [];
    if (active.length >= limit) {
      this.buckets.set(key, active);
      return false;
    }
    active.push(nowMs);
    this.buckets.set(key, active);
    if (this.buckets.size > 512) {
      for (const [bucketKey, timestamps] of this.buckets) {
        if (timestamps.every((ts) => ts <= cutoff)) {
          this.buckets.delete(bucketKey);
        }
      }
    }
    return true;
  }

  canConsume(key: string, limit: number, nowMs: number): boolean {
    const cutoff = nowMs - RATE_WINDOW_MS;
    const existing = this.buckets.get(key);
    if (!existing) return true;
    const activeCount = existing.reduce((count, ts) => (ts > cutoff ? count + 1 : count), 0);
    return activeCount < limit;
  }
}

function projectDirectory(
  members: readonly PavraFamilyMember[],
): readonly PavraFamilyDirectoryEntry[] {
  return [
    { kind: "owner", id: "owner", name: PAVRA_FAMILY_OWNER_NAME, avatar: null },
    ...members.map((member) => ({
      kind: "member" as const,
      id: member.id,
      name: member.name,
      avatar: member.avatar,
    })),
  ];
}

function projectRoomWorkersForViewer(
  workers: readonly PavraFamilyRoomWorker[] | undefined,
  options: { readonly viewerKind: "owner" | "member"; readonly supportsWorkers: boolean },
): readonly PavraFamilyRoomWorker[] | undefined {
  if (!options.supportsWorkers || !workers || workers.length === 0) {
    return undefined;
  }
  if (options.viewerKind === "owner") {
    return workers;
  }
  return workers.map(
    ({ machineName: _hiddenMachineName, ...memberSafeWorker }) => memberSafeWorker,
  );
}

function projectRoomSummary(
  room: StoredFamilyChatRoom,
  options: { readonly viewerKind: "owner" | "member"; readonly supportsWorkers: boolean },
): PavraFamilyRoomSummary {
  const projectedWorkers = projectRoomWorkersForViewer(room.workers, options);
  const lastMessagePreview =
    options.viewerKind === "owner"
      ? room.ownerLastMessagePreview !== undefined
        ? room.ownerLastMessagePreview
        : room.lastMessagePreview
      : room.hasCanonicalPreview === true
        ? redactFamilyMessagePreview(room.lastMessagePreview)
        : redactHistoricalFamilyMessagePreview(room.lastMessagePreview);
  return {
    id: room.id,
    kind: room.kind,
    title: room.title,
    participantIds: room.participantIds,
    createdBy: room.createdBy,
    createdAt: room.createdAt,
    lastActivityAt: room.lastActivityAt,
    lastSeq: room.lastSeq,
    lastMessagePreview,
    assistantEnabled: room.assistantEnabled,
    readOnly: room.readOnly,
    originSummary: summarizeRoomOrigin(room.origin),
    ...(projectedWorkers !== undefined ? { workers: projectedWorkers } : {}),
  };
}

function projectRoomDetail(
  room: StoredFamilyChatRoom,
  index: StoredFamilyChatIndex,
  directory: readonly PavraFamilyDirectoryEntry[],
  viewerActorId: PavraFamilyHumanActorId,
  options: { readonly supportsWorkers: boolean; readonly pavraDisplayName: string },
): PavraFamilyRoomDetail {
  const viewerKind = viewerActorId === "owner" ? "owner" : "member";
  const participantSet = new Set<string>(room.participantIds);
  const readCursors = index.readCursors
    .filter((cursor) => cursor.roomId === room.id && participantSet.has(cursor.actorId))
    .map(({ actorId, lastReadSeq, readAt }) => ({ actorId, lastReadSeq, readAt }));
  return {
    ...projectRoomSummary(room, { viewerKind, supportsWorkers: options.supportsWorkers }),
    origin: room.origin,
    readCursors,
    mentionCandidates: room.readOnly
      ? []
      : buildMentionCandidates({
          roomKind: room.kind,
          assistantEnabled: room.assistantEnabled,
          participantIds: room.participantIds,
          directory,
          pavraDisplayName: options.pavraDisplayName,
          viewerActorId,
          workers: room.workers ?? [],
          supportsWorkers: options.supportsWorkers,
        }),
  };
}

function projectEventForAudience(
  event: PavraFamilyChatOwnerEvent,
  options: { readonly viewerKind: "owner" | "member"; readonly supportsWorkers: boolean },
): PavraFamilyChatOwnerEvent | null {
  switch (event.type) {
    case "room.upsert": {
      const { workers, ...restRoom } = event.room;
      const projectedWorkers = projectRoomWorkersForViewer(workers, options);
      const lastMessagePreview =
        options.viewerKind === "member"
          ? redactFamilyMessagePreview(restRoom.lastMessagePreview)
          : restRoom.lastMessagePreview;
      return {
        type: "room.upsert",
        room:
          projectedWorkers !== undefined
            ? { ...restRoom, lastMessagePreview, workers: projectedWorkers }
            : { ...restRoom, lastMessagePreview },
      };
    }
    case "invocation.updated": {
      if (!options.supportsWorkers && event.invocation.targetKind === "worker") {
        return null;
      }
      return event;
    }
    case "message.created": {
      const projectedMessage = projectFamilyMessageForViewer(event.message, options);
      const projectedInvocation =
        !options.supportsWorkers && event.invocation?.targetKind === "worker"
          ? null
          : event.invocation;
      return {
        type: "message.created",
        message: projectedMessage,
        invocation: projectedInvocation,
      };
    }
    case "room.removed":
    case "read.updated":
    case "directory.updated":
      return event;
  }
}

function attachedRoomsForWorker(
  index: StoredFamilyChatIndex,
  workerId: string,
): readonly StoredFamilyChatRoom[] {
  return index.rooms.filter((room) =>
    (room.workers ?? []).some((worker) => worker.workerId === workerId),
  );
}

function activeTriggerMessageIdsForRoom(
  index: StoredFamilyChatIndex,
  roomId: string,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const invocation of index.invocations) {
    if (
      invocation.roomId === roomId &&
      (invocation.status === "queued" || invocation.status === "running")
    ) {
      ids.add(invocation.triggerMessageId);
    }
  }
  return ids;
}

async function readAttachmentSnapshotBytes(filePath: string): Promise<Uint8Array> {
  const handle = await NodeFSP.open(
    filePath,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size < 1 ||
      info.size > PAVRA_FAMILY_SHARED_FILE_MAX_BYTES
    ) {
      throw new PavraFamilyFailure({ code: "invalid" });
    }
    const buffer = await handle.readFile();
    if (buffer.byteLength < 1 || buffer.byteLength > PAVRA_FAMILY_SHARED_FILE_MAX_BYTES) {
      throw new PavraFamilyFailure({ code: "invalid" });
    }
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } finally {
    await handle.close();
  }
}

const make = Effect.gen(function* () {
  const serviceScope = yield* Scope.Scope;
  const config = yield* ServerConfig.ServerConfig;
  const assistant = yield* PavraAssistant;
  const pavraFamily = yield* PavraFamily.PavraFamily;
  const responder = yield* PavraFamilyResponder.PavraFamilyResponder;
  const workerBridge = yield* PavraFamilyWorkerBridge;
  const threads = yield* ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;

  const store = familyChatStore(config.stateDir);
  const storeSemaphore = yield* Semaphore.make(1);
  const withStoreLock = storeSemaphore.withPermits(1);
  const aiSemaphore = yield* Semaphore.make(AI_CONCURRENCY_LIMIT);
  const workerSemaphore = yield* Semaphore.make(WORKER_CONCURRENCY_LIMIT);

  const resolveAssistantDisplayName = (): Effect.Effect<string> =>
    (assistant.displayName
      ? assistant.displayName()
      : Effect.succeed(PAVRA_FAMILY_ASSISTANT_NAME)
    ).pipe(
      Effect.map((raw) => {
        const trimmed = truncateCodeUnitsSafely(raw.trim(), PAVRA_FAMILY_NAME_MAX).trim();
        return trimmed.length > 0 && PAVRA_FAMILY_SAFE_SINGLE_LINE_PATTERN.test(trimmed)
          ? trimmed
          : PAVRA_FAMILY_ASSISTANT_NAME;
      }),
      Effect.orElseSucceed(() => PAVRA_FAMILY_ASSISTANT_NAME),
    );

  interface TrackedWorkerTurn {
    readonly invocationId?: string | undefined;
    readonly roomId: PavraFamilyRoomId;
    readonly workerId: string;
    readonly requestId: string;
    readonly triggerAuthorKind?: "owner" | "member" | undefined;
    readonly triggerAuthorId?: PavraFamilyHumanActorId | undefined;
  }

  interface ActiveWorkerFiberEntry extends TrackedWorkerTurn {
    readonly invocationId: string;
    readonly triggerAuthorKind: "owner" | "member";
    readonly triggerAuthorId: PavraFamilyHumanActorId;
    readonly fiber: Fiber.Fiber<void, never>;
  }

  const activeWorkerFibers = new Map<string, ActiveWorkerFiberEntry>();
  const settledPendingCancelKeys = new Set<string>();

  interface PendingUnpersistedFallback {
    readonly coordinatorId: string;
    readonly roomId: PavraFamilyRoomId;
    readonly invocationId: string;
    readonly workerId: string;
    readonly requestId: string;
    readonly sendKey: string;
    readonly needsCancellation: boolean;
    readonly triggerAuthorKind: "owner" | "member";
    readonly triggerAuthorId: PavraFamilyHumanActorId;
    readonly errorCode: PavraFamilyErrorCode;
    readonly finishedAt: string;
  }

  // In-memory retryable barrier keyed by `sendKey` for settlement fallbacks whose durable write
  // failed. Blocks `flushPendingSilentReturnCleanupKeys` until durable cancellation/terminal state
  // is written on disk, and is retried by `familyChat.tick` and before any cleanup flush.
  const pendingUnpersistedFallbacks = new Map<string, PendingUnpersistedFallback>();

  const pendingCancelEntryKey = (entry: {
    readonly workerId: string;
    readonly requestId: string;
  }): string => pendingRecoveryEntryKey(entry);

  const buildPendingRoomCancellation = (input: {
    readonly invocation: PavraFamilyInvocation;
    readonly reason: StoredPendingRoomCancellationReason;
    readonly createdAt: string;
    readonly triggerAuthorKind?: "owner" | "member" | undefined;
    readonly triggerAuthorId?: PavraFamilyHumanActorId | undefined;
  }): StoredPendingRoomCancellation | null => {
    if (input.invocation.targetKind !== "worker" || input.invocation.workerId === undefined) {
      return null;
    }
    const requestId = `family-room-${input.invocation.id}`;
    return {
      workerId: input.invocation.workerId,
      requestId,
      sendKey: taskKey("direct-send", input.invocation.workerId, requestId),
      roomId: input.invocation.roomId,
      invocationId: input.invocation.id,
      ...(input.triggerAuthorKind !== undefined
        ? { triggerAuthorKind: input.triggerAuthorKind }
        : {}),
      ...(input.triggerAuthorId !== undefined ? { triggerAuthorId: input.triggerAuthorId } : {}),
      reason: input.reason,
      createdAt: input.createdAt,
    };
  };

  const drainSettledPendingCancelKeys = (
    coordinatorId: string,
    options?: { readonly flushUnblockedCleanup?: boolean },
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (settledPendingCancelKeys.size === 0) return Effect.void;
      const snapshot = [...settledPendingCancelKeys].map((composite) => {
        const sep = composite.indexOf(":");
        return {
          workerId: composite.slice(0, sep),
          requestId: composite.slice(sep + 1),
          composite,
        };
      });
      return Effect.gen(function* () {
        yield* withStoreLock(
          Effect.tryPromise({
            try: () => store.acknowledgePendingRoomCancellations(coordinatorId, snapshot),
            catch: mapStoreError,
          }),
        );
        for (const entry of snapshot) {
          settledPendingCancelKeys.delete(entry.composite);
        }
        if (options?.flushUnblockedCleanup === true) {
          const snapshotSet = new Set(snapshot.map((entry) => entry.composite));
          const unblockedCleanup = yield* withStoreLock(
            readIndex(coordinatorId).pipe(
              Effect.map((index) =>
                (index.pendingSilentReturnCleanupKeys ?? []).filter((entry) =>
                  snapshotSet.has(pendingCancelEntryKey(entry)),
                ),
              ),
            ),
          ).pipe(Effect.orElseSucceed(() => [] as readonly StoredPendingSilentReturnCleanupKey[]));
          if (unblockedCleanup.length > 0) {
            yield* flushPendingSilentReturnCleanupKeys(coordinatorId, unblockedCleanup);
          }
        }
      }).pipe(Effect.ignore);
    });

  const replayPendingRoomCancellations = Effect.fn(
    "PavraFamilyChat.replayPendingRoomCancellations",
  )(function* (
    coordinatorId: string,
    predicate?: (entry: TrackedWorkerTurn) => boolean,
    extraActiveEntries: ReadonlyArray<TrackedWorkerTurn> = [],
    options?: { readonly flushUnblockedCleanup?: boolean },
  ) {
    yield* drainSettledPendingCancelKeys(coordinatorId, options);
    const persisted = yield* withStoreLock(
      readIndex(coordinatorId).pipe(Effect.map((index) => index.pendingRoomCancellations ?? [])),
    ).pipe(Effect.orElseSucceed(() => [] as readonly StoredPendingRoomCancellation[]));

    const toReplay: TrackedWorkerTurn[] = [];
    const seenKeys = new Set<string>();
    for (const entry of persisted) {
      const key = pendingCancelEntryKey(entry);
      if (settledPendingCancelKeys.has(key) || seenKeys.has(key)) continue;
      if (predicate !== undefined && !predicate(entry)) continue;
      seenKeys.add(key);
      toReplay.push(entry);
    }
    for (const entry of extraActiveEntries) {
      const key = pendingCancelEntryKey(entry);
      if (settledPendingCancelKeys.has(key) || seenKeys.has(key)) continue;
      seenKeys.add(key);
      toReplay.push(entry);
    }
    if (toReplay.length === 0) return;

    const confirmed: Array<{ readonly workerId: string; readonly requestId: string }> = [];
    if (workerBridge?.cancelRoomWorker) {
      const cancelRoomWorker = workerBridge.cancelRoomWorker;
      yield* Effect.forEach(
        toReplay,
        (entry) =>
          cancelRoomWorker({
            workerId: entry.workerId,
            requestId: entry.requestId,
          }).pipe(
            Effect.orElseSucceed(() => ({ confirmedTerminal: false })),
            Effect.tap((res) =>
              Effect.sync(() => {
                if (res.confirmedTerminal) {
                  confirmed.push({ workerId: entry.workerId, requestId: entry.requestId });
                }
              }),
            ),
          ),
        { concurrency: "unbounded", discard: true },
      );
    } else {
      for (const entry of toReplay) {
        confirmed.push({ workerId: entry.workerId, requestId: entry.requestId });
      }
    }

    if (confirmed.length > 0) {
      yield* withStoreLock(
        Effect.tryPromise({
          try: () => store.acknowledgePendingRoomCancellations(coordinatorId, confirmed),
          catch: mapStoreError,
        }),
      ).pipe(Effect.ignore);
      if (options?.flushUnblockedCleanup === true) {
        const confirmedSet = new Set(confirmed.map(pendingCancelEntryKey));
        const unblockedCleanup = yield* withStoreLock(
          readIndex(coordinatorId).pipe(
            Effect.map((index) =>
              (index.pendingSilentReturnCleanupKeys ?? []).filter((entry) =>
                confirmedSet.has(pendingCancelEntryKey(entry)),
              ),
            ),
          ),
        ).pipe(Effect.orElseSucceed(() => [] as readonly StoredPendingSilentReturnCleanupKey[]));
        if (unblockedCleanup.length > 0) {
          yield* flushPendingSilentReturnCleanupKeys(coordinatorId, unblockedCleanup);
        }
      }
    }
  });

  const interruptWorkerFibers = (
    coordinatorId: string,
    predicate: (entry: TrackedWorkerTurn) => boolean,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      const matchedActive: Array<readonly [string, ActiveWorkerFiberEntry]> = [];
      for (const [invocationId, entry] of activeWorkerFibers.entries()) {
        if (predicate(entry)) {
          activeWorkerFibers.delete(invocationId);
          matchedActive.push([invocationId, entry]);
        }
      }
      return Effect.gen(function* () {
        if (matchedActive.length > 0) {
          yield* Effect.forEach(matchedActive, ([, entry]) => Fiber.interrupt(entry.fiber), {
            concurrency: "unbounded",
            discard: true,
          });
        }
        yield* replayPendingRoomCancellations(
          coordinatorId,
          predicate,
          matchedActive.map(([, entry]) => entry),
          { flushUnblockedCleanup: true },
        );
      });
    });

  const sendLimiter = new SlidingWindowLimiter();
  const createLimiter = new SlidingWindowLimiter();
  const readLimiter = new SlidingWindowLimiter();
  const aiActorLimiter = new SlidingWindowLimiter();
  const aiGlobalLimiter = new SlidingWindowLimiter();

  // Room-scoped FamilyChatHub state.
  let nextReservationSeq = 0;
  const pendingWs = new Map<string, PendingWsReservation>();
  const activeWsByDevice = new Map<
    string,
    { readonly reservationId: string; readonly handle: ActiveWsSessionHandle }
  >();
  const ownerSubscribers = new Set<{
    readonly queue: Queue.Queue<PavraFamilyChatOwnerEvent>;
    readonly supportsWorkers: boolean;
  }>();

  const emitToOwnerSubscribers = (event: PavraFamilyChatOwnerEvent): void => {
    for (const subscriber of ownerSubscribers) {
      const projected = projectEventForAudience(event, {
        viewerKind: "owner",
        supportsWorkers: subscriber.supportsWorkers,
      });
      if (projected !== null) {
        Queue.offerUnsafe(subscriber.queue, projected);
      }
    }
  };

  const broadcastRoomEvent = (
    targetActorIds: ReadonlySet<PavraFamilyHumanActorId>,
    event: PavraFamilyChatOwnerEvent,
  ): void => {
    if (targetActorIds.has("owner")) {
      emitToOwnerSubscribers(event);
    }
    for (const { handle } of activeWsByDevice.values()) {
      if (targetActorIds.has(handle.memberId)) {
        const projected = projectEventForAudience(event, {
          viewerKind: "member",
          supportsWorkers: handle.supportsWorkers === true,
        });
        if (projected !== null) {
          handle.sendEvent(projected);
        }
      }
    }
  };

  const broadcastRoomUpsert = (
    targetActorIds: ReadonlySet<PavraFamilyHumanActorId>,
    room: StoredFamilyChatRoom,
  ): void => {
    if (targetActorIds.has("owner")) {
      for (const subscriber of ownerSubscribers) {
        Queue.offerUnsafe(subscriber.queue, {
          type: "room.upsert",
          room: projectRoomSummary(room, {
            viewerKind: "owner",
            supportsWorkers: subscriber.supportsWorkers,
          }),
        });
      }
    }
    for (const { handle } of activeWsByDevice.values()) {
      if (targetActorIds.has(handle.memberId)) {
        handle.sendEvent({
          type: "room.upsert",
          room: projectRoomSummary(room, {
            viewerKind: "member",
            supportsWorkers: handle.supportsWorkers === true,
          }),
        });
      }
    }
  };

  const broadcastDirectory = (directory: readonly PavraFamilyDirectoryEntry[]): void => {
    const event: PavraFamilyChatOwnerEvent = {
      type: "directory.updated",
      directory,
    };
    emitToOwnerSubscribers(event);
    for (const { handle } of activeWsByDevice.values()) {
      handle.sendEvent(event);
    }
  };

  const acquirePendingWs = (): PendingWsReservation | null => {
    if (pendingWs.size >= MAX_PENDING_AUTH_WS) return null;
    nextReservationSeq += 1;
    const reservation: PendingWsReservation = {
      id: `ws-${nextReservationSeq}`,
      deviceId: undefined,
      memberId: undefined,
      revoked: false,
    };
    pendingWs.set(reservation.id, reservation);
    return reservation;
  };

  const registerPendingWsDevice = (reservation: PendingWsReservation, deviceId: string): void => {
    if (!pendingWs.has(reservation.id)) return;
    reservation.deviceId = deviceId;
  };

  const promoteWsSession = (
    reservation: PendingWsReservation,
    session: ActiveWsSessionHandle,
  ): PromoteWsResult => {
    if (!pendingWs.has(reservation.id) || reservation.revoked) {
      return { ok: false, reason: "revoked" };
    }
    if (pavraFamily.currentRevocationVersion() !== session.revocationVersion) {
      return { ok: false, reason: "version_changed" };
    }
    const existing = activeWsByDevice.get(session.deviceId);
    if (!existing && activeWsByDevice.size >= MAX_ACTIVE_FAMILY_WS) {
      return { ok: false, reason: "limit" };
    }
    pendingWs.delete(reservation.id);
    reservation.deviceId = session.deviceId;
    reservation.memberId = session.memberId;
    if (existing) {
      activeWsByDevice.delete(session.deviceId);
      existing.handle.close(PAVRA_FAMILY_WS_CLOSE_REPLACED, "Replaced by a newer connection");
    }
    activeWsByDevice.set(session.deviceId, { reservationId: reservation.id, handle: session });
    return { ok: true };
  };

  const releaseWsSession = (reservation: PendingWsReservation): void => {
    pendingWs.delete(reservation.id);
    if (reservation.deviceId) {
      const current = activeWsByDevice.get(reservation.deviceId);
      if (current && current.reservationId === reservation.id) {
        activeWsByDevice.delete(reservation.deviceId);
      }
    }
  };

  const handleHubRevocation = (event: PavraFamily.PavraFamilyRevocationEvent): void => {
    const revokedDevices = new Set(event.deviceIds);
    for (const reservation of pendingWs.values()) {
      if (
        (reservation.deviceId !== undefined && revokedDevices.has(reservation.deviceId)) ||
        (event.memberRemoved && reservation.memberId === event.memberId)
      ) {
        reservation.revoked = true;
      }
    }
    const toRevoke: ActiveWsSessionHandle[] = [];
    for (const [deviceId, entry] of activeWsByDevice.entries()) {
      if (
        revokedDevices.has(deviceId) ||
        (event.memberRemoved && entry.handle.memberId === event.memberId)
      ) {
        activeWsByDevice.delete(deviceId);
        toRevoke.push(entry.handle);
      }
    }
    for (const handle of toRevoke) {
      handle.onRevoked();
    }
  };

  const requireCoordinator = () => {
    const network = assistant.network;
    if (network?.role !== "coordinator") {
      return fail("denied");
    }
    return Effect.succeed(network);
  };

  const mapStoreError = (cause: unknown): PavraFamilyFailure =>
    isFamilyChatStoreError(cause) && cause.reason === "limit"
      ? new PavraFamilyFailure({ code: "limit" })
      : new PavraFamilyFailure({ code: "unavailable" });

  const readIndex = (coordinatorId: string) =>
    Effect.tryPromise({
      try: () => store.readIndex(coordinatorId),
      catch: mapStoreError,
    });

  const writeIndex = (coordinatorId: string, data: StoredFamilyChatIndex) =>
    Effect.uninterruptible(
      Effect.tryPromise({
        try: () => store.writeIndex(coordinatorId, data),
        catch: mapStoreError,
      }),
    );

  const readRoomData = (coordinatorId: string, roomId: PavraFamilyRoomId) =>
    Effect.tryPromise({
      try: () => store.readRoomData(coordinatorId, roomId),
      catch: mapStoreError,
    });

  const readRoomDataForMutation = (coordinatorId: string, roomId: PavraFamilyRoomId) =>
    Effect.tryPromise({
      try: () => store.readRoomDataForMutation(coordinatorId, roomId),
      catch: mapStoreError,
    });

  const writeRoomData = (
    coordinatorId: string,
    data: StoredFamilyChatRoomData,
    activeTriggerIds: ReadonlySet<string>,
  ) =>
    Effect.uninterruptible(
      Effect.tryPromise({
        try: () => store.writeRoomData(coordinatorId, data, activeTriggerIds),
        catch: mapStoreError,
      }),
    );

  const deleteRoomStorage = (roomId: PavraFamilyRoomId) =>
    Effect.tryPromise({
      try: () => store.deleteRoomStorage(roomId),
      catch: mapStoreError,
    }).pipe(Effect.ignore);

  const workerCleanupKeyOf = (
    invocation: PavraFamilyInvocation,
  ): StoredPendingSilentReturnCleanupKey | null =>
    invocation.targetKind === "worker" && invocation.workerId !== undefined
      ? { workerId: invocation.workerId, requestId: `family-room-${invocation.id}` }
      : null;

  const persistSettlementFallback = Effect.fn("PavraFamilyChat.persistSettlementFallback")(
    function* (
      entry: PendingUnpersistedFallback,
      options: { readonly flushAfter: boolean },
    ): Effect.fn.Return<boolean> {
      const cleanupKey: StoredPendingSilentReturnCleanupKey = {
        workerId: entry.workerId,
        requestId: entry.requestId,
      };
      const compositeKey = pendingCancelEntryKey(cleanupKey);

      const result = yield* withStoreLock(
        Effect.gen(function* () {
          const index = yield* readIndex(entry.coordinatorId);
          const room = index.rooms.find((r) => r.id === entry.roomId);
          const currentInvocation = index.invocations.find((inv) => inv.id === entry.invocationId);
          if (currentInvocation?.status === "completed") {
            return { kind: "already_completed" as const, ackEntry: cleanupKey };
          }

          // P2-3: Check whether a worker reply was already durably persisted in
          // `<roomId>.workers.json` (repairing `base.nextSeq` if needed) before failing the
          // invocation. If visible in merged `readRoomData`, transition to `completed` cleanly!
          const recovered =
            room !== undefined &&
            currentInvocation !== undefined &&
            (currentInvocation.status === "running" || currentInvocation.status === "queued")
              ? yield* Effect.tryPromise({
                  try: () =>
                    store.recoverPersistedWorkerReplyIfPresent(
                      entry.coordinatorId,
                      entry.roomId,
                      entry.invocationId,
                      entry.workerId,
                      entry.requestId,
                    ),
                  catch: mapStoreError,
                })
              : null;

          if (recovered !== null && room !== undefined && currentInvocation !== undefined) {
            const completedInvocation: PavraFamilyInvocation = {
              ...currentInvocation,
              status: "completed",
              replyMessageId: recovered.message.id,
              errorCode: null,
              updatedAt: recovered.message.createdAt,
            };
            const updatedRoom =
              buildRepairedRoomFromMessage(room, recovered.message, {
                ownerText: recovered.ownerText,
                isCanonical: recovered.isCanonical,
              }) ?? room;
            const ackEntry: StoredPendingAckRoomDelivery = {
              workerId: entry.workerId,
              requestId: entry.requestId,
              roomId: entry.roomId,
              replyMessageId: recovered.message.id,
              replySeq: recovered.message.seq,
            };
            const nextPendingAckDeliveries = appendPendingAckRoomDeliveries(
              index.pendingAckRoomDeliveries,
              [ackEntry],
            );
            const nextPendingCleanupKeys = (index.pendingSilentReturnCleanupKeys ?? []).filter(
              (item) => pendingCancelEntryKey(item) !== compositeKey,
            );
            const nextPendingCancels = (index.pendingRoomCancellations ?? []).filter(
              (item) => pendingCancelEntryKey(item) !== compositeKey,
            );
            const {
              pendingSilentReturnCleanupKeys: _oldPending,
              pendingAckRoomDeliveries: _oldAcks,
              pendingRoomCancellations: _oldCancels,
              ...indexRest
            } = index;
            yield* writeIndex(entry.coordinatorId, {
              ...indexRest,
              rooms: index.rooms.map((item) => (item.id === room.id ? updatedRoom : item)),
              invocations: index.invocations.map((item) =>
                item.id === entry.invocationId ? completedInvocation : item,
              ),
              pendingAckRoomDeliveries: nextPendingAckDeliveries,
              ...(nextPendingCleanupKeys.length > 0
                ? { pendingSilentReturnCleanupKeys: nextPendingCleanupKeys }
                : {}),
              ...(nextPendingCancels.length > 0
                ? { pendingRoomCancellations: nextPendingCancels }
                : {}),
            });
            const hasFamilyMembers = updatedRoom.participantIds.some((id) => id !== "owner");
            const broadcastMessage: PavraFamilyMessage =
              !hasFamilyMembers &&
              recovered.ownerText !== undefined &&
              recovered.ownerText !== recovered.message.text
                ? { ...recovered.message, text: recovered.ownerText }
                : recovered.message;
            return {
              kind: "completed" as const,
              message: broadcastMessage,
              invocation: completedInvocation,
              room: updatedRoom,
              ackEntry,
              targets: new Set<PavraFamilyHumanActorId>(updatedRoom.participantIds),
            };
          }

          // Atomically transition any still-running/queued invocation to `failed` in the SAME
          // `writeIndex` write that records `pendingSilentReturnCleanupKeys` (and
          // `pendingRoomCancellations` when cancellation is needed) so the worker never wedges in
          // permanent `conflict` until restart.
          const transitionedInvocation: PavraFamilyInvocation | null =
            currentInvocation !== undefined &&
            (currentInvocation.status === "running" || currentInvocation.status === "queued")
              ? {
                  ...currentInvocation,
                  status: "failed",
                  replyMessageId: null,
                  errorCode: entry.errorCode,
                  updatedAt: entry.finishedAt,
                }
              : null;
          const nextInvocations =
            transitionedInvocation !== null
              ? index.invocations.map((item) =>
                  item.id === entry.invocationId ? transitionedInvocation : item,
                )
              : index.invocations;
          const nextPendingCleanupKeys = appendPendingSilentReturnCleanupKeys(
            index.pendingSilentReturnCleanupKeys,
            [cleanupKey],
          );
          const pendingCancel: StoredPendingRoomCancellation | null =
            entry.needsCancellation && !settledPendingCancelKeys.has(compositeKey)
              ? {
                  workerId: entry.workerId,
                  requestId: entry.requestId,
                  sendKey: entry.sendKey,
                  roomId: entry.roomId,
                  invocationId: entry.invocationId,
                  triggerAuthorKind: entry.triggerAuthorKind,
                  triggerAuthorId: entry.triggerAuthorId,
                  reason: "member_timeout",
                  createdAt: entry.finishedAt,
                }
              : null;
          const nextPendingCancels =
            pendingCancel !== null
              ? appendPendingRoomCancellations(index.pendingRoomCancellations, [pendingCancel])
              : index.pendingRoomCancellations;
          const {
            pendingSilentReturnCleanupKeys: _oldPending,
            pendingRoomCancellations: _oldCancels,
            ...indexRest
          } = index;
          yield* writeIndex(entry.coordinatorId, {
            ...indexRest,
            invocations: nextInvocations,
            pendingSilentReturnCleanupKeys: nextPendingCleanupKeys,
            ...(nextPendingCancels !== undefined && nextPendingCancels.length > 0
              ? { pendingRoomCancellations: nextPendingCancels }
              : {}),
          });
          return {
            kind: "failed" as const,
            cleanupKey,
            transitionedInvocation,
            targets:
              transitionedInvocation !== null && room !== undefined
                ? new Set<PavraFamilyHumanActorId>(room.participantIds)
                : null,
          };
        }),
      ).pipe(Effect.result);

      if (result._tag === "Failure") {
        // P2-2: Never swallow fallback persistence failure as `true` — retain entry in
        // `pendingUnpersistedFallbacks` so cleanup stays blocked until a retry persists durably!
        pendingUnpersistedFallbacks.set(entry.sendKey, entry);
        yield* Effect.logWarning("PavraFamilyChat.settlementFallbackPersistFailed", {
          invocationId: entry.invocationId,
          requestId: entry.requestId,
        });
        return false;
      }

      pendingUnpersistedFallbacks.delete(entry.sendKey);
      const outcome = result.success;
      if (outcome.kind === "completed") {
        if (options.flushAfter) {
          yield* replayPendingDeliveryAcks(entry.coordinatorId, [outcome.ackEntry]);
        }
        broadcastRoomEvent(outcome.targets, {
          type: "message.created",
          message: outcome.message,
          invocation: outcome.invocation,
        });
        broadcastRoomEvent(outcome.targets, {
          type: "invocation.updated",
          invocation: outcome.invocation,
        });
        broadcastRoomUpsert(outcome.targets, outcome.room);
      } else if (outcome.kind === "failed") {
        if (outcome.transitionedInvocation !== null && outcome.targets !== null) {
          broadcastRoomEvent(outcome.targets, {
            type: "invocation.updated",
            invocation: outcome.transitionedInvocation,
          });
        }
        if (options.flushAfter) {
          yield* flushPendingSilentReturnCleanupKeys(entry.coordinatorId, [outcome.cleanupKey]);
        }
      }
      return true;
    },
  );

  const retryPendingUnpersistedFallbacks = (coordinatorId: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      const entries = [...pendingUnpersistedFallbacks.values()].filter(
        (entry) => entry.coordinatorId === coordinatorId,
      );
      if (entries.length === 0) return Effect.void;
      return Effect.forEach(
        entries,
        (entry) => persistSettlementFallback(entry, { flushAfter: false }).pipe(Effect.asVoid),
        { concurrency: 1, discard: true },
      );
    });

  const flushPendingSilentReturnCleanupKeys = (
    coordinatorId: string,
    keys: ReadonlyArray<StoredPendingSilentReturnCleanupKey>,
  ): Effect.Effect<void> => {
    if (keys.length === 0 || !workerBridge?.clearSilentReturnKeys) return Effect.void;
    const clearSilentReturnKeys = workerBridge.clearSilentReturnKeys;
    return Effect.gen(function* () {
      yield* retryPendingUnpersistedFallbacks(coordinatorId);
      yield* drainSettledPendingCancelKeys(coordinatorId);
      const blockedKeys = yield* withStoreLock(
        readIndex(coordinatorId).pipe(
          Effect.map((index) => {
            const blocked = new Set<string>();
            for (const entry of index.pendingRoomCancellations ?? []) {
              const composite = pendingCancelEntryKey(entry);
              if (!settledPendingCancelKeys.has(composite)) {
                blocked.add(composite);
              }
            }
            for (const entry of index.pendingAckRoomDeliveries ?? []) {
              blocked.add(pendingCancelEntryKey(entry));
            }
            return blocked;
          }),
        ),
      ).pipe(Effect.orElseSucceed(() => null));
      // Fail closed: if reading `workers-index.json` / pending cancellation state failed, defer
      // `clearSilentReturnKeys` completely until cancellation state can be established.
      if (blockedKeys === null) return;
      // Never run `clearSilentReturnKeys` for an invocation that still has an unpersisted
      // fallback, an active `pendingRoomCancellation`, or an unretired `pendingAckRoomDelivery`.
      const eligible = keys.filter((entry) => {
        const entrySendKey = taskKey("direct-send", entry.workerId, entry.requestId);
        return (
          !pendingUnpersistedFallbacks.has(entrySendKey) &&
          !blockedKeys.has(pendingCancelEntryKey(entry))
        );
      });
      if (eligible.length === 0) return;
      yield* clearSilentReturnKeys(eligible).pipe(
        Effect.andThen(
          withStoreLock(
            Effect.tryPromise({
              try: () => store.acknowledgeSilentReturnCleanupKeys(coordinatorId, eligible),
              catch: mapStoreError,
            }),
          ),
        ),
      );
    }).pipe(Effect.ignore);
  };

  const replayPendingDeliveryAcks = (
    coordinatorId: string,
    explicitKeys?: ReadonlyArray<StoredPendingAckRoomDelivery>,
  ): Effect.Effect<void> => {
    if (!workerBridge?.acknowledgeRoomWorkerDelivery) return Effect.void;
    const ackDelivery = workerBridge.acknowledgeRoomWorkerDelivery;
    return Effect.gen(function* () {
      const keys =
        explicitKeys ??
        (yield* withStoreLock(
          readIndex(coordinatorId).pipe(
            Effect.map((index) => index.pendingAckRoomDeliveries ?? []),
          ),
        ).pipe(Effect.orElseSucceed(() => [] as readonly StoredPendingAckRoomDelivery[])));
      if (keys.length === 0) return;
      // P2-4 & P2-6: Durably repair `index.json` room summaries (and `base.nextSeq` if needed) and
      // require verified merged visibility BEFORE calling `acknowledgeRoomWorkerDelivery` and
      // retiring any pending ack!
      const verifiedAckKeys = yield* withStoreLock(
        Effect.tryPromise({
          try: () => store.repairPendingAckRoomSummaries(coordinatorId, keys),
          catch: mapStoreError,
        }),
      ).pipe(Effect.orElseSucceed(() => null));
      if (verifiedAckKeys === null || verifiedAckKeys.size === 0) return;
      const eligibleKeys = keys.filter((entry) =>
        verifiedAckKeys.has(pendingCancelEntryKey(entry)),
      );
      if (eligibleKeys.length === 0) return;
      const ackedKeys: StoredPendingSilentReturnCleanupKey[] = [];
      for (const entry of eligibleKeys) {
        const keyOnly: StoredPendingSilentReturnCleanupKey = {
          workerId: entry.workerId,
          requestId: entry.requestId,
        };
        const ok = yield* ackDelivery(keyOnly).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (ok) ackedKeys.push(keyOnly);
      }
      if (ackedKeys.length > 0) {
        yield* withStoreLock(
          Effect.tryPromise({
            try: () => store.acknowledgePendingRoomDeliveryAcks(coordinatorId, ackedKeys),
            catch: mapStoreError,
          }),
        ).pipe(Effect.ignore);
      }
    }).pipe(Effect.ignore);
  };

  const replayAllPendingRecovery = Effect.fn("PavraFamilyChat.replayAllPendingRecovery")(function* (
    coordinatorId: string,
  ) {
    yield* retryPendingUnpersistedFallbacks(coordinatorId);
    yield* replayPendingRoomCancellations(coordinatorId);
    yield* replayPendingDeliveryAcks(coordinatorId);
    const pendingCleanupKeys = yield* withStoreLock(
      readIndex(coordinatorId).pipe(
        Effect.map((index) => index.pendingSilentReturnCleanupKeys ?? []),
      ),
    ).pipe(Effect.orElseSucceed(() => [] as readonly StoredPendingSilentReturnCleanupKey[]));
    yield* flushPendingSilentReturnCleanupKeys(coordinatorId, pendingCleanupKeys);
  });

  const generateUuid = () =>
    random.uuidV4().pipe(
      // oxlint-disable-next-line t3code/require-error-cause -- PavraFamilyFailure carries only safe error codes.
      Effect.mapError(() => new PavraFamilyFailure({ code: "unavailable" })),
    );

  const hashPayload = (input: {
    readonly text: string;
    readonly mentions: ReadonlyArray<unknown>;
    readonly replyToMessageId: string | null;
  }) =>
    digest
      .digestHex(
        Digest.sha256,
        utf8Encoder.encode(
          JSON.stringify({
            text: input.text,
            mentions: input.mentions,
            replyToMessageId: input.replyToMessageId,
          }),
        ),
      )
      .pipe(
        // oxlint-disable-next-line t3code/require-error-cause -- PavraFamilyFailure carries only safe error codes.
        Effect.mapError(() => new PavraFamilyFailure({ code: "unavailable" })),
      );

  const cleanupRemovedMember = Effect.fn("PavraFamilyChat.cleanupRemovedMember")(function* (
    memberId: string,
  ) {
    const network = assistant.network;
    if (network?.role !== "coordinator") return;
    const members = yield* pavraFamily.listActiveMembers().pipe(Effect.orElseSucceed(() => []));
    const directory = projectDirectory(members);
    const activeActorIds = new Set<PavraFamilyHumanActorId>(directory.map((entry) => entry.id));
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const notifications: Array<
      | {
          readonly kind: "upsert";
          readonly targets: ReadonlySet<PavraFamilyHumanActorId>;
          readonly room: StoredFamilyChatRoom;
        }
      | {
          readonly kind: "removed";
          readonly targets: ReadonlySet<PavraFamilyHumanActorId>;
          readonly roomId: PavraFamilyRoomId;
        }
      | {
          readonly kind: "invocation";
          readonly targets: ReadonlySet<PavraFamilyHumanActorId>;
          readonly invocation: PavraFamilyInvocation;
        }
    > = [];
    const roomsToDelete: PavraFamilyRoomId[] = [];
    const failedWorkerCleanupKeys: StoredPendingSilentReturnCleanupKey[] = [];
    const failedWorkerCancellations: StoredPendingRoomCancellation[] = [];
    const failedInvocationIds = new Set<string>();

    yield* withStoreLock(
      Effect.gen(function* () {
        const index = yield* readIndex(network.id);
        let changed = false;
        const removedRoomIds = new Set<string>();
        const memberLeftRoomIds = new Set<string>();
        const nextRooms: StoredFamilyChatRoom[] = [];
        const nextDirectMap = { ...index.directPavraRoomByMember };
        const nextDmMap = { ...index.dmRoomByPair };

        if (Object.hasOwn(nextDirectMap, memberId)) {
          delete nextDirectMap[memberId];
          changed = true;
        }

        for (const room of index.rooms) {
          if (room.kind === "direct-pavra" && room.participantIds.includes(memberId)) {
            removedRoomIds.add(room.id);
            roomsToDelete.push(room.id);
            changed = true;
            continue;
          }
          if (room.kind === "dm" && room.participantIds.includes(memberId)) {
            const activeRemaining = room.participantIds.filter(
              (id) => id !== memberId && activeActorIds.has(id),
            );
            if (activeRemaining.length === 0) {
              removedRoomIds.add(room.id);
              roomsToDelete.push(room.id);
              changed = true;
            } else if (!room.readOnly) {
              const updated: StoredFamilyChatRoom = { ...room, readOnly: true };
              nextRooms.push(updated);
              changed = true;
              notifications.push({
                kind: "upsert",
                targets: new Set(activeRemaining),
                room: updated,
              });
            } else {
              nextRooms.push(room);
            }
            continue;
          }
          if (
            (room.kind === "group" || room.kind === "topic") &&
            room.participantIds.includes(memberId)
          ) {
            const remaining = room.participantIds.filter((id) => id !== memberId);
            changed = true;
            if (remaining.length === 0) {
              removedRoomIds.add(room.id);
              roomsToDelete.push(room.id);
            } else {
              memberLeftRoomIds.add(room.id);
              const updated: StoredFamilyChatRoom = {
                ...room,
                participantIds: remaining,
              };
              nextRooms.push(updated);
              notifications.push({
                kind: "upsert",
                targets: new Set(remaining),
                room: updated,
              });
            }
            continue;
          }
          nextRooms.push(room);
        }

        const activeWorkerInvocationsInKeptRooms = index.invocations.filter(
          (invocation) =>
            invocation.targetKind === "worker" &&
            !removedRoomIds.has(invocation.roomId) &&
            memberLeftRoomIds.has(invocation.roomId) &&
            (invocation.status === "queued" || invocation.status === "running"),
        );
        const roomDataByRoomId = new Map<string, StoredFamilyChatRoomData>();
        for (const invocation of activeWorkerInvocationsInKeptRooms) {
          if (index.workerInvocationMetaById?.[invocation.id]?.triggerAuthorKind !== undefined) {
            continue;
          }
          if (roomDataByRoomId.has(invocation.roomId)) continue;
          const roomData = yield* readRoomData(network.id, invocation.roomId).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (roomData !== null) {
            roomDataByRoomId.set(invocation.roomId, roomData);
          }
        }
        const revokedWorkerInvocationIds = new Set<string>();
        for (const invocation of activeWorkerInvocationsInKeptRooms) {
          const author = resolveWorkerInvocationTriggerAuthor({
            invocation,
            meta: index.workerInvocationMetaById?.[invocation.id],
            roomData: roomDataByRoomId.get(invocation.roomId),
            activeEntry: activeWorkerFibers.get(invocation.id),
          });
          // Conservatively treat unknown provenance as member-triggered so pruned trigger
          // messages can never bypass durable cancellation on member revocation.
          if (
            author.kind === "unknown" ||
            (author.kind === "member" &&
              (author.memberId === undefined || author.memberId === memberId))
          ) {
            revokedWorkerInvocationIds.add(invocation.id);
          }
        }

        if (!changed && revokedWorkerInvocationIds.size === 0) return;

        for (const [pairKey, mappedRoomId] of Object.entries(nextDmMap)) {
          if (removedRoomIds.has(mappedRoomId)) {
            delete nextDmMap[pairKey];
          }
        }
        const nextReadCursors = index.readCursors.filter(
          (cursor) => !removedRoomIds.has(cursor.roomId) && cursor.actorId !== memberId,
        );
        const remainingRoomById = new Map(nextRooms.map((r) => [r.id, r]));
        const nextInvocations = index.invocations.map((invocation) => {
          if (invocation.status !== "queued" && invocation.status !== "running") {
            return invocation;
          }
          if (removedRoomIds.has(invocation.roomId)) {
            failedInvocationIds.add(invocation.id);
            const cleanupKey = workerCleanupKeyOf(invocation);
            if (cleanupKey) failedWorkerCleanupKeys.push(cleanupKey);
            const activeEntry = activeWorkerFibers.get(invocation.id);
            const persistedMeta = index.workerInvocationMetaById?.[invocation.id];
            const cancelEntry = buildPendingRoomCancellation({
              invocation,
              reason: "room_deleted",
              createdAt: nowIso,
              triggerAuthorKind: persistedMeta?.triggerAuthorKind ?? activeEntry?.triggerAuthorKind,
              triggerAuthorId: persistedMeta?.triggerMemberId ?? activeEntry?.triggerAuthorId,
            });
            if (cancelEntry) failedWorkerCancellations.push(cancelEntry);
            return {
              ...invocation,
              status: "failed" as const,
              errorCode: "revoked" as const,
              updatedAt: nowIso,
            };
          }
          if (invocation.targetKind === "worker" && revokedWorkerInvocationIds.has(invocation.id)) {
            failedInvocationIds.add(invocation.id);
            const cleanupKey = workerCleanupKeyOf(invocation);
            if (cleanupKey) failedWorkerCleanupKeys.push(cleanupKey);
            const cancelEntry = buildPendingRoomCancellation({
              invocation,
              reason: "member_removed",
              createdAt: nowIso,
              triggerAuthorKind: "member",
              triggerAuthorId: memberId,
            });
            if (cancelEntry) failedWorkerCancellations.push(cancelEntry);
            const failedInvocation: PavraFamilyInvocation = {
              ...invocation,
              status: "failed",
              errorCode: "revoked",
              updatedAt: nowIso,
            };
            const targetRoom = remainingRoomById.get(invocation.roomId);
            if (targetRoom) {
              notifications.push({
                kind: "invocation",
                targets: new Set(targetRoom.participantIds),
                invocation: failedInvocation,
              });
            }
            return failedInvocation;
          }
          return invocation;
        });

        const nextPendingCleanupKeys =
          failedWorkerCleanupKeys.length > 0
            ? appendPendingSilentReturnCleanupKeys(
                index.pendingSilentReturnCleanupKeys,
                failedWorkerCleanupKeys,
              )
            : index.pendingSilentReturnCleanupKeys;
        const nextPendingRoomCancellations =
          failedWorkerCancellations.length > 0
            ? appendPendingRoomCancellations(
                index.pendingRoomCancellations,
                failedWorkerCancellations,
              )
            : index.pendingRoomCancellations;
        const {
          pendingSilentReturnCleanupKeys: _oldPending,
          pendingRoomCancellations: _oldCancels,
          ...indexRest
        } = index;
        yield* writeIndex(network.id, {
          ...indexRest,
          rooms: nextRooms,
          readCursors: nextReadCursors,
          directPavraRoomByMember: nextDirectMap,
          dmRoomByPair: nextDmMap,
          invocations: nextInvocations,
          ...(nextPendingCleanupKeys !== undefined && nextPendingCleanupKeys.length > 0
            ? { pendingSilentReturnCleanupKeys: nextPendingCleanupKeys }
            : {}),
          ...(nextPendingRoomCancellations !== undefined && nextPendingRoomCancellations.length > 0
            ? { pendingRoomCancellations: nextPendingRoomCancellations }
            : {}),
        });
      }),
    ).pipe(Effect.ignore);

    const deletedRoomSet = new Set<string>(roomsToDelete);
    yield* interruptWorkerFibers(
      network.id,
      (entry) =>
        deletedRoomSet.has(entry.roomId) ||
        entry.triggerAuthorId === memberId ||
        (entry.invocationId !== undefined && failedInvocationIds.has(entry.invocationId)),
    );
    yield* flushPendingSilentReturnCleanupKeys(network.id, failedWorkerCleanupKeys);
    for (const roomId of roomsToDelete) {
      yield* deleteRoomStorage(roomId);
    }
    for (const item of notifications) {
      if (item.kind === "upsert") {
        broadcastRoomUpsert(item.targets, item.room);
      } else if (item.kind === "invocation") {
        broadcastRoomEvent(item.targets, {
          type: "invocation.updated",
          invocation: item.invocation,
        });
      } else {
        broadcastRoomEvent(item.targets, { type: "room.removed", roomId: item.roomId });
      }
    }
    broadcastDirectory(directory);
  });

  // Subscribe to PavraFamily revocations & directory changes in the service scope.
  const revocationSubscription = yield* PubSub.subscribe(pavraFamily.revocations);
  yield* Stream.fromSubscription(revocationSubscription).pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        handleHubRevocation(event);
        if (event.memberRemoved) {
          yield* cleanupRemovedMember(event.memberId);
        }
      }),
    ),
    Effect.forkIn(serviceScope),
  );

  const directorySubscription = yield* PubSub.subscribe(pavraFamily.directoryChanges);
  yield* Stream.fromSubscription(directorySubscription).pipe(
    Stream.runForEach(() =>
      Effect.gen(function* () {
        if (assistant.network?.role !== "coordinator") return;
        const members = yield* pavraFamily
          .listActiveMembers()
          .pipe(Effect.orElseSucceed(() => null));
        if (!members) return;
        broadcastDirectory(projectDirectory(members));
      }),
    ),
    Effect.forkIn(serviceScope),
  );

  const dispatchPavraReply = Effect.fn("PavraFamilyChat.dispatchPavraReply")(function* (input: {
    readonly coordinatorId: string;
    readonly roomId: PavraFamilyRoomId;
    readonly invocationId: string;
    readonly triggerMessage: PavraFamilyMessage;
  }) {
    yield* aiSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const startNowIso = DateTime.formatIso(yield* DateTime.now);
        const pavraDisplayName = yield* resolveAssistantDisplayName();
        const activeMembersAtStart = yield* pavraFamily
          .listActiveMembers()
          .pipe(Effect.orElseSucceed(() => null));
        if (!activeMembersAtStart) return;
        const activeMemberIdsAtStart = new Set(activeMembersAtStart.map((m) => m.id));
        const directoryAtStart = projectDirectory(activeMembersAtStart);

        // Transition queued -> running and snapshot isolated context under lock.
        const prepared = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(input.coordinatorId);
            const room = index.rooms.find((entry) => entry.id === input.roomId);
            const existingInvocation = index.invocations.find(
              (entry) => entry.id === input.invocationId,
            );
            if (!existingInvocation || existingInvocation.status !== "queued") {
              return { kind: "skip" as const };
            }
            const eligible =
              room !== undefined &&
              !room.readOnly &&
              (room.kind === "direct-pavra"
                ? room.participantIds.length === 1 &&
                  activeMemberIdsAtStart.has(room.participantIds[0]!)
                : (room.kind === "group" || room.kind === "topic") &&
                  room.participantIds.includes("owner") &&
                  room.assistantEnabled);
            if (!eligible) {
              const errorCode: PavraFamilyErrorCode =
                room?.kind === "direct-pavra" ? "revoked" : "denied";
              const failedInvocation: PavraFamilyInvocation = {
                ...existingInvocation,
                status: "failed",
                replyMessageId: null,
                errorCode,
                updatedAt: startNowIso,
              };
              yield* writeIndex(input.coordinatorId, {
                ...index,
                invocations: index.invocations.map((entry) =>
                  entry.id === input.invocationId ? failedInvocation : entry,
                ),
              });
              return {
                kind: "ineligible" as const,
                invocation: failedInvocation,
                targets: room ? new Set<PavraFamilyHumanActorId>(room.participantIds) : null,
              };
            }

            const runningInvocation: PavraFamilyInvocation = {
              ...existingInvocation,
              status: "running",
              updatedAt: startNowIso,
            };
            const roomData = yield* readRoomData(input.coordinatorId, input.roomId);
            yield* writeIndex(input.coordinatorId, {
              ...index,
              invocations: index.invocations.map((entry) =>
                entry.id === input.invocationId ? runningInvocation : entry,
              ),
            });
            const directoryMap = new Map(directoryAtStart.map((entry) => [entry.id, entry]));
            const participants = room.participantIds.flatMap((id) => {
              const entry = directoryMap.get(id);
              return entry ? [{ kind: entry.kind, name: entry.name }] : [];
            });
            const hasFamilyMembersAtStart = room.participantIds.some((id) => id !== "owner");
            const context: PavraFamilyResponder.PavraFamilyReplyContext = {
              roomId: room.id,
              roomKind: room.kind,
              roomTitle: room.title,
              pavraDisplayName,
              participants,
              origin: room.origin,
              recentMessages: roomData.messages.slice(-24).map((msg) => ({
                authorKind: msg.author.kind,
                authorName: msg.author.name,
                text: hasFamilyMembersAtStart
                  ? msg.author.kind === "worker" || msg.author.kind === "pavra"
                    ? isCanonicalMemberSafeMessage(roomData, msg)
                      ? (sanitizeAndRedactFamilyWorkerReply(msg.text) ?? "[redacted]")
                      : (sanitizeAndRedactHistoricalFamilyAssistantReply(msg.text) ?? "[redacted]")
                    : msg.text
                  : msg.author.kind === "pavra" || msg.author.kind === "worker"
                    ? (roomData.ownerMessageTexts?.[msg.id] ?? msg.text)
                    : msg.text,
                createdAt: msg.createdAt,
              })),
              triggerMessage: {
                authorKind: input.triggerMessage.author.kind === "owner" ? "owner" : "member",
                authorName: input.triggerMessage.author.name,
                text: input.triggerMessage.text,
                createdAt: input.triggerMessage.createdAt,
              },
            };
            return {
              kind: "run" as const,
              invocation: runningInvocation,
              targets: new Set<PavraFamilyHumanActorId>(room.participantIds),
              context,
            };
          }),
        ).pipe(Effect.orElseSucceed(() => ({ kind: "skip" as const })));

        if (prepared.kind === "skip") return;
        if (prepared.kind === "ineligible") {
          if (prepared.targets) {
            broadcastRoomEvent(prepared.targets, {
              type: "invocation.updated",
              invocation: prepared.invocation,
            });
          }
          return;
        }

        broadcastRoomEvent(prepared.targets, {
          type: "invocation.updated",
          invocation: prepared.invocation,
        });

        // Execute isolated model generation completely outside the store lock, preserving the
        // pre-sanitized raw text so privacy-filter boundaries are never destroyed before redaction.
        const generationResult = yield* (
          responder.generateReplyWithRaw
            ? responder.generateReplyWithRaw(prepared.context)
            : responder
                .generateReply(prepared.context)
                .pipe(Effect.map((text) => ({ text, rawText: text })))
        ).pipe(Effect.result);

        const finishNowIso = DateTime.formatIso(yield* DateTime.now);
        const activeMembersAtFinish = yield* pavraFamily
          .listActiveMembers()
          .pipe(Effect.orElseSucceed(() => null));
        const activeMemberIdsAtFinish = new Set(
          (activeMembersAtFinish ?? []).map((member) => member.id),
        );

        // Fix 5: Fail-closed re-verification under store lock before persisting or broadcasting.
        const settled = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(input.coordinatorId);
            const room = index.rooms.find((entry) => entry.id === input.roomId);
            const currentInvocation = index.invocations.find(
              (entry) => entry.id === input.invocationId,
            );
            if (!currentInvocation || currentInvocation.status !== "running") {
              return null;
            }
            const stillEligible =
              activeMembersAtFinish !== null &&
              room !== undefined &&
              !room.readOnly &&
              (room.kind === "direct-pavra"
                ? room.participantIds.length === 1 &&
                  activeMemberIdsAtFinish.has(room.participantIds[0]!)
                : (room.kind === "group" || room.kind === "topic") &&
                  room.participantIds.includes("owner") &&
                  room.assistantEnabled);

            if (!stillEligible) {
              const errorCode: PavraFamilyErrorCode =
                room === undefined || room.kind === "direct-pavra" ? "revoked" : "denied";
              const failedInvocation: PavraFamilyInvocation = {
                ...currentInvocation,
                status: "failed",
                replyMessageId: null,
                errorCode,
                updatedAt: finishNowIso,
              };
              yield* writeIndex(input.coordinatorId, {
                ...index,
                invocations: index.invocations.map((entry) =>
                  entry.id === input.invocationId ? failedInvocation : entry,
                ),
              });
              return {
                kind: "failed" as const,
                invocation: failedInvocation,
                targets: room ? new Set<PavraFamilyHumanActorId>(room.participantIds) : null,
              };
            }

            const hasFamilyMembers = room.participantIds.some((id) => id !== "owner");
            const rawReplyText =
              generationResult._tag === "Success" ? generationResult.success.rawText : null;
            const rawOwnerReply =
              rawReplyText !== null ? sanitizeFamilyMessageText(rawReplyText) : null;
            const memberSafeReply =
              rawReplyText !== null ? sanitizeAndRedactFamilyWorkerReply(rawReplyText) : null;
            const effectiveReply = hasFamilyMembers ? memberSafeReply : rawOwnerReply;
            if (generationResult._tag === "Failure" || effectiveReply === null) {
              const errorCode: PavraFamilyErrorCode =
                generationResult._tag === "Failure" ? generationResult.failure.code : "unavailable";
              const failedInvocation: PavraFamilyInvocation = {
                ...currentInvocation,
                status: "failed",
                replyMessageId: null,
                errorCode,
                updatedAt: finishNowIso,
              };
              yield* writeIndex(input.coordinatorId, {
                ...index,
                invocations: index.invocations.map((entry) =>
                  entry.id === input.invocationId ? failedInvocation : entry,
                ),
              });
              return {
                kind: "failed" as const,
                invocation: failedInvocation,
                targets: new Set<PavraFamilyHumanActorId>(room.participantIds),
              };
            }

            // Persist unconditionally member-safe text into `<roomId>.json` and keep any
            // owner-only unredacted original in `<roomId>.workers.json` (`ownerMessageTexts`).
            const persistedMemberSafeText =
              sanitizeAndRedactFamilyWorkerReply(memberSafeReply ?? "[redacted]") ?? "[redacted]";
            const roomData = yield* readRoomDataForMutation(input.coordinatorId, input.roomId);
            const replyMessageId = yield* generateUuid();
            const persistedReplyMessage: PavraFamilyMessage = {
              id: replyMessageId,
              roomId: room.id,
              seq: roomData.nextSeq,
              clientMessageId: null,
              author: {
                kind: "pavra",
                id: "pavra",
                name: pavraDisplayName,
                avatar: null,
              },
              text: persistedMemberSafeText,
              // Non-human messages always carry empty mentions (zero recursion).
              mentions: [],
              replyToMessageId: input.triggerMessage.id,
              invocationId: currentInvocation.id,
              createdAt: finishNowIso,
            };
            const completedInvocation: PavraFamilyInvocation = {
              ...currentInvocation,
              status: "completed",
              replyMessageId,
              errorCode: null,
              updatedAt: finishNowIso,
            };
            const nextInvocations = index.invocations.map((entry) =>
              entry.id === input.invocationId ? completedInvocation : entry,
            );
            const activeIds = new Set<string>();
            for (const inv of nextInvocations) {
              if (inv.roomId === room.id && (inv.status === "queued" || inv.status === "running")) {
                activeIds.add(inv.triggerMessageId);
              }
            }
            const nextOwnerMessageTexts =
              !hasFamilyMembers && effectiveReply !== persistedMemberSafeText
                ? {
                    ...roomData.ownerMessageTexts,
                    [replyMessageId]: effectiveReply,
                  }
                : roomData.ownerMessageTexts;
            const nextCanonicalDigests = {
              ...roomData.canonicalMemberSafeMessageDigests,
              [replyMessageId]: canonicalContentDigest(persistedMemberSafeText),
            };
            yield* writeRoomData(
              input.coordinatorId,
              {
                ...roomData,
                nextSeq: roomData.nextSeq + 1,
                messages: [...roomData.messages, persistedReplyMessage],
                ...(nextOwnerMessageTexts !== undefined
                  ? { ownerMessageTexts: nextOwnerMessageTexts }
                  : {}),
                canonicalMemberSafeMessageDigests: nextCanonicalDigests,
              },
              activeIds,
            );
            const memberSafePreview = formatMessagePreview(persistedMemberSafeText);
            const ownerPreview = !hasFamilyMembers ? formatMessagePreview(effectiveReply) : null;
            const { ownerLastMessagePreview: _oldOwnerPreview, ...roomRest } = room;
            const updatedRoom: StoredFamilyChatRoom = {
              ...roomRest,
              lastSeq: persistedReplyMessage.seq,
              lastActivityAt: finishNowIso,
              lastMessagePreview: memberSafePreview,
              ...(memberSafePreview !== null ? { hasCanonicalPreview: true } : {}),
              ...(ownerPreview !== null && ownerPreview !== memberSafePreview
                ? { ownerLastMessagePreview: ownerPreview }
                : {}),
            };
            yield* writeIndex(input.coordinatorId, {
              ...index,
              rooms: index.rooms.map((entry) => (entry.id === room.id ? updatedRoom : entry)),
              invocations: nextInvocations,
            });
            const broadcastMessage: PavraFamilyMessage =
              !hasFamilyMembers && effectiveReply !== persistedMemberSafeText
                ? { ...persistedReplyMessage, text: effectiveReply }
                : persistedReplyMessage;
            return {
              kind: "completed" as const,
              message: broadcastMessage,
              invocation: completedInvocation,
              room: updatedRoom,
              targets: new Set<PavraFamilyHumanActorId>(room.participantIds),
            };
          }),
        ).pipe(Effect.orElseSucceed(() => null));

        if (!settled) return;
        if (settled.kind === "failed") {
          if (settled.targets) {
            broadcastRoomEvent(settled.targets, {
              type: "invocation.updated",
              invocation: settled.invocation,
            });
          }
          return;
        }
        broadcastRoomEvent(settled.targets, {
          type: "message.created",
          message: settled.message,
          invocation: settled.invocation,
        });
        broadcastRoomEvent(settled.targets, {
          type: "invocation.updated",
          invocation: settled.invocation,
        });
        broadcastRoomUpsert(settled.targets, settled.room);
      }),
    );
  });

  const dispatchWorkerReply = Effect.fn("PavraFamilyChat.dispatchWorkerReply")(function* (input: {
    readonly coordinatorId: string;
    readonly roomId: PavraFamilyRoomId;
    readonly invocationId: string;
    readonly workerId: string;
    readonly triggerMessage: PavraFamilyMessage;
  }) {
    if (!workerBridge) return;
    // Dedicated semaphore keeps long-running coding worker turns from blocking `@Pavra` chats.
    yield* workerSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const startNowIso = DateTime.formatIso(yield* DateTime.now);
        const activeMembersAtStart = yield* pavraFamily
          .listActiveMembers()
          .pipe(Effect.orElseSucceed(() => null));
        if (!activeMembersAtStart) return;
        const activeMemberIdsAtStart = new Set(activeMembersAtStart.map((m) => m.id));
        const directoryAtStart = projectDirectory(activeMembersAtStart);
        const triggerAuthorKind = input.triggerMessage.author.kind;
        const triggerAuthorId = input.triggerMessage.author.id;

        // Transition queued -> running and snapshot strictly post-join messages under store lock.
        const prepared = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(input.coordinatorId);
            const room = index.rooms.find((entry) => entry.id === input.roomId);
            const existingInvocation = index.invocations.find(
              (entry) => entry.id === input.invocationId,
            );
            if (
              !existingInvocation ||
              existingInvocation.status !== "queued" ||
              existingInvocation.targetKind !== "worker"
            ) {
              return { kind: "skip" as const };
            }
            const worker = (room?.workers ?? []).find((entry) => entry.workerId === input.workerId);
            const isHumanTrigger = triggerAuthorKind === "owner" || triggerAuthorKind === "member";
            const triggerAuthorized =
              isHumanTrigger &&
              (triggerAuthorKind === "owner" ||
                (activeMemberIdsAtStart.has(triggerAuthorId) &&
                  room !== undefined &&
                  room.participantIds.includes(triggerAuthorId) &&
                  worker?.allowMemberMentions === true));
            const eligible =
              room !== undefined &&
              !room.readOnly &&
              (room.kind === "group" || room.kind === "topic") &&
              room.participantIds.includes("owner") &&
              worker !== undefined &&
              triggerAuthorized;
            if (!eligible) {
              const failedInvocation: PavraFamilyInvocation = {
                ...existingInvocation,
                status: "failed",
                replyMessageId: null,
                errorCode: "denied",
                updatedAt: startNowIso,
              };
              const cleanupKey = workerCleanupKeyOf(failedInvocation);
              const nextPendingCleanupKeys = cleanupKey
                ? appendPendingSilentReturnCleanupKeys(index.pendingSilentReturnCleanupKeys, [
                    cleanupKey,
                  ])
                : index.pendingSilentReturnCleanupKeys;
              const { pendingSilentReturnCleanupKeys: _oldPending, ...indexRest } = index;
              yield* writeIndex(input.coordinatorId, {
                ...indexRest,
                invocations: index.invocations.map((entry) =>
                  entry.id === input.invocationId ? failedInvocation : entry,
                ),
                ...(nextPendingCleanupKeys !== undefined && nextPendingCleanupKeys.length > 0
                  ? { pendingSilentReturnCleanupKeys: nextPendingCleanupKeys }
                  : {}),
              });
              return {
                kind: "ineligible" as const,
                invocation: failedInvocation,
                cleanupKeys: cleanupKey ? [cleanupKey] : [],
                targets: room ? new Set<PavraFamilyHumanActorId>(room.participantIds) : null,
              };
            }

            const runningInvocation: PavraFamilyInvocation = {
              ...existingInvocation,
              status: "running",
              updatedAt: startNowIso,
            };
            const roomData = yield* readRoomData(input.coordinatorId, input.roomId);
            yield* writeIndex(input.coordinatorId, {
              ...index,
              invocations: index.invocations.map((entry) =>
                entry.id === input.invocationId ? runningInvocation : entry,
              ),
            });
            const directoryMap = new Map(directoryAtStart.map((entry) => [entry.id, entry]));
            const participants: Array<{
              readonly kind: "owner" | "member" | "worker";
              readonly name: string;
            }> = [
              ...room.participantIds.flatMap((id) => {
                const entry = directoryMap.get(id);
                return entry ? [{ kind: entry.kind, name: entry.name }] : [];
              }),
              ...(room.workers ?? []).map((attached) => ({
                kind: "worker" as const,
                name: attached.workerName,
              })),
            ];
            // Strict post-join history boundary: NEVER include messages with seq <= worker.joinedAfterSeq.
            const hasFamilyMembersAtStart = room.participantIds.some((id) => id !== "owner");
            const postJoinMessages = roomData.messages
              .filter(
                (msg) => msg.seq > worker.joinedAfterSeq && msg.id !== input.triggerMessage.id,
              )
              .slice(-24)
              .map((msg) => ({
                seq: msg.seq,
                authorKind: msg.author.kind,
                authorName: msg.author.name,
                text: hasFamilyMembersAtStart
                  ? msg.author.kind === "worker" || msg.author.kind === "pavra"
                    ? isCanonicalMemberSafeMessage(roomData, msg)
                      ? (sanitizeAndRedactFamilyWorkerReply(msg.text) ?? "[redacted]")
                      : (sanitizeAndRedactHistoricalFamilyAssistantReply(msg.text) ?? "[redacted]")
                    : msg.text
                  : msg.author.kind === "pavra" || msg.author.kind === "worker"
                    ? (roomData.ownerMessageTexts?.[msg.id] ?? msg.text)
                    : msg.text,
                createdAt: msg.createdAt,
              }));
            const triggerKind: "owner" | "member" =
              triggerAuthorKind === "owner" ? "owner" : "member";
            const promptContext: PavraFamilyResponder.PavraFamilyWorkerPromptContext = {
              roomId: room.id,
              roomKind: room.kind,
              roomTitle: room.title,
              workerName: worker.workerName,
              participants,
              postJoinMessages,
              triggerMessage: {
                seq: input.triggerMessage.seq,
                authorKind: triggerKind,
                authorName: input.triggerMessage.author.name,
                text: input.triggerMessage.text,
                createdAt: input.triggerMessage.createdAt,
              },
            };
            return {
              kind: "run" as const,
              invocation: runningInvocation,
              worker,
              roomTitle: room.title,
              triggerKind,
              targets: new Set<PavraFamilyHumanActorId>(room.participantIds),
              promptContext,
            };
          }),
        ).pipe(Effect.orElseSucceed(() => ({ kind: "skip" as const })));

        if (prepared.kind === "skip") return;
        if (prepared.kind === "ineligible") {
          yield* flushPendingSilentReturnCleanupKeys(input.coordinatorId, prepared.cleanupKeys);
          if (prepared.targets) {
            broadcastRoomEvent(prepared.targets, {
              type: "invocation.updated",
              invocation: prepared.invocation,
            });
          }
          return;
        }

        broadcastRoomEvent(prepared.targets, {
          type: "invocation.updated",
          invocation: prepared.invocation,
        });

        // Execute worker follow-up completely outside the store lock.
        const workerRequestId = `family-room-${input.invocationId}`;
        const cancelKey = pendingCancelEntryKey({
          workerId: prepared.worker.workerId,
          requestId: workerRequestId,
        });
        let memberTimeoutUnconfirmed = false;
        const generationResult = yield* workerBridge
          .invokeRoomWorker({
            workerId: prepared.worker.workerId,
            requestId: workerRequestId,
            prompt: PavraFamilyResponder.buildRoomWorkerPrompt(prepared.promptContext),
            buildPromptForBudget: (maxPromptChars) =>
              PavraFamilyResponder.buildRoomWorkerPrompt(prepared.promptContext, {
                maxPromptChars,
              }),
            roomTrigger: {
              authorKind: prepared.triggerKind,
              roomTitle: prepared.roomTitle,
            },
            ...(prepared.triggerKind === "member"
              ? {
                  onTimedOut: (cancelResult) => {
                    if (!cancelResult.confirmedTerminal) {
                      memberTimeoutUnconfirmed = true;
                    }
                  },
                  onSettled: () => {
                    settledPendingCancelKeys.add(cancelKey);
                  },
                }
              : {}),
          })
          .pipe(Effect.result);

        const finishNowIso = DateTime.formatIso(yield* DateTime.now);
        const activeMembersAtFinish = yield* pavraFamily
          .listActiveMembers()
          .pipe(Effect.orElseSucceed(() => null));
        const activeMemberIdsAtFinish = new Set(
          (activeMembersAtFinish ?? []).map((member) => member.id),
        );

        // Fail-closed re-verification under store lock before persisting or broadcasting.
        const settled = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(input.coordinatorId);
            const room = index.rooms.find((entry) => entry.id === input.roomId);
            const currentInvocation = index.invocations.find(
              (entry) => entry.id === input.invocationId,
            );
            if (!currentInvocation || currentInvocation.status !== "running") {
              return null;
            }
            const worker = (room?.workers ?? []).find((entry) => entry.workerId === input.workerId);
            const triggerStillAuthorized =
              triggerAuthorKind === "owner" ||
              (triggerAuthorKind === "member" &&
                activeMembersAtFinish !== null &&
                activeMemberIdsAtFinish.has(triggerAuthorId) &&
                room !== undefined &&
                room.participantIds.includes(triggerAuthorId) &&
                worker?.allowMemberMentions === true);
            const stillEligible =
              activeMembersAtFinish !== null &&
              room !== undefined &&
              !room.readOnly &&
              (room.kind === "group" || room.kind === "topic") &&
              room.participantIds.includes("owner") &&
              worker !== undefined &&
              triggerStillAuthorized;

            if (!stillEligible) {
              const failedInvocation: PavraFamilyInvocation = {
                ...currentInvocation,
                status: "failed",
                replyMessageId: null,
                errorCode: "denied",
                updatedAt: finishNowIso,
              };
              const cleanupKey: StoredPendingSilentReturnCleanupKey = {
                workerId: input.workerId,
                requestId: workerRequestId,
              };
              const nextPendingCleanupKeys = appendPendingSilentReturnCleanupKeys(
                index.pendingSilentReturnCleanupKeys,
                [cleanupKey],
              );
              const pendingCancel =
                memberTimeoutUnconfirmed && !settledPendingCancelKeys.has(cancelKey)
                  ? buildPendingRoomCancellation({
                      invocation: failedInvocation,
                      reason: "member_timeout",
                      createdAt: finishNowIso,
                      triggerAuthorKind: "member",
                      triggerAuthorId,
                    })
                  : null;
              const nextPendingCancels =
                pendingCancel !== null
                  ? appendPendingRoomCancellations(index.pendingRoomCancellations, [pendingCancel])
                  : index.pendingRoomCancellations;
              const {
                pendingSilentReturnCleanupKeys: _oldPending,
                pendingRoomCancellations: _oldCancels,
                ...indexRest
              } = index;
              yield* writeIndex(input.coordinatorId, {
                ...indexRest,
                invocations: index.invocations.map((entry) =>
                  entry.id === input.invocationId ? failedInvocation : entry,
                ),
                pendingSilentReturnCleanupKeys: nextPendingCleanupKeys,
                ...(nextPendingCancels !== undefined && nextPendingCancels.length > 0
                  ? { pendingRoomCancellations: nextPendingCancels }
                  : {}),
              });
              return {
                kind: "failed" as const,
                invocation: failedInvocation,
                cleanupKeys: [cleanupKey] as readonly StoredPendingSilentReturnCleanupKey[],
                targets: room ? new Set<PavraFamilyHumanActorId>(room.participantIds) : null,
              };
            }

            const hasFamilyMembers = room.participantIds.some((id) => id !== "owner");
            const rawReplyText =
              generationResult._tag === "Success" ? generationResult.success : null;
            const rawOwnerReply =
              rawReplyText !== null ? sanitizeFamilyMessageText(rawReplyText) : null;
            const memberSafeReply =
              rawReplyText !== null ? sanitizeAndRedactFamilyWorkerReply(rawReplyText) : null;
            const effectiveReply = hasFamilyMembers ? memberSafeReply : rawOwnerReply;
            if (generationResult._tag === "Failure" || effectiveReply === null) {
              const errorCode: PavraFamilyErrorCode =
                generationResult._tag === "Failure" ? generationResult.failure.code : "unavailable";
              const failedInvocation: PavraFamilyInvocation = {
                ...currentInvocation,
                status: "failed",
                replyMessageId: null,
                errorCode,
                updatedAt: finishNowIso,
              };
              const cleanupKey: StoredPendingSilentReturnCleanupKey = {
                workerId: input.workerId,
                requestId: workerRequestId,
              };
              const nextPendingCleanupKeys = appendPendingSilentReturnCleanupKeys(
                index.pendingSilentReturnCleanupKeys,
                [cleanupKey],
              );
              const pendingCancel =
                memberTimeoutUnconfirmed && !settledPendingCancelKeys.has(cancelKey)
                  ? buildPendingRoomCancellation({
                      invocation: failedInvocation,
                      reason: "member_timeout",
                      createdAt: finishNowIso,
                      triggerAuthorKind: "member",
                      triggerAuthorId,
                    })
                  : null;
              const nextPendingCancels =
                pendingCancel !== null
                  ? appendPendingRoomCancellations(index.pendingRoomCancellations, [pendingCancel])
                  : index.pendingRoomCancellations;
              const {
                pendingSilentReturnCleanupKeys: _oldPending,
                pendingRoomCancellations: _oldCancels,
                ...indexRest
              } = index;
              yield* writeIndex(input.coordinatorId, {
                ...indexRest,
                invocations: index.invocations.map((entry) =>
                  entry.id === input.invocationId ? failedInvocation : entry,
                ),
                pendingSilentReturnCleanupKeys: nextPendingCleanupKeys,
                ...(nextPendingCancels !== undefined && nextPendingCancels.length > 0
                  ? { pendingRoomCancellations: nextPendingCancels }
                  : {}),
              });
              return {
                kind: "failed" as const,
                invocation: failedInvocation,
                cleanupKeys: [cleanupKey] as readonly StoredPendingSilentReturnCleanupKey[],
                targets: new Set<PavraFamilyHumanActorId>(room.participantIds),
              };
            }

            // Persist canonical member-safe text into `<roomId>.workers.json` `workerMessages` and
            // keep any owner-only unredacted original in `ownerMessageTexts` (derived independently
            // from the raw reply BEFORE zero-width sanitization).
            const persistedMemberSafeText =
              sanitizeAndRedactFamilyWorkerReply(memberSafeReply ?? "[redacted]") ?? "[redacted]";
            const roomData = yield* readRoomDataForMutation(input.coordinatorId, input.roomId);
            const replyMessageId = yield* generateUuid();
            const persistedReplyMessage: PavraFamilyMessage = {
              id: replyMessageId,
              roomId: room.id,
              seq: roomData.nextSeq,
              clientMessageId: null,
              author: {
                kind: "worker",
                id: worker.workerId,
                name: worker.workerName,
                avatar: null,
                ...(worker.machineName !== undefined ? { machineName: worker.machineName } : {}),
              },
              text: persistedMemberSafeText,
              // Non-human worker messages ALWAYS carry empty mentions (zero recursive loops).
              mentions: [],
              replyToMessageId: input.triggerMessage.id,
              invocationId: currentInvocation.id,
              createdAt: finishNowIso,
            };
            const completedInvocation: PavraFamilyInvocation = {
              ...currentInvocation,
              status: "completed",
              replyMessageId,
              errorCode: null,
              updatedAt: finishNowIso,
            };
            const nextInvocations = index.invocations.map((entry) =>
              entry.id === input.invocationId ? completedInvocation : entry,
            );
            const activeIds = new Set<string>();
            for (const inv of nextInvocations) {
              if (inv.roomId === room.id && (inv.status === "queued" || inv.status === "running")) {
                activeIds.add(inv.triggerMessageId);
              }
            }
            const nextOwnerMessageTexts =
              !hasFamilyMembers && effectiveReply !== persistedMemberSafeText
                ? {
                    ...roomData.ownerMessageTexts,
                    [replyMessageId]: effectiveReply,
                  }
                : roomData.ownerMessageTexts;
            const nextCanonicalDigests = {
              ...roomData.canonicalMemberSafeMessageDigests,
              [replyMessageId]: canonicalContentDigest(persistedMemberSafeText),
            };
            yield* writeRoomData(
              input.coordinatorId,
              {
                ...roomData,
                nextSeq: roomData.nextSeq + 1,
                messages: [...roomData.messages, persistedReplyMessage],
                ...(nextOwnerMessageTexts !== undefined
                  ? { ownerMessageTexts: nextOwnerMessageTexts }
                  : {}),
                canonicalMemberSafeMessageDigests: nextCanonicalDigests,
              },
              activeIds,
            );
            const memberSafePreview = formatMessagePreview(persistedMemberSafeText);
            const ownerPreview = !hasFamilyMembers ? formatMessagePreview(effectiveReply) : null;
            const { ownerLastMessagePreview: _oldOwnerPreview, ...roomRest } = room;
            const updatedRoom: StoredFamilyChatRoom = {
              ...roomRest,
              lastSeq: persistedReplyMessage.seq,
              lastActivityAt: finishNowIso,
              lastMessagePreview: memberSafePreview,
              ...(memberSafePreview !== null ? { hasCanonicalPreview: true } : {}),
              ...(ownerPreview !== null && ownerPreview !== memberSafePreview
                ? { ownerLastMessagePreview: ownerPreview }
                : {}),
            };
            // Atomically record `{ workerId, requestId, roomId, replyMessageId, replySeq }` in
            // `pendingAckRoomDeliveries` in the same `writeIndex` write so verification can prove
            // visibility, room deletion, or exact-seq retention ageing even if the owner leaves!
            const ackEntry: StoredPendingAckRoomDelivery = {
              workerId: input.workerId,
              requestId: workerRequestId,
              roomId: room.id,
              replyMessageId: persistedReplyMessage.id,
              replySeq: persistedReplyMessage.seq,
            };
            const nextPendingAckDeliveries = appendPendingAckRoomDeliveries(
              index.pendingAckRoomDeliveries,
              [ackEntry],
            );
            const { pendingAckRoomDeliveries: _oldAcks, ...indexRest } = index;
            yield* writeIndex(input.coordinatorId, {
              ...indexRest,
              rooms: index.rooms.map((entry) => (entry.id === room.id ? updatedRoom : entry)),
              invocations: nextInvocations,
              pendingAckRoomDeliveries: nextPendingAckDeliveries,
            });
            const broadcastMessage: PavraFamilyMessage =
              !hasFamilyMembers && effectiveReply !== persistedMemberSafeText
                ? { ...persistedReplyMessage, text: effectiveReply }
                : persistedReplyMessage;
            return {
              kind: "completed" as const,
              message: broadcastMessage,
              invocation: completedInvocation,
              room: updatedRoom,
              ackEntry,
              targets: new Set<PavraFamilyHumanActorId>(room.participantIds),
            };
          }),
        ).pipe(Effect.orElseSucceed(() => null));

        if (!settled) {
          // Register retryable fallback barrier, then recover persisted reply or transition
          // running invocation to `failed` + durable cleanup/cancel; hold barrier if write fails.
          const fallbackSendKey = taskKey("direct-send", input.workerId, workerRequestId);
          const fallbackErrorCode: PavraFamilyErrorCode =
            generationResult._tag === "Failure" ? generationResult.failure.code : "unavailable";
          const fallbackEntry: PendingUnpersistedFallback = {
            coordinatorId: input.coordinatorId,
            roomId: input.roomId,
            invocationId: input.invocationId,
            workerId: input.workerId,
            requestId: workerRequestId,
            sendKey: fallbackSendKey,
            needsCancellation: memberTimeoutUnconfirmed && !settledPendingCancelKeys.has(cancelKey),
            triggerAuthorKind: triggerAuthorKind === "owner" ? "owner" : "member",
            triggerAuthorId,
            errorCode: fallbackErrorCode,
            finishedAt: finishNowIso,
          };
          pendingUnpersistedFallbacks.set(fallbackSendKey, fallbackEntry);
          yield* persistSettlementFallback(fallbackEntry, { flushAfter: true });
          return;
        }
        if (settled.kind === "failed") {
          // Room reply was not persisted (e.g., revoked permission or worker removed): flush the
          // durably recorded `pendingSilentReturnCleanupKeys` without acknowledging (holding back
          // any key with an active `pendingRoomCancellation` until `confirmedTerminal: true`).
          yield* flushPendingSilentReturnCleanupKeys(input.coordinatorId, settled.cleanupKeys);
          if (settled.targets) {
            broadcastRoomEvent(settled.targets, {
              type: "invocation.updated",
              invocation: settled.invocation,
            });
          }
          return;
        }
        // Only retire `pendingAckRoomDeliveries` AFTER `acknowledgeRoomWorkerDelivery` succeeds!
        // Any transient failure keeps the entry durable for startup & periodic tick retries.
        yield* replayPendingDeliveryAcks(input.coordinatorId, [settled.ackEntry]);
        broadcastRoomEvent(settled.targets, {
          type: "message.created",
          message: settled.message,
          invocation: settled.invocation,
        });
        broadcastRoomEvent(settled.targets, {
          type: "invocation.updated",
          invocation: settled.invocation,
        });
        broadcastRoomUpsert(settled.targets, settled.room);
      }),
    );
  });

  // Shared command execution for both member and owner commands, stamping identity server-side.
  const executeSharedCommand = Effect.fn("PavraFamilyChat.executeSharedCommand")(function* (
    caller:
      | { readonly kind: "owner"; readonly actorId: "owner"; readonly rateKey: "owner" }
      | {
          readonly kind: "member";
          readonly actorId: string;
          readonly deviceId: string;
          readonly rateKey: string;
        },
    command: PavraFamilyChatMemberCommand,
    supportsWorkers: boolean,
    responseEnvelopeOverheadBytes = 0,
  ): Effect.fn.Return<PavraFamilyChatMemberResult, PavraFamilyFailure> {
    const network = yield* requireCoordinator();
    const members = yield* pavraFamily.listActiveMembers();
    const pavraDisplayName = yield* resolveAssistantDisplayName();
    const directory = projectDirectory(members);
    const directoryById = new Map(directory.map((entry) => [entry.id, entry]));
    const activeActorIds = new Set<PavraFamilyHumanActorId>(directory.map((entry) => entry.id));

    if (caller.kind === "member") {
      const activeMember = members.find((entry) => entry.id === caller.actorId);
      if (!activeMember || !activeMember.devices.some((device) => device.id === caller.deviceId)) {
        return yield* fail("revoked");
      }
    }

    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = DateTime.formatIso(now);

    switch (command.command) {
      case "sync": {
        return yield* withStoreLock(
          Effect.gen(function* () {
            let index = yield* readIndex(network.id);
            if (
              caller.kind === "member" &&
              !Object.hasOwn(index.directPavraRoomByMember, caller.actorId)
            ) {
              if (index.rooms.length < PAVRA_FAMILY_ROOMS_MAX) {
                const roomId = yield* generateUuid();
                const directRoom: StoredFamilyChatRoom = {
                  id: roomId,
                  kind: "direct-pavra",
                  title: PAVRA_FAMILY_ASSISTANT_NAME,
                  participantIds: [caller.actorId],
                  createdBy: caller.actorId,
                  createdAt: nowIso,
                  lastActivityAt: nowIso,
                  lastSeq: 0,
                  lastMessagePreview: null,
                  assistantEnabled: true,
                  readOnly: false,
                  origin: null,
                };
                yield* writeRoomData(
                  network.id,
                  defaultStoredFamilyChatRoomData(network.id, roomId),
                  new Set(),
                );
                index = yield* writeIndex(network.id, {
                  ...index,
                  rooms: [...index.rooms, directRoom],
                  directPavraRoomByMember: {
                    ...index.directPavraRoomByMember,
                    [caller.actorId]: roomId,
                  },
                });
              }
            }
            const visibleRooms = index.rooms.filter((room) =>
              room.participantIds.includes(caller.actorId),
            );
            const visibleRoomIds = new Set(visibleRooms.map((room) => room.id));
            const readCursors = index.readCursors
              .filter(
                (cursor) => cursor.actorId === caller.actorId && visibleRoomIds.has(cursor.roomId),
              )
              .map(({ roomId, lastReadSeq, readAt }) => ({ roomId, lastReadSeq, readAt }));
            const activeInvocations = index.invocations
              .filter(
                (invocation) =>
                  visibleRoomIds.has(invocation.roomId) &&
                  (supportsWorkers || invocation.targetKind !== "worker") &&
                  (invocation.status === "queued" || invocation.status === "running"),
              )
              .slice(0, PAVRA_FAMILY_ROOMS_MAX);
            return {
              command: "sync" as const,
              selfActorId: caller.actorId,
              directory,
              rooms: sortRoomSummaries(
                visibleRooms.map((room) =>
                  projectRoomSummary(room, { viewerKind: caller.kind, supportsWorkers }),
                ),
              ),
              readCursors,
              activeInvocations,
            };
          }),
        );
      }

      case "getMessages": {
        return yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(network.id);
            const room = index.rooms.find((entry) => entry.id === command.roomId);
            if (!room || !room.participantIds.includes(caller.actorId)) {
              return yield* fail("denied");
            }
            const roomData = yield* readRoomData(network.id, room.id);
            const roomDetail = projectRoomDetail(room, index, directory, caller.actorId, {
              supportsWorkers,
              pavraDisplayName,
            });
            const roomInvocations = index.invocations.filter(
              (invocation) =>
                invocation.roomId === room.id &&
                (supportsWorkers || invocation.targetKind !== "worker"),
            );
            const activeRoomInvocations = roomInvocations
              .filter(
                (invocation) => invocation.status === "queued" || invocation.status === "running",
              )
              .slice(-PAVRA_FAMILY_PAGE_MAX);
            const effectivePageMaxBytes =
              PAVRA_FAMILY_PAGE_MAX_BYTES - Math.max(0, responseEnvelopeOverheadBytes);
            if (effectivePageMaxBytes < 1) {
              return yield* fail("limit");
            }
            const baseEnvelopeBytes = encodedUtf8Bytes({
              command: "getMessages",
              room: roomDetail,
              messages: [],
              invocations: activeRoomInvocations,
              hasMore: true,
              nextBeforeSeq: roomData.nextSeq,
            });
            if (baseEnvelopeBytes > effectivePageMaxBytes) {
              return yield* fail("limit");
            }
            // Project BEFORE enforcing `effectivePageMaxBytes` so redaction expansion (e.g. short
            // paths -> `[redacted path]`) and outer WebSocket framing can never exceed 256 KiB.
            const page = paginateRoomMessages(roomData.messages, {
              beforeSeq: command.beforeSeq,
              limit: command.limit,
              maxBytes: effectivePageMaxBytes - baseEnvelopeBytes + 2,
              projectMessage: (msg) => {
                const hydrated =
                  caller.kind === "owner" &&
                  (msg.author.kind === "pavra" || msg.author.kind === "worker") &&
                  roomData.ownerMessageTexts?.[msg.id] !== undefined
                    ? { ...msg, text: roomData.ownerMessageTexts[msg.id]! }
                    : msg;
                return projectFamilyMessageForViewer(hydrated, {
                  viewerKind: caller.kind,
                  supportsWorkers,
                  isHistoricalUnprovenanced:
                    (msg.author.kind === "pavra" || msg.author.kind === "worker") &&
                    !isCanonicalMemberSafeMessage(roomData, msg),
                });
              },
            });
            if (page.budgetExceeded) {
              return yield* fail("limit");
            }
            let messages = [...page.messages];
            let hasMore = page.hasMore;
            const buildInvocationsForMessages = (selected: readonly PavraFamilyMessage[]) => {
              const selectedIds = new Set(selected.map((msg) => msg.id));
              return roomInvocations
                .filter(
                  (invocation) =>
                    invocation.status === "queued" ||
                    invocation.status === "running" ||
                    selectedIds.has(invocation.triggerMessageId),
                )
                .slice(-PAVRA_FAMILY_PAGE_MAX);
            };
            let invocations = buildInvocationsForMessages(messages);
            let nextBeforeSeq = hasMore && messages.length > 0 ? messages[0]!.seq : null;
            let response = {
              command: "getMessages" as const,
              room: roomDetail,
              messages,
              invocations,
              hasMore,
              nextBeforeSeq,
            };
            while (messages.length > 1 && encodedUtf8Bytes(response) > effectivePageMaxBytes) {
              messages = messages.slice(1);
              hasMore = true;
              invocations = buildInvocationsForMessages(messages);
              nextBeforeSeq = messages[0]!.seq;
              response = {
                command: "getMessages" as const,
                room: roomDetail,
                messages,
                invocations,
                hasMore,
                nextBeforeSeq,
              };
            }
            if (messages.length === 1 && encodedUtf8Bytes(response) > effectivePageMaxBytes) {
              const truncatedSingle = truncateMessageToFitBudget(
                messages[0]!,
                (candidate) => ({
                  command: "getMessages" as const,
                  room: roomDetail,
                  messages: [candidate],
                  invocations,
                  hasMore,
                  nextBeforeSeq,
                }),
                effectivePageMaxBytes,
              );
              if (truncatedSingle === null) {
                return yield* fail("limit");
              }
              messages = [truncatedSingle];
              response = {
                command: "getMessages" as const,
                room: roomDetail,
                messages,
                invocations,
                hasMore,
                nextBeforeSeq,
              };
            }
            if (encodedUtf8Bytes(response) > effectivePageMaxBytes) {
              return yield* fail("limit");
            }
            return response;
          }),
        );
      }

      case "createDm": {
        if (!createLimiter.consume(caller.rateKey, RATE_LIMIT_CREATE_PER_DEVICE, nowMs)) {
          return yield* fail("limit");
        }
        if (command.peerActorId === caller.actorId) {
          return yield* fail("invalid");
        }
        const peer = directoryById.get(command.peerActorId);
        if (!peer) {
          return yield* fail("denied");
        }
        const selfEntry = directoryById.get(caller.actorId);
        if (!selfEntry) {
          return yield* fail("revoked");
        }
        const pairKey = canonicalDmPairKey(caller.actorId, command.peerActorId);
        const created = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(network.id);
            const existingId = index.dmRoomByPair[pairKey];
            if (existingId) {
              const existingRoom = index.rooms.find((entry) => entry.id === existingId);
              if (existingRoom) {
                return {
                  created: false as const,
                  room: existingRoom,
                  detail: projectRoomDetail(existingRoom, index, directory, caller.actorId, {
                    supportsWorkers,
                    pavraDisplayName,
                  }),
                };
              }
            }
            if (index.rooms.length >= PAVRA_FAMILY_ROOMS_MAX) {
              return yield* fail("limit");
            }
            const roomId = yield* generateUuid();
            const participants: PavraFamilyHumanActorId[] =
              caller.actorId < command.peerActorId
                ? [caller.actorId, command.peerActorId]
                : [command.peerActorId, caller.actorId];
            const dmTitle = truncateCodeUnitsSafely(
              `${selfEntry.name} · ${peer.name}`,
              PAVRA_FAMILY_ROOM_TITLE_MAX,
            ).trim();
            const newRoom: StoredFamilyChatRoom = {
              id: roomId,
              kind: "dm",
              title: dmTitle,
              participantIds: participants,
              createdBy: caller.actorId,
              createdAt: nowIso,
              lastActivityAt: nowIso,
              lastSeq: 0,
              lastMessagePreview: null,
              assistantEnabled: false,
              readOnly: false,
              origin: null,
            };
            yield* writeRoomData(
              network.id,
              defaultStoredFamilyChatRoomData(network.id, roomId),
              new Set(),
            );
            const nextIndex = yield* writeIndex(network.id, {
              ...index,
              rooms: [...index.rooms, newRoom],
              dmRoomByPair: { ...index.dmRoomByPair, [pairKey]: roomId },
            });
            return {
              created: true as const,
              room: newRoom,
              detail: projectRoomDetail(newRoom, nextIndex, directory, caller.actorId, {
                supportsWorkers,
                pavraDisplayName,
              }),
            };
          }),
        );
        if (created.created) {
          broadcastRoomUpsert(new Set(created.room.participantIds), created.room);
        }
        return { command: "createDm" as const, room: created.detail };
      }

      case "createGroup": {
        if (!createLimiter.consume(caller.rateKey, RATE_LIMIT_CREATE_PER_DEVICE, nowMs)) {
          return yield* fail("limit");
        }
        const valid = validateCreateGroupParticipants(
          caller.actorId,
          command.participantIds,
          activeActorIds,
        );
        if (!valid.ok) {
          return yield* fail(valid.code);
        }
        const created = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(network.id);
            if (index.rooms.length >= PAVRA_FAMILY_ROOMS_MAX) {
              return yield* fail("limit");
            }
            const roomId = yield* generateUuid();
            const newRoom: StoredFamilyChatRoom = {
              id: roomId,
              kind: "group",
              title: command.title,
              participantIds: [...command.participantIds],
              createdBy: caller.actorId,
              createdAt: nowIso,
              lastActivityAt: nowIso,
              lastSeq: 0,
              lastMessagePreview: null,
              assistantEnabled: false,
              readOnly: false,
              origin: null,
            };
            yield* writeRoomData(
              network.id,
              defaultStoredFamilyChatRoomData(network.id, roomId),
              new Set(),
            );
            const nextIndex = yield* writeIndex(network.id, {
              ...index,
              rooms: [...index.rooms, newRoom],
            });
            return {
              room: newRoom,
              detail: projectRoomDetail(newRoom, nextIndex, directory, caller.actorId, {
                supportsWorkers,
                pavraDisplayName,
              }),
            };
          }),
        );
        broadcastRoomUpsert(new Set(created.room.participantIds), created.room);
        return { command: "createGroup" as const, room: created.detail };
      }

      case "createTopic": {
        if (!createLimiter.consume(caller.rateKey, RATE_LIMIT_CREATE_PER_DEVICE, nowMs)) {
          return yield* fail("limit");
        }
        if (caller.kind !== "owner" && command.assistantEnabled === true) {
          return yield* fail("denied");
        }
        const created = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(network.id);
            const sourceRoom = index.rooms.find((entry) => entry.id === command.sourceRoomId);
            if (!sourceRoom || !sourceRoom.participantIds.includes(caller.actorId)) {
              return yield* fail("denied");
            }
            const validated = validateCreateTopicParticipants({
              callerId: caller.actorId,
              sourceParticipantIds: sourceRoom.participantIds,
              participantIds: command.participantIds,
              assistantEnabled: command.assistantEnabled,
              activeActorIds,
            });
            if (!validated.ok) {
              return yield* fail(validated.code);
            }
            if (command.seedMessageId !== undefined) {
              const sourceData = yield* readRoomData(network.id, sourceRoom.id);
              if (!sourceData.messages.some((msg) => msg.id === command.seedMessageId)) {
                return yield* fail("invalid");
              }
            }
            if (index.rooms.length >= PAVRA_FAMILY_ROOMS_MAX) {
              return yield* fail("limit");
            }
            const roomId = yield* generateUuid();
            const newRoom: StoredFamilyChatRoom = {
              id: roomId,
              kind: "topic",
              title: command.title,
              participantIds: [...command.participantIds],
              createdBy: caller.actorId,
              createdAt: nowIso,
              lastActivityAt: nowIso,
              lastSeq: 0,
              lastMessagePreview: null,
              assistantEnabled: validated.assistantEnabled,
              readOnly: false,
              origin: {
                kind: "room-topic",
                sourceRoomTitle: sourceRoom.title,
                seedQuote: command.seedQuote ?? null,
              },
            };
            yield* writeRoomData(
              network.id,
              defaultStoredFamilyChatRoomData(network.id, roomId),
              new Set(),
            );
            const nextIndex = yield* writeIndex(network.id, {
              ...index,
              rooms: [...index.rooms, newRoom],
            });
            return {
              room: newRoom,
              detail: projectRoomDetail(newRoom, nextIndex, directory, caller.actorId, {
                supportsWorkers,
                pavraDisplayName,
              }),
            };
          }),
        );
        broadcastRoomUpsert(new Set(created.room.participantIds), created.room);
        return { command: "createTopic" as const, room: created.detail };
      }

      case "sendMessage": {
        if (!sendLimiter.consume(caller.rateKey, RATE_LIMIT_SEND_PER_DEVICE, nowMs)) {
          return yield* fail("limit");
        }
        const authorEntry = directoryById.get(caller.actorId);
        if (!authorEntry) {
          return yield* fail("revoked");
        }
        const payloadHash = yield* hashPayload({
          text: command.text,
          mentions: command.mentions,
          replyToMessageId: command.replyToMessageId ?? null,
        });
        const idempotencyKey = `${caller.actorId}:${command.clientMessageId}`;

        // Prefetch attachable worker status BEFORE acquiring the family store lock to prevent
        // nested family-store -> task-engine lock ordering. `invokeRoomWorker` re-validates
        // atomically under the task-engine lock on dispatch.
        const requestedWorkerMention = command.mentions.find(
          (
            mention,
          ): mention is typeof mention & {
            readonly target: { readonly kind: "worker"; readonly workerId: string };
          } => mention.target.kind === "worker",
        );
        const prefetchedWorkerOutcome =
          requestedWorkerMention !== undefined && workerBridge !== null
            ? yield* workerBridge
                .getAttachableWorker(requestedWorkerMention.target.workerId)
                .pipe(Effect.result)
            : null;

        const persisted = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(network.id);
            const room = index.rooms.find((entry) => entry.id === command.roomId);
            if (!room || !room.participantIds.includes(caller.actorId)) {
              return yield* fail("denied");
            }
            if (room.readOnly) {
              return yield* fail("denied");
            }
            const roomData = yield* readRoomDataForMutation(network.id, room.id);

            const existingIdempotency = roomData.idempotencyIndex.find(
              (entry) => entry.key === idempotencyKey,
            );
            if (existingIdempotency) {
              if (existingIdempotency.payloadHash !== payloadHash) {
                return yield* fail("conflict");
              }
              const existingMessage = roomData.messages.find(
                (msg) => msg.id === existingIdempotency.messageId,
              );
              if (!existingMessage) {
                return yield* fail("conflict");
              }
              const existingInvocation =
                existingIdempotency.invocationId === null
                  ? null
                  : (index.invocations.find((inv) => inv.id === existingIdempotency.invocationId) ??
                    null);
              return {
                deduplicated: true as const,
                room,
                message: existingMessage,
                invocation: existingInvocation,
              };
            }

            if (command.replyToMessageId !== undefined) {
              if (!roomData.messages.some((msg) => msg.id === command.replyToMessageId)) {
                return yield* fail("invalid");
              }
            }

            const activeRoomParticipants = new Set<PavraFamilyHumanActorId>(
              room.participantIds.filter((id) => activeActorIds.has(id)),
            );
            const mentionResult = validateAndStampMentions({
              text: command.text,
              mentions: command.mentions,
              roomKind: room.kind,
              assistantEnabled: room.assistantEnabled,
              activeParticipantIds: activeRoomParticipants,
              resolveActorName: (actorId) => directoryById.get(actorId)?.name,
              pavraDisplayName,
              callerKind: caller.kind,
              roomWorkers: room.workers ?? [],
            });
            if (!mentionResult.ok) {
              return yield* fail(mentionResult.code);
            }

            const triggeredWorker = mentionResult.triggeredWorker;
            if (triggeredWorker !== null) {
              if (!room.participantIds.includes("owner")) {
                return yield* fail("denied");
              }
              if (!workerBridge || prefetchedWorkerOutcome === null) {
                return yield* fail("unavailable");
              }
              const hasActiveWorkerInvocation = index.invocations.some(
                (inv) =>
                  inv.targetKind === "worker" &&
                  inv.workerId === triggeredWorker.workerId &&
                  (inv.status === "queued" || inv.status === "running"),
              );
              if (hasActiveWorkerInvocation) {
                return yield* fail("conflict");
              }
              // Backpressure: never enqueue new room worker turns when unresolved recovery queues
              // are at capacity (instead of silently evicting outstanding durability records).
              if (
                (index.pendingSilentReturnCleanupKeys?.length ?? 0) >=
                  PAVRA_FAMILY_PENDING_RECOVERY_BACKPRESSURE_LIMIT ||
                (index.pendingAckRoomDeliveries?.length ?? 0) >=
                  PAVRA_FAMILY_PENDING_RECOVERY_BACKPRESSURE_LIMIT ||
                (index.pendingRoomCancellations?.length ?? 0) >=
                  PAVRA_FAMILY_PENDING_RECOVERY_BACKPRESSURE_LIMIT ||
                pendingUnpersistedFallbacks.size >= PAVRA_FAMILY_PENDING_RECOVERY_BACKPRESSURE_LIMIT
              ) {
                return yield* fail("limit");
              }
              if (prefetchedWorkerOutcome._tag === "Failure") {
                return yield* prefetchedWorkerOutcome.failure;
              }
              const liveWorker = prefetchedWorkerOutcome.success;
              if (!liveWorker) {
                return yield* fail("unavailable");
              }
              if (!isPavraTaskSettled(liveWorker.status)) {
                return yield* fail("conflict");
              }
            }

            const triggersAi = mentionResult.triggersPavra || triggeredWorker !== null;
            if (triggersAi) {
              if (
                !aiActorLimiter.canConsume(caller.actorId, RATE_LIMIT_AI_PER_ACTOR, nowMs) ||
                !aiGlobalLimiter.canConsume("global", RATE_LIMIT_AI_GLOBAL, nowMs)
              ) {
                return yield* fail("limit");
              }
              aiActorLimiter.consume(caller.actorId, RATE_LIMIT_AI_PER_ACTOR, nowMs);
              aiGlobalLimiter.consume("global", RATE_LIMIT_AI_GLOBAL, nowMs);
            }

            const messageId = yield* generateUuid();
            const invocationId = triggersAi ? yield* generateUuid() : null;
            const seq = roomData.nextSeq;
            const message: PavraFamilyMessage = {
              id: messageId,
              roomId: room.id,
              seq,
              clientMessageId: command.clientMessageId,
              author: authorEntry,
              text: command.text,
              mentions: mentionResult.mentions,
              replyToMessageId: command.replyToMessageId ?? null,
              invocationId,
              createdAt: nowIso,
            };
            const invocation: PavraFamilyInvocation | null =
              invocationId === null
                ? null
                : triggeredWorker !== null
                  ? {
                      id: invocationId,
                      roomId: room.id,
                      triggerMessageId: messageId,
                      targetKind: "worker",
                      workerId: triggeredWorker.workerId,
                      workerName: triggeredWorker.workerName,
                      status: "queued",
                      replyMessageId: null,
                      errorCode: null,
                      createdAt: nowIso,
                      updatedAt: nowIso,
                    }
                  : {
                      id: invocationId,
                      roomId: room.id,
                      triggerMessageId: messageId,
                      targetKind: "pavra",
                      status: "queued",
                      replyMessageId: null,
                      errorCode: null,
                      createdAt: nowIso,
                      updatedAt: nowIso,
                    };
            const activeTriggerIds = new Set(activeTriggerMessageIdsForRoom(index, room.id));
            if (invocation !== null) {
              activeTriggerIds.add(messageId);
            }
            yield* writeRoomData(
              network.id,
              {
                ...roomData,
                nextSeq: seq + 1,
                messages: [...roomData.messages, message],
                idempotencyIndex: [
                  ...roomData.idempotencyIndex,
                  {
                    key: idempotencyKey,
                    messageId,
                    invocationId,
                    payloadHash,
                    seq,
                  },
                ],
              },
              activeTriggerIds,
            );
            const { ownerLastMessagePreview: _clearedOwnerPreview, ...roomWithoutOwnerPreview } =
              room;
            const nextPreview = formatMessagePreview(command.text);
            const updatedRoom: StoredFamilyChatRoom = {
              ...roomWithoutOwnerPreview,
              lastSeq: seq,
              lastActivityAt: nowIso,
              lastMessagePreview: nextPreview,
              ...(nextPreview !== null ? { hasCanonicalPreview: true } : {}),
            };
            const nextWorkerInvocationMetaById =
              invocation !== null && invocation.targetKind === "worker"
                ? {
                    ...index.workerInvocationMetaById,
                    [invocation.id]:
                      caller.kind === "owner"
                        ? ({ triggerAuthorKind: "owner" } as const)
                        : ({
                            triggerAuthorKind: "member",
                            triggerMemberId: caller.actorId,
                          } as const),
                  }
                : index.workerInvocationMetaById;
            yield* writeIndex(network.id, {
              ...index,
              rooms: index.rooms.map((entry) => (entry.id === room.id ? updatedRoom : entry)),
              invocations:
                invocation === null ? index.invocations : [...index.invocations, invocation],
              ...(nextWorkerInvocationMetaById !== undefined
                ? { workerInvocationMetaById: nextWorkerInvocationMetaById }
                : {}),
            });
            return {
              deduplicated: false as const,
              room: updatedRoom,
              message,
              invocation,
            };
          }),
        );

        if (!persisted.deduplicated) {
          const targets = new Set<PavraFamilyHumanActorId>(persisted.room.participantIds);
          broadcastRoomEvent(targets, {
            type: "message.created",
            message: persisted.message,
            invocation: persisted.invocation,
          });
          broadcastRoomUpsert(targets, persisted.room);
          if (persisted.invocation !== null) {
            if (persisted.invocation.targetKind === "worker" && persisted.invocation.workerId) {
              const workerInvocationId = persisted.invocation.id;
              const workerId = persisted.invocation.workerId;
              const requestId = `family-room-${workerInvocationId}`;
              let finished = false;
              let entryRef: ActiveWorkerFiberEntry | null = null;
              const fiber = yield* dispatchWorkerReply({
                coordinatorId: network.id,
                roomId: persisted.room.id,
                invocationId: workerInvocationId,
                workerId,
                triggerMessage: persisted.message,
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    finished = true;
                    if (
                      entryRef !== null &&
                      activeWorkerFibers.get(workerInvocationId) === entryRef
                    ) {
                      activeWorkerFibers.delete(workerInvocationId);
                    }
                  }),
                ),
                Effect.forkIn(serviceScope),
              );
              if (!finished) {
                entryRef = {
                  invocationId: workerInvocationId,
                  roomId: persisted.room.id,
                  workerId,
                  requestId,
                  triggerAuthorKind: caller.kind,
                  triggerAuthorId: caller.actorId,
                  fiber,
                };
                activeWorkerFibers.set(workerInvocationId, entryRef);
              }
            } else {
              yield* dispatchPavraReply({
                coordinatorId: network.id,
                roomId: persisted.room.id,
                invocationId: persisted.invocation.id,
                triggerMessage: persisted.message,
              }).pipe(Effect.forkIn(serviceScope));
            }
          }
        }

        const projectedMessage = projectFamilyMessageForViewer(persisted.message, {
          viewerKind: caller.kind,
          supportsWorkers,
        });
        const projectedInvocation =
          !supportsWorkers && persisted.invocation?.targetKind === "worker"
            ? null
            : persisted.invocation;
        return {
          command: "sendMessage" as const,
          message: projectedMessage,
          invocation: projectedInvocation,
          deduplicated: persisted.deduplicated,
        };
      }

      case "markRead": {
        if (!readLimiter.consume(caller.rateKey, RATE_LIMIT_MARK_READ_PER_DEVICE, nowMs)) {
          return yield* fail("limit");
        }
        const updated = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(network.id);
            const room = index.rooms.find((entry) => entry.id === command.roomId);
            if (!room || !room.participantIds.includes(caller.actorId)) {
              return yield* fail("denied");
            }
            const clampedSeq = Math.min(command.lastReadSeq, room.lastSeq);
            const existing = index.readCursors.find(
              (cursor) => cursor.roomId === room.id && cursor.actorId === caller.actorId,
            );
            if (existing && existing.lastReadSeq >= clampedSeq) {
              return {
                changed: false as const,
                targets: new Set<PavraFamilyHumanActorId>(room.participantIds),
                lastReadSeq: existing.lastReadSeq,
                readAt: existing.readAt,
              };
            }
            const nextCursor = {
              roomId: room.id,
              actorId: caller.actorId,
              lastReadSeq: clampedSeq,
              readAt: nowIso,
            };
            const nextCursors = existing
              ? index.readCursors.map((cursor) =>
                  cursor.roomId === room.id && cursor.actorId === caller.actorId
                    ? nextCursor
                    : cursor,
                )
              : [...index.readCursors, nextCursor];
            yield* writeIndex(network.id, { ...index, readCursors: nextCursors });
            return {
              changed: true as const,
              targets: new Set<PavraFamilyHumanActorId>(room.participantIds),
              lastReadSeq: clampedSeq,
              readAt: nowIso,
            };
          }),
        );
        if (updated.changed) {
          broadcastRoomEvent(updated.targets, {
            type: "read.updated",
            roomId: command.roomId,
            actorId: caller.actorId,
            lastReadSeq: updated.lastReadSeq,
            readAt: updated.readAt,
          });
        }
        return {
          command: "markRead" as const,
          roomId: command.roomId,
          lastReadSeq: updated.lastReadSeq,
          readAt: updated.readAt,
        };
      }

      case "leaveRoom": {
        const outcome = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(network.id);
            const room = index.rooms.find((entry) => entry.id === command.roomId);
            if (!room || !room.participantIds.includes(caller.actorId)) {
              return yield* fail("denied");
            }
            if (room.kind === "direct-pavra" || room.kind === "dm") {
              return yield* fail("denied");
            }
            const remaining = room.participantIds.filter((id) => id !== caller.actorId);
            const nextCursors = index.readCursors.filter(
              (cursor) => !(cursor.roomId === room.id && cursor.actorId === caller.actorId),
            );
            if (remaining.length === 0) {
              const failedWorkerCleanupKeys: StoredPendingSilentReturnCleanupKey[] = [];
              const failedWorkerCancellations: StoredPendingRoomCancellation[] = [];
              const nextInvocations = index.invocations.map((invocation) => {
                if (
                  invocation.roomId === room.id &&
                  (invocation.status === "queued" || invocation.status === "running")
                ) {
                  const cleanupKey = workerCleanupKeyOf(invocation);
                  if (cleanupKey) failedWorkerCleanupKeys.push(cleanupKey);
                  const activeEntry = activeWorkerFibers.get(invocation.id);
                  const cancelEntry = buildPendingRoomCancellation({
                    invocation,
                    reason: "room_deleted",
                    createdAt: nowIso,
                    triggerAuthorKind: activeEntry?.triggerAuthorKind,
                    triggerAuthorId: activeEntry?.triggerAuthorId,
                  });
                  if (cancelEntry) failedWorkerCancellations.push(cancelEntry);
                  return {
                    ...invocation,
                    status: "failed" as const,
                    errorCode: "denied" as const,
                    updatedAt: nowIso,
                  };
                }
                return invocation;
              });
              const nextPendingCleanupKeys =
                failedWorkerCleanupKeys.length > 0
                  ? appendPendingSilentReturnCleanupKeys(
                      index.pendingSilentReturnCleanupKeys,
                      failedWorkerCleanupKeys,
                    )
                  : index.pendingSilentReturnCleanupKeys;
              const nextPendingCancels =
                failedWorkerCancellations.length > 0
                  ? appendPendingRoomCancellations(
                      index.pendingRoomCancellations,
                      failedWorkerCancellations,
                    )
                  : index.pendingRoomCancellations;
              const {
                pendingSilentReturnCleanupKeys: _oldPending,
                pendingRoomCancellations: _oldCancels,
                ...indexRest
              } = index;
              yield* writeIndex(network.id, {
                ...indexRest,
                rooms: index.rooms.filter((entry) => entry.id !== room.id),
                readCursors: nextCursors.filter((cursor) => cursor.roomId !== room.id),
                invocations: nextInvocations,
                ...(nextPendingCleanupKeys !== undefined && nextPendingCleanupKeys.length > 0
                  ? { pendingSilentReturnCleanupKeys: nextPendingCleanupKeys }
                  : {}),
                ...(nextPendingCancels !== undefined && nextPendingCancels.length > 0
                  ? { pendingRoomCancellations: nextPendingCancels }
                  : {}),
              });
              return { deleted: true as const, updatedRoom: null, failedWorkerCleanupKeys };
            }
            // Reset assistantEnabled=false and detach all workers whenever owner leaves group or topic.
            const ownerLeaving = caller.actorId === "owner";
            const {
              workers: _clearedWorkers,
              ownerLastMessagePreview: _clearedOwnerPreview,
              ...roomWithoutOwnerPrivate
            } = room;
            const updatedRoom: StoredFamilyChatRoom = {
              ...(ownerLeaving ? roomWithoutOwnerPrivate : room),
              participantIds: remaining,
              assistantEnabled: ownerLeaving ? false : room.assistantEnabled,
            };
            const failedInvocations: PavraFamilyInvocation[] = [];
            const failedWorkerCleanupKeys: StoredPendingSilentReturnCleanupKey[] = [];
            const failedWorkerCancellations: StoredPendingRoomCancellation[] = [];
            const failedInvocationIds = new Set<string>();
            const needsLegacyLeaveScan =
              !ownerLeaving &&
              index.invocations.some(
                (invocation) =>
                  invocation.roomId === room.id &&
                  invocation.targetKind === "worker" &&
                  (invocation.status === "queued" || invocation.status === "running") &&
                  index.workerInvocationMetaById?.[invocation.id]?.triggerAuthorKind === undefined,
              );
            const roomDataForLeave = needsLegacyLeaveScan
              ? yield* readRoomData(network.id, room.id).pipe(Effect.orElseSucceed(() => null))
              : null;
            const nextInvocations = index.invocations.map((invocation) => {
              if (
                invocation.roomId !== room.id ||
                (invocation.status !== "queued" && invocation.status !== "running")
              ) {
                return invocation;
              }
              const activeEntry = activeWorkerFibers.get(invocation.id);
              const resolvedAuthor =
                !ownerLeaving && invocation.targetKind === "worker"
                  ? resolveWorkerInvocationTriggerAuthor({
                      invocation,
                      meta: index.workerInvocationMetaById?.[invocation.id],
                      roomData: roomDataForLeave,
                      activeEntry,
                    })
                  : null;
              const shouldFail =
                ownerLeaving ||
                (invocation.targetKind === "worker" &&
                  resolvedAuthor !== null &&
                  (resolvedAuthor.kind === "unknown" ||
                    (resolvedAuthor.kind === "member" &&
                      (resolvedAuthor.memberId === undefined ||
                        resolvedAuthor.memberId === caller.actorId))));
              if (!shouldFail) return invocation;
              const failed: PavraFamilyInvocation = {
                ...invocation,
                status: "failed",
                errorCode: "denied",
                updatedAt: nowIso,
              };
              failedInvocations.push(failed);
              failedInvocationIds.add(failed.id);
              const cleanupKey = workerCleanupKeyOf(failed);
              if (cleanupKey) failedWorkerCleanupKeys.push(cleanupKey);
              const persistedMeta = index.workerInvocationMetaById?.[failed.id];
              const cancelEntry = buildPendingRoomCancellation({
                invocation: failed,
                reason: ownerLeaving ? "owner_left" : "member_left",
                createdAt: nowIso,
                triggerAuthorKind: ownerLeaving
                  ? (persistedMeta?.triggerAuthorKind ?? activeEntry?.triggerAuthorKind)
                  : "member",
                triggerAuthorId: ownerLeaving
                  ? (persistedMeta?.triggerMemberId ?? activeEntry?.triggerAuthorId)
                  : caller.actorId,
              });
              if (cancelEntry) failedWorkerCancellations.push(cancelEntry);
              return failed;
            });
            const nextPendingCleanupKeys =
              failedWorkerCleanupKeys.length > 0
                ? appendPendingSilentReturnCleanupKeys(
                    index.pendingSilentReturnCleanupKeys,
                    failedWorkerCleanupKeys,
                  )
                : index.pendingSilentReturnCleanupKeys;
            const nextPendingCancels =
              failedWorkerCancellations.length > 0
                ? appendPendingRoomCancellations(
                    index.pendingRoomCancellations,
                    failedWorkerCancellations,
                  )
                : index.pendingRoomCancellations;
            const {
              pendingSilentReturnCleanupKeys: _oldPending,
              pendingRoomCancellations: _oldCancels,
              ...indexRest
            } = index;
            yield* writeIndex(network.id, {
              ...indexRest,
              rooms: index.rooms.map((entry) => (entry.id === room.id ? updatedRoom : entry)),
              readCursors: nextCursors,
              invocations: nextInvocations,
              ...(nextPendingCleanupKeys !== undefined && nextPendingCleanupKeys.length > 0
                ? { pendingSilentReturnCleanupKeys: nextPendingCleanupKeys }
                : {}),
              ...(nextPendingCancels !== undefined && nextPendingCancels.length > 0
                ? { pendingRoomCancellations: nextPendingCancels }
                : {}),
            });
            return {
              deleted: false as const,
              updatedRoom,
              ownerLeaving,
              failedInvocations,
              failedInvocationIds,
              failedWorkerCleanupKeys,
            };
          }),
        );
        if (outcome.deleted) {
          yield* interruptWorkerFibers(network.id, (entry) => entry.roomId === command.roomId);
          yield* flushPendingSilentReturnCleanupKeys(network.id, outcome.failedWorkerCleanupKeys);
          yield* deleteRoomStorage(command.roomId);
        } else if (outcome.ownerLeaving) {
          yield* interruptWorkerFibers(network.id, (entry) => entry.roomId === command.roomId);
          yield* flushPendingSilentReturnCleanupKeys(network.id, outcome.failedWorkerCleanupKeys);
        } else {
          yield* interruptWorkerFibers(
            network.id,
            (entry) =>
              entry.roomId === command.roomId &&
              (entry.triggerAuthorId === caller.actorId ||
                (entry.invocationId !== undefined &&
                  outcome.failedInvocationIds.has(entry.invocationId))),
          );
          yield* flushPendingSilentReturnCleanupKeys(network.id, outcome.failedWorkerCleanupKeys);
        }
        broadcastRoomEvent(new Set<PavraFamilyHumanActorId>([caller.actorId]), {
          type: "room.removed",
          roomId: command.roomId,
        });
        if (outcome.updatedRoom) {
          const remainingTargets = new Set<PavraFamilyHumanActorId>(
            outcome.updatedRoom.participantIds,
          );
          for (const failedInv of outcome.failedInvocations) {
            broadcastRoomEvent(remainingTargets, {
              type: "invocation.updated",
              invocation: failedInv,
            });
          }
          broadcastRoomUpsert(remainingTargets, outcome.updatedRoom);
        }
        return { command: "leaveRoom" as const, roomId: command.roomId };
      }
    }
  });

  const readRoomFile = Effect.fn("PavraFamilyChat.readRoomFile")(function* (
    actorId: PavraFamilyHumanActorId,
    roomId: PavraFamilyRoomId,
    fileId: PavraFamilySharedFileId,
  ): Effect.fn.Return<
    { readonly file: PavraFamilySharedFile; readonly bytes: Uint8Array },
    PavraFamilyFailure
  > {
    const network = yield* requireCoordinator();
    const sharedFile = yield* withStoreLock(
      Effect.gen(function* () {
        const index = yield* readIndex(network.id);
        const room = index.rooms.find((entry) => entry.id === roomId);
        if (!room || !room.participantIds.includes(actorId)) {
          return yield* fail("denied");
        }
        if (room.origin?.kind !== "owner-excerpt") {
          return yield* fail("denied");
        }
        const match = room.origin.files.find((entry) => entry.id === fileId);
        if (!match) {
          return yield* fail("denied");
        }
        return match;
      }),
    );
    const bytes = yield* Effect.tryPromise({
      try: () => store.readFileSnapshot(roomId, fileId, sharedFile.sha256),
      catch: mapStoreError,
    });
    return { file: sharedFile, bytes };
  });

  const memberCommand = Effect.fn("PavraFamilyChat.memberCommand")(function* (
    memberId: string,
    deviceId: string,
    rawInput: PavraFamilyChatMemberCommand,
    options?: PavraFamilyViewerCapabilities,
  ): Effect.fn.Return<PavraFamilyChatMemberResult, PavraFamilyFailure> {
    yield* requireCoordinator();
    if (
      typeof rawInput === "object" &&
      rawInput !== null &&
      "command" in rawInput &&
      typeof (rawInput as { readonly command?: unknown }).command === "string" &&
      OWNER_ONLY_COMMANDS.has((rawInput as { readonly command: string }).command)
    ) {
      return yield* fail("denied");
    }
    const decoded = decodeMemberCommand(rawInput);
    if (Option.isNone(decoded)) {
      return yield* fail("invalid");
    }
    return yield* executeSharedCommand(
      { kind: "member", actorId: memberId, deviceId, rateKey: `device:${deviceId}` },
      decoded.value,
      options?.supportsWorkers === true,
      options?.responseEnvelopeOverheadBytes ?? 0,
    );
  });

  const ownerCommand = Effect.fn("PavraFamilyChat.ownerCommand")(function* (
    rawInput: PavraFamilyChatOwnerCommand,
  ): Effect.fn.Return<PavraFamilyChatOwnerResult, PavraFamilyFailure> {
    const network = yield* requireCoordinator();
    const decoded = decodeOwnerCommand(rawInput);
    if (Option.isNone(decoded)) {
      return yield* fail("invalid");
    }
    const command = decoded.value;

    if (
      command.command === "sync" ||
      command.command === "getMessages" ||
      command.command === "createDm" ||
      command.command === "createGroup" ||
      command.command === "createTopic" ||
      command.command === "sendMessage" ||
      command.command === "markRead" ||
      command.command === "leaveRoom"
    ) {
      const supportsWorkers =
        ((command.command === "sync" || command.command === "getMessages") &&
          command.supportsWorkers === true) ||
        (command.command === "sendMessage" &&
          command.mentions.some((mention) => mention.target.kind === "worker"));
      return yield* executeSharedCommand(
        { kind: "owner", actorId: "owner", rateKey: "owner" },
        command,
        supportsWorkers,
      );
    }

    const members = yield* pavraFamily.listActiveMembers();
    const pavraDisplayName = yield* resolveAssistantDisplayName();
    const directory = projectDirectory(members);
    const directoryById = new Map(directory.map((entry) => [entry.id, entry]));
    const activeActorIds = new Set<PavraFamilyHumanActorId>(directory.map((entry) => entry.id));
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = DateTime.formatIso(now);

    switch (command.command) {
      case "setAssistantEnabled": {
        const supportsWorkers = command.supportsWorkers === true;
        const updated = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(network.id);
            const room = index.rooms.find((entry) => entry.id === command.roomId);
            if (!room || !room.participantIds.includes("owner")) {
              return yield* fail("denied");
            }
            if (room.kind !== "group" && room.kind !== "topic") {
              return yield* fail("denied");
            }
            const nextRoom: StoredFamilyChatRoom = {
              ...room,
              assistantEnabled: command.enabled,
            };
            const nextIndex = yield* writeIndex(network.id, {
              ...index,
              rooms: index.rooms.map((entry) => (entry.id === room.id ? nextRoom : entry)),
            });
            return {
              room: nextRoom,
              detail: projectRoomDetail(nextRoom, nextIndex, directory, "owner", {
                supportsWorkers,
                pavraDisplayName,
              }),
            };
          }),
        );
        broadcastRoomUpsert(new Set(updated.room.participantIds), updated.room);
        return { command: "setAssistantEnabled" as const, room: updated.detail };
      }

      case "updateGroupParticipants": {
        const supportsWorkers = command.supportsWorkers === true;
        for (const id of command.participantIds) {
          if (!activeActorIds.has(id)) {
            return yield* fail("invalid");
          }
        }
        const nextSet = new Set<PavraFamilyHumanActorId>(command.participantIds);
        const updated = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(network.id);
            const room = index.rooms.find((entry) => entry.id === command.roomId);
            if (!room || !room.participantIds.includes("owner")) {
              return yield* fail("denied");
            }
            if (room.kind !== "group") {
              return yield* fail("denied");
            }
            const removedIds = room.participantIds.filter((id) => !nextSet.has(id));
            const ownerRemains = nextSet.has("owner");
            const hadNonOwnerMembers = room.participantIds.some((id) => id !== "owner");
            const nowHasNonOwnerMembers = command.participantIds.some((id) => id !== "owner");
            const {
              workers: _clearedWorkers,
              ownerLastMessagePreview: _clearedOwnerPreview,
              ...roomWithoutOwnerPrivate
            } = room;
            const removedSet = new Set<string>(removedIds);
            const nextCursors = index.readCursors.filter(
              (cursor) => !(cursor.roomId === room.id && removedSet.has(cursor.actorId)),
            );
            const failedInvocations: PavraFamilyInvocation[] = [];
            const failedWorkerCleanupKeys: StoredPendingSilentReturnCleanupKey[] = [];
            const failedWorkerCancellations: StoredPendingRoomCancellation[] = [];
            const failedInvocationIds = new Set<string>();
            const needsLegacyRemovedMemberScan =
              ownerRemains &&
              removedIds.length > 0 &&
              index.invocations.some(
                (invocation) =>
                  invocation.roomId === room.id &&
                  invocation.targetKind === "worker" &&
                  (invocation.status === "queued" || invocation.status === "running") &&
                  index.workerInvocationMetaById?.[invocation.id]?.triggerAuthorKind === undefined,
              );
            const needsLegacySanitizeCheck = nowHasNonOwnerMembers && room.lastSeq > 0;
            const roomDataForUpdate =
              needsLegacyRemovedMemberScan || needsLegacySanitizeCheck
                ? yield* readRoomDataForMutation(network.id, room.id)
                : null;
            // Adding a non-owner member: sanitize unprovenanced historical AI messages
            // (preserving owner originals in `ownerMessageTexts` if owner-only prior), mark
            // migrated IDs canonical, and derive member-safe `lastMessagePreview`.
            let nextLastMessagePreview = room.lastMessagePreview;
            let nextOwnerLastMessagePreview = ownerRemains
              ? room.ownerLastMessagePreview
              : undefined;
            let nextHasCanonicalPreview = room.hasCanonicalPreview === true;
            if (needsLegacySanitizeCheck && roomDataForUpdate !== null) {
              const updatedCanonicalDigests: Record<string, string> = {
                ...roomDataForUpdate.canonicalMemberSafeMessageDigests,
              };
              let needsRoomRewrite = false;
              const updatedOwnerMessageTexts: Record<string, string> = {
                ...roomDataForUpdate.ownerMessageTexts,
              };
              const sanitizedMessages = roomDataForUpdate.messages.map((msg) => {
                if (msg.author.kind !== "pavra" && msg.author.kind !== "worker") return msg;
                const isCanonical = isCanonicalMemberSafeMessage(roomDataForUpdate, msg);
                const safeText = isCanonical
                  ? (sanitizeAndRedactFamilyWorkerReply(msg.text) ?? "[redacted]")
                  : (sanitizeAndRedactHistoricalFamilyAssistantReply(msg.text) ?? "[redacted]");
                const canonicalSafeText =
                  sanitizeAndRedactFamilyWorkerReply(safeText) ?? "[redacted]";
                if (!isCanonical) {
                  updatedCanonicalDigests[msg.id] = canonicalContentDigest(canonicalSafeText);
                  needsRoomRewrite = true;
                }
                if (canonicalSafeText === msg.text) return msg;
                needsRoomRewrite = true;
                if (!hadNonOwnerMembers && updatedOwnerMessageTexts[msg.id] === undefined) {
                  updatedOwnerMessageTexts[msg.id] = msg.text;
                }
                return { ...msg, text: canonicalSafeText };
              });
              if (needsRoomRewrite) {
                yield* writeRoomData(
                  network.id,
                  {
                    ...roomDataForUpdate,
                    messages: sanitizedMessages,
                    ...(Object.keys(updatedOwnerMessageTexts).length > 0
                      ? { ownerMessageTexts: updatedOwnerMessageTexts }
                      : {}),
                    ...(Object.keys(updatedCanonicalDigests).length > 0
                      ? { canonicalMemberSafeMessageDigests: updatedCanonicalDigests }
                      : {}),
                  },
                  activeTriggerMessageIdsForRoom(index, room.id),
                );
              }
              const lastSanitizedMsg = sanitizedMessages.at(-1);
              let memberSafePreview =
                room.hasCanonicalPreview === true
                  ? redactFamilyMessagePreview(room.lastMessagePreview)
                  : redactHistoricalFamilyMessagePreview(room.lastMessagePreview);
              if (
                lastSanitizedMsg !== undefined &&
                lastSanitizedMsg.seq === room.lastSeq &&
                (lastSanitizedMsg.author.kind === "worker" ||
                  lastSanitizedMsg.author.kind === "pavra")
              ) {
                memberSafePreview = formatMessagePreview(lastSanitizedMsg.text);
              }
              if (memberSafePreview !== room.lastMessagePreview) {
                if (
                  !hadNonOwnerMembers &&
                  ownerRemains &&
                  nextOwnerLastMessagePreview === undefined &&
                  room.lastMessagePreview !== null
                ) {
                  nextOwnerLastMessagePreview = room.lastMessagePreview;
                }
                nextLastMessagePreview = memberSafePreview;
              }
              if (nextLastMessagePreview !== null) {
                nextHasCanonicalPreview = true;
              }
            }
            const nextRoom: StoredFamilyChatRoom = {
              ...roomWithoutOwnerPrivate,
              ...(ownerRemains && room.workers !== undefined && room.workers.length > 0
                ? { workers: room.workers }
                : {}),
              participantIds: [...command.participantIds],
              lastMessagePreview: nextLastMessagePreview,
              ...(nextHasCanonicalPreview && nextLastMessagePreview !== null
                ? { hasCanonicalPreview: true }
                : {}),
              ...(ownerRemains &&
              nextOwnerLastMessagePreview !== undefined &&
              nextOwnerLastMessagePreview !== null &&
              nextOwnerLastMessagePreview !== nextLastMessagePreview
                ? { ownerLastMessagePreview: nextOwnerLastMessagePreview }
                : {}),
              // Reset assistantEnabled=false and detach all workers whenever owner is removed from group.
              assistantEnabled: ownerRemains ? room.assistantEnabled : false,
            };
            const nextInvocations = index.invocations.map((invocation) => {
              if (
                invocation.roomId !== room.id ||
                (invocation.status !== "queued" && invocation.status !== "running")
              ) {
                return invocation;
              }
              const activeEntry = activeWorkerFibers.get(invocation.id);
              const resolvedAuthor =
                ownerRemains && removedIds.length > 0 && invocation.targetKind === "worker"
                  ? resolveWorkerInvocationTriggerAuthor({
                      invocation,
                      meta: index.workerInvocationMetaById?.[invocation.id],
                      roomData: roomDataForUpdate,
                      activeEntry,
                    })
                  : null;
              const matchesRemovedMemberOrUnknown =
                resolvedAuthor !== null &&
                (resolvedAuthor.kind === "unknown" ||
                  (resolvedAuthor.kind === "member" &&
                    (resolvedAuthor.memberId === undefined ||
                      removedSet.has(resolvedAuthor.memberId))));
              const shouldFail =
                !ownerRemains ||
                (invocation.targetKind === "worker" && matchesRemovedMemberOrUnknown);
              if (!shouldFail) return invocation;
              const failed: PavraFamilyInvocation = {
                ...invocation,
                status: "failed",
                errorCode: "denied",
                updatedAt: nowIso,
              };
              failedInvocations.push(failed);
              failedInvocationIds.add(failed.id);
              const cleanupKey = workerCleanupKeyOf(failed);
              if (cleanupKey) failedWorkerCleanupKeys.push(cleanupKey);
              const persistedMeta = index.workerInvocationMetaById?.[failed.id];
              const cancelEntry = buildPendingRoomCancellation({
                invocation: failed,
                reason: !ownerRemains ? "owner_left" : "participant_removed",
                createdAt: nowIso,
                triggerAuthorKind: !ownerRemains
                  ? (persistedMeta?.triggerAuthorKind ?? activeEntry?.triggerAuthorKind)
                  : "member",
                triggerAuthorId: !ownerRemains
                  ? (persistedMeta?.triggerMemberId ?? activeEntry?.triggerAuthorId)
                  : resolvedAuthor?.kind === "member"
                    ? resolvedAuthor.memberId
                    : undefined,
              });
              if (cancelEntry) failedWorkerCancellations.push(cancelEntry);
              return failed;
            });
            const nextPendingCleanupKeys =
              failedWorkerCleanupKeys.length > 0
                ? appendPendingSilentReturnCleanupKeys(
                    index.pendingSilentReturnCleanupKeys,
                    failedWorkerCleanupKeys,
                  )
                : index.pendingSilentReturnCleanupKeys;
            const nextPendingCancels =
              failedWorkerCancellations.length > 0
                ? appendPendingRoomCancellations(
                    index.pendingRoomCancellations,
                    failedWorkerCancellations,
                  )
                : index.pendingRoomCancellations;
            const {
              pendingSilentReturnCleanupKeys: _oldPending,
              pendingRoomCancellations: _oldCancels,
              ...indexRest
            } = index;
            const nextIndex = yield* writeIndex(network.id, {
              ...indexRest,
              rooms: index.rooms.map((entry) => (entry.id === room.id ? nextRoom : entry)),
              readCursors: nextCursors,
              invocations: nextInvocations,
              ...(nextPendingCleanupKeys !== undefined && nextPendingCleanupKeys.length > 0
                ? { pendingSilentReturnCleanupKeys: nextPendingCleanupKeys }
                : {}),
              ...(nextPendingCancels !== undefined && nextPendingCancels.length > 0
                ? { pendingRoomCancellations: nextPendingCancels }
                : {}),
            });
            return {
              removedIds,
              ownerRemains,
              failedInvocations,
              failedInvocationIds,
              failedWorkerCleanupKeys,
              nextRoom,
              detail: ownerRemains
                ? projectRoomDetail(nextRoom, nextIndex, directory, "owner", {
                    supportsWorkers,
                    pavraDisplayName,
                  })
                : null,
            };
          }),
        );
        if (!updated.ownerRemains) {
          yield* interruptWorkerFibers(network.id, (entry) => entry.roomId === command.roomId);
        } else if (updated.removedIds.length > 0) {
          const removedSet = new Set<string>(updated.removedIds);
          yield* interruptWorkerFibers(
            network.id,
            (entry) =>
              entry.roomId === command.roomId &&
              ((entry.triggerAuthorId !== undefined && removedSet.has(entry.triggerAuthorId)) ||
                (entry.invocationId !== undefined &&
                  updated.failedInvocationIds.has(entry.invocationId))),
          );
        }
        yield* flushPendingSilentReturnCleanupKeys(network.id, updated.failedWorkerCleanupKeys);
        if (updated.removedIds.length > 0) {
          broadcastRoomEvent(new Set(updated.removedIds), {
            type: "room.removed",
            roomId: command.roomId,
          });
        }
        const remainingTargets = new Set(updated.nextRoom.participantIds);
        for (const failedInv of updated.failedInvocations) {
          broadcastRoomEvent(remainingTargets, {
            type: "invocation.updated",
            invocation: failedInv,
          });
        }
        broadcastRoomUpsert(remainingTargets, updated.nextRoom);
        return {
          command: "updateGroupParticipants" as const,
          roomId: command.roomId,
          room: updated.detail,
        };
      }

      case "shareSideChat": {
        if (!createLimiter.consume("owner", RATE_LIMIT_CREATE_PER_DEVICE, nowMs)) {
          return yield* fail("limit");
        }
        const validParticipants = validateShareSideChatParticipants(
          command.participantIds,
          activeActorIds,
        );
        if (!validParticipants.ok) {
          return yield* fail(validParticipants.code);
        }
        // Verify sourceThreadId belongs to the owner's personal assistant conversations.
        yield* assistant.resolvePersonalConversation(command.sourceThreadId).pipe(
          // oxlint-disable-next-line t3code/require-error-cause -- Never expose internal personal-thread errors or IDs via PavraFamilyFailure.
          Effect.mapError(() => new PavraFamilyFailure({ code: "denied" })),
        );

        // Validate and load requested file snapshots outside the store lock.
        const seenFileRefs = new Set<string>();
        const preparedFiles: Array<{
          readonly meta: PavraFamilySharedFile;
          readonly bytes: Uint8Array;
        }> = [];
        for (const ref of command.files) {
          const refKey = `${ref.itemId}:${ref.attachmentId}`;
          if (seenFileRefs.has(refKey)) {
            return yield* fail("invalid");
          }
          seenFileRefs.add(refKey);
          const page = yield* threads
            .getTimelinePage(command.sourceThreadId, {
              itemId: ref.itemId,
              view: "messages",
              limit: 1,
            })
            .pipe(
              // oxlint-disable-next-line t3code/require-error-cause -- Never expose internal timeline errors or paths via PavraFamilyFailure.
              Effect.mapError(() => new PavraFamilyFailure({ code: "denied" })),
            );
          const row = page.items[0];
          if (
            !row ||
            row.sourceItemId !== ref.itemId ||
            !isLocalWorkspaceMessage(row, command.sourceThreadId)
          ) {
            return yield* fail("denied");
          }
          const { item } = row;
          if (item.type !== "assistant_message" && item.type !== "user_message") {
            return yield* fail("denied");
          }
          const attachment = item.attachments?.find((entry) => entry.id === ref.attachmentId);
          if (!attachment) {
            return yield* fail("invalid");
          }
          const resolvedPath = resolveAttachmentPath({
            attachmentsDir: config.attachmentsDir,
            attachment,
          });
          if (!resolvedPath) {
            return yield* fail("invalid");
          }
          const baseName = attachment.name.split(/[\\/]/).at(-1)?.trim() ?? "";
          const safeName = decodeDeliveryName(baseName);
          if (Option.isNone(safeName)) {
            return yield* fail("invalid");
          }
          const bytes = yield* Effect.tryPromise({
            try: () => readAttachmentSnapshotBytes(resolvedPath),
            catch: (cause) =>
              isPavraFamilyFailure(cause) ? cause : new PavraFamilyFailure({ code: "invalid" }),
          });
          const verifiedMime = sniffAndVerifySharedFileMime(bytes, attachment.mimeType);
          if (verifiedMime === null) {
            return yield* fail("invalid");
          }
          const fileId = yield* generateUuid();
          const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
          preparedFiles.push({
            meta: {
              id: fileId,
              name: safeName.value,
              mimeType: verifiedMime,
              sizeBytes: bytes.byteLength,
              sha256,
            },
            bytes,
          });
        }

        const excerpts: PavraFamilySharedExcerpt[] = [];
        for (const excerpt of command.excerpts) {
          excerpts.push({
            id: yield* generateUuid(),
            label: excerpt.label,
            text: excerpt.text,
          });
        }

        const created = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(network.id);
            if (index.rooms.length >= PAVRA_FAMILY_ROOMS_MAX) {
              return yield* fail("limit");
            }
            const newRoomId = yield* generateUuid();
            const snapshots: FamilyFileSnapshotWriteInput[] = preparedFiles.map((entry) => ({
              fileId: entry.meta.id,
              bytes: entry.bytes,
            }));
            if (snapshots.length > 0) {
              yield* Effect.tryPromise({
                try: () => store.writeFileSnapshotsAtomic(newRoomId, snapshots),
                catch: mapStoreError,
              });
            }
            // Brand-new clean topic room: zero sourceThreadId/projectId/cwd/memory refs.
            const newRoom: StoredFamilyChatRoom = {
              id: newRoomId,
              kind: "topic",
              title: command.title,
              participantIds: [...command.participantIds],
              createdBy: "owner",
              createdAt: nowIso,
              lastActivityAt: nowIso,
              lastSeq: 0,
              lastMessagePreview: null,
              assistantEnabled: command.assistantEnabled,
              readOnly: false,
              origin: {
                kind: "owner-excerpt",
                excerpts,
                files: preparedFiles.map((entry) => entry.meta),
              },
            };
            const committed = yield* Effect.gen(function* () {
              yield* writeRoomData(
                network.id,
                defaultStoredFamilyChatRoomData(network.id, newRoomId),
                new Set(),
              );
              const nextIndex = yield* writeIndex(network.id, {
                ...index,
                rooms: [...index.rooms, newRoom],
              });
              return {
                room: newRoom,
                detail: projectRoomDetail(newRoom, nextIndex, directory, "owner", {
                  supportsWorkers: false,
                  pavraDisplayName,
                }),
              };
            }).pipe(Effect.onError(() => deleteRoomStorage(newRoomId)));
            return committed;
          }),
        );

        broadcastRoomUpsert(new Set(created.room.participantIds), created.room);
        return { command: "shareSideChat" as const, room: created.detail };
      }

      case "readFile": {
        const { file, bytes } = yield* readRoomFile("owner", command.roomId, command.fileId);
        return {
          command: "readFile" as const,
          roomId: command.roomId,
          file,
          dataBase64: Buffer.from(bytes).toString("base64"),
        };
      }

      case "listAttachableWorkers": {
        if (!workerBridge) {
          return { command: "listAttachableWorkers" as const, workers: [] };
        }
        const workers = yield* workerBridge.listAttachableWorkers();
        return { command: "listAttachableWorkers" as const, workers };
      }

      case "addRoomWorker": {
        if (!workerBridge) {
          return yield* fail("unavailable");
        }
        const attachable = yield* workerBridge.getAttachableWorker(command.workerId);
        if (!attachable) {
          return yield* fail("invalid");
        }
        const updated = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(network.id);
            const room = index.rooms.find((entry) => entry.id === command.roomId);
            if (!room || !room.participantIds.includes("owner") || room.readOnly) {
              return yield* fail("denied");
            }
            if (room.kind !== "group" && room.kind !== "topic") {
              return yield* fail("denied");
            }
            const existingWorkers = room.workers ?? [];
            if (existingWorkers.some((entry) => entry.workerId === attachable.workerId)) {
              return yield* fail("conflict");
            }
            if (existingWorkers.length >= PAVRA_FAMILY_ROOM_WORKERS_MAX) {
              return yield* fail("limit");
            }
            // Single-room guard for member mentions: a worker allowed to be mentioned by family
            // members can only be attached to one room, preventing cross-room data leakage.
            const otherAttachedRooms = attachedRoomsForWorker(index, attachable.workerId);
            if (
              otherAttachedRooms.length > 0 &&
              (command.allowMemberMentions === true ||
                otherAttachedRooms.some((other) =>
                  (other.workers ?? []).some(
                    (entry) => entry.workerId === attachable.workerId && entry.allowMemberMentions,
                  ),
                ))
            ) {
              return yield* fail("conflict");
            }
            if (
              hasRoomWorkerNameCollision({
                candidateName: attachable.workerName,
                existingWorkers,
                participantIds: room.participantIds,
                resolveActorName: (actorId) => directoryById.get(actorId)?.name,
                pavraDisplayName,
              })
            ) {
              return yield* fail("conflict");
            }
            const attachedWorker: PavraFamilyRoomWorker = {
              workerId: attachable.workerId,
              workerName: attachable.workerName,
              machineName: attachable.machineName,
              allowMemberMentions: command.allowMemberMentions === true,
              joinedAfterSeq: room.lastSeq,
              joinedAt: nowIso,
            };
            const nextRoom: StoredFamilyChatRoom = {
              ...room,
              workers: [...existingWorkers, attachedWorker],
            };
            const nextIndex = yield* writeIndex(network.id, {
              ...index,
              rooms: index.rooms.map((entry) => (entry.id === room.id ? nextRoom : entry)),
            });
            return {
              room: nextRoom,
              detail: projectRoomDetail(nextRoom, nextIndex, directory, "owner", {
                supportsWorkers: true,
                pavraDisplayName,
              }),
            };
          }),
        );
        broadcastRoomUpsert(new Set(updated.room.participantIds), updated.room);
        return { command: "addRoomWorker" as const, room: updated.detail };
      }

      case "removeRoomWorker": {
        const updated = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(network.id);
            const room = index.rooms.find((entry) => entry.id === command.roomId);
            if (!room || !room.participantIds.includes("owner") || room.readOnly) {
              return yield* fail("denied");
            }
            if (room.kind !== "group" && room.kind !== "topic") {
              return yield* fail("denied");
            }
            const existingWorkers = room.workers ?? [];
            if (!existingWorkers.some((entry) => entry.workerId === command.workerId)) {
              return yield* fail("invalid");
            }
            const remainingWorkers = existingWorkers.filter(
              (entry) => entry.workerId !== command.workerId,
            );
            const { workers: _prevWorkers, ...roomWithoutWorkers } = room;
            const nextRoom: StoredFamilyChatRoom =
              remainingWorkers.length > 0
                ? { ...roomWithoutWorkers, workers: remainingWorkers }
                : roomWithoutWorkers;
            const failedInvocations: PavraFamilyInvocation[] = [];
            const failedWorkerCleanupKeys: StoredPendingSilentReturnCleanupKey[] = [];
            const failedWorkerCancellations: StoredPendingRoomCancellation[] = [];
            const nextInvocations = index.invocations.map((invocation) => {
              if (
                invocation.roomId === room.id &&
                invocation.targetKind === "worker" &&
                invocation.workerId === command.workerId &&
                (invocation.status === "queued" || invocation.status === "running")
              ) {
                const failed: PavraFamilyInvocation = {
                  ...invocation,
                  status: "failed",
                  errorCode: "denied",
                  updatedAt: nowIso,
                };
                failedInvocations.push(failed);
                const cleanupKey = workerCleanupKeyOf(failed);
                if (cleanupKey) failedWorkerCleanupKeys.push(cleanupKey);
                const activeEntry = activeWorkerFibers.get(failed.id);
                const cancelEntry = buildPendingRoomCancellation({
                  invocation: failed,
                  reason: "worker_removed",
                  createdAt: nowIso,
                  triggerAuthorKind: activeEntry?.triggerAuthorKind,
                  triggerAuthorId: activeEntry?.triggerAuthorId,
                });
                if (cancelEntry) failedWorkerCancellations.push(cancelEntry);
                return failed;
              }
              return invocation;
            });
            const nextPendingCleanupKeys =
              failedWorkerCleanupKeys.length > 0
                ? appendPendingSilentReturnCleanupKeys(
                    index.pendingSilentReturnCleanupKeys,
                    failedWorkerCleanupKeys,
                  )
                : index.pendingSilentReturnCleanupKeys;
            const nextPendingCancels =
              failedWorkerCancellations.length > 0
                ? appendPendingRoomCancellations(
                    index.pendingRoomCancellations,
                    failedWorkerCancellations,
                  )
                : index.pendingRoomCancellations;
            const {
              pendingSilentReturnCleanupKeys: _oldPending,
              pendingRoomCancellations: _oldCancels,
              ...indexRest
            } = index;
            const nextIndex = yield* writeIndex(network.id, {
              ...indexRest,
              rooms: index.rooms.map((entry) => (entry.id === room.id ? nextRoom : entry)),
              invocations: nextInvocations,
              ...(nextPendingCleanupKeys !== undefined && nextPendingCleanupKeys.length > 0
                ? { pendingSilentReturnCleanupKeys: nextPendingCleanupKeys }
                : {}),
              ...(nextPendingCancels !== undefined && nextPendingCancels.length > 0
                ? { pendingRoomCancellations: nextPendingCancels }
                : {}),
            });
            return {
              room: nextRoom,
              failedInvocations,
              failedWorkerCleanupKeys,
              detail: projectRoomDetail(nextRoom, nextIndex, directory, "owner", {
                supportsWorkers: true,
                pavraDisplayName,
              }),
            };
          }),
        );
        yield* interruptWorkerFibers(
          network.id,
          (entry) => entry.roomId === command.roomId && entry.workerId === command.workerId,
        );
        yield* flushPendingSilentReturnCleanupKeys(network.id, updated.failedWorkerCleanupKeys);
        const targets = new Set(updated.room.participantIds);
        for (const failedInv of updated.failedInvocations) {
          broadcastRoomEvent(targets, {
            type: "invocation.updated",
            invocation: failedInv,
          });
        }
        broadcastRoomUpsert(targets, updated.room);
        return { command: "removeRoomWorker" as const, room: updated.detail };
      }

      case "setRoomWorkerPermissions": {
        const updated = yield* withStoreLock(
          Effect.gen(function* () {
            const index = yield* readIndex(network.id);
            const room = index.rooms.find((entry) => entry.id === command.roomId);
            if (!room || !room.participantIds.includes("owner") || room.readOnly) {
              return yield* fail("denied");
            }
            if (room.kind !== "group" && room.kind !== "topic") {
              return yield* fail("denied");
            }
            const existingWorkers = room.workers ?? [];
            if (!existingWorkers.some((entry) => entry.workerId === command.workerId)) {
              return yield* fail("invalid");
            }
            if (
              command.allowMemberMentions &&
              attachedRoomsForWorker(index, command.workerId).length > 1
            ) {
              return yield* fail("conflict");
            }
            const nextWorkers = existingWorkers.map((entry) =>
              entry.workerId === command.workerId
                ? { ...entry, allowMemberMentions: command.allowMemberMentions }
                : entry,
            );
            const nextRoom: StoredFamilyChatRoom = {
              ...room,
              workers: nextWorkers,
            };
            const failedInvocations: PavraFamilyInvocation[] = [];
            const failedWorkerCleanupKeys: StoredPendingSilentReturnCleanupKey[] = [];
            const failedWorkerCancellations: StoredPendingRoomCancellation[] = [];
            const failedInvocationIds = new Set<string>();
            let nextInvocations = index.invocations;
            if (!command.allowMemberMentions) {
              const needsLegacyPermScan = index.invocations.some(
                (invocation) =>
                  invocation.roomId === room.id &&
                  invocation.targetKind === "worker" &&
                  invocation.workerId === command.workerId &&
                  (invocation.status === "queued" || invocation.status === "running") &&
                  index.workerInvocationMetaById?.[invocation.id]?.triggerAuthorKind === undefined,
              );
              const roomData = needsLegacyPermScan
                ? yield* readRoomData(network.id, room.id).pipe(Effect.orElseSucceed(() => null))
                : null;
              nextInvocations = index.invocations.map((invocation) => {
                if (
                  invocation.roomId !== room.id ||
                  invocation.targetKind !== "worker" ||
                  invocation.workerId !== command.workerId ||
                  (invocation.status !== "queued" && invocation.status !== "running")
                ) {
                  return invocation;
                }
                const resolvedAuthor = resolveWorkerInvocationTriggerAuthor({
                  invocation,
                  meta: index.workerInvocationMetaById?.[invocation.id],
                  roomData,
                  activeEntry: activeWorkerFibers.get(invocation.id),
                });
                // Conservatively treat unknown author provenance as member-triggered so pruned
                // triggers NEVER bypass durable cancellation when member mentions are disabled.
                if (resolvedAuthor.kind === "owner") {
                  return invocation;
                }
                const failed: PavraFamilyInvocation = {
                  ...invocation,
                  status: "failed",
                  errorCode: "denied",
                  updatedAt: nowIso,
                };
                failedInvocations.push(failed);
                failedInvocationIds.add(failed.id);
                const cleanupKey = workerCleanupKeyOf(failed);
                if (cleanupKey) failedWorkerCleanupKeys.push(cleanupKey);
                const cancelEntry = buildPendingRoomCancellation({
                  invocation: failed,
                  reason: "permission_revoked",
                  createdAt: nowIso,
                  triggerAuthorKind: "member",
                  ...(resolvedAuthor.kind === "member" && resolvedAuthor.memberId !== undefined
                    ? { triggerAuthorId: resolvedAuthor.memberId }
                    : {}),
                });
                if (cancelEntry) failedWorkerCancellations.push(cancelEntry);
                return failed;
              });
            }
            const nextPendingCleanupKeys =
              failedWorkerCleanupKeys.length > 0
                ? appendPendingSilentReturnCleanupKeys(
                    index.pendingSilentReturnCleanupKeys,
                    failedWorkerCleanupKeys,
                  )
                : index.pendingSilentReturnCleanupKeys;
            const nextPendingCancels =
              failedWorkerCancellations.length > 0
                ? appendPendingRoomCancellations(
                    index.pendingRoomCancellations,
                    failedWorkerCancellations,
                  )
                : index.pendingRoomCancellations;
            const {
              pendingSilentReturnCleanupKeys: _oldPending,
              pendingRoomCancellations: _oldCancels,
              ...indexRest
            } = index;
            const nextIndex = yield* writeIndex(network.id, {
              ...indexRest,
              rooms: index.rooms.map((entry) => (entry.id === room.id ? nextRoom : entry)),
              invocations: nextInvocations,
              ...(nextPendingCleanupKeys !== undefined && nextPendingCleanupKeys.length > 0
                ? { pendingSilentReturnCleanupKeys: nextPendingCleanupKeys }
                : {}),
              ...(nextPendingCancels !== undefined && nextPendingCancels.length > 0
                ? { pendingRoomCancellations: nextPendingCancels }
                : {}),
            });
            return {
              room: nextRoom,
              failedInvocations,
              failedInvocationIds,
              failedWorkerCleanupKeys,
              detail: projectRoomDetail(nextRoom, nextIndex, directory, "owner", {
                supportsWorkers: true,
                pavraDisplayName,
              }),
            };
          }),
        );
        if (!command.allowMemberMentions) {
          yield* interruptWorkerFibers(
            network.id,
            (entry) =>
              entry.roomId === command.roomId &&
              entry.workerId === command.workerId &&
              (entry.triggerAuthorKind !== "owner" ||
                (entry.invocationId !== undefined &&
                  updated.failedInvocationIds.has(entry.invocationId))),
          );
          yield* flushPendingSilentReturnCleanupKeys(network.id, updated.failedWorkerCleanupKeys);
        }
        const targets = new Set(updated.room.participantIds);
        for (const failedInv of updated.failedInvocations) {
          broadcastRoomEvent(targets, {
            type: "invocation.updated",
            invocation: failedInv,
          });
        }
        broadcastRoomUpsert(targets, updated.room);
        return { command: "setRoomWorkerPermissions" as const, room: updated.detail };
      }
    }
  });

  const subscribeOwnerEvents = (
    options?: PavraFamilyViewerCapabilities,
  ): Stream.Stream<PavraFamilyChatOwnerEvent, PavraFamilyFailure> =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* requireCoordinator();
        const supportsWorkers = options?.supportsWorkers === true;
        const entry = yield* Effect.acquireRelease(
          Queue.sliding<PavraFamilyChatOwnerEvent>(256).pipe(
            Effect.map((queue) => ({ queue, supportsWorkers })),
            Effect.tap((subscriber) =>
              Effect.sync(() => {
                ownerSubscribers.add(subscriber);
              }),
            ),
          ),
          (subscriber) =>
            Effect.sync(() => {
              ownerSubscribers.delete(subscriber);
            }).pipe(Effect.andThen(Queue.shutdown(subscriber.queue))),
        );
        return Stream.fromQueue(entry.queue);
      }),
    );

  const reconcileOrphans = Effect.gen(function* () {
    const network = assistant.network;
    if (network?.role !== "coordinator") return 0;
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const result = yield* withStoreLock(
      Effect.tryPromise({
        try: () => store.reconcileOrphanedInvocationsWithDetails(network.id, nowIso),
        catch: mapStoreError,
      }),
    ).pipe(
      Effect.orElseSucceed(() => ({
        count: 0,
        failedWorkerInvocations: [] as ReadonlyArray<{
          readonly invocationId: string;
          readonly workerId: string;
          readonly requestId: string;
        }>,
        recoveredCompletedWorkerDeliveries: [] as ReadonlyArray<{
          readonly invocationId: string;
          readonly workerId: string;
          readonly requestId: string;
          readonly roomId: PavraFamilyRoomId;
          readonly replyMessageId: PavraFamilyMessage["id"];
          readonly replySeq: number;
        }>,
        pendingSilentReturnCleanupKeys: [] as ReadonlyArray<StoredPendingSilentReturnCleanupKey>,
        pendingAckRoomDeliveries: [] as ReadonlyArray<StoredPendingAckRoomDelivery>,
        pendingRoomCancellations: [] as ReadonlyArray<StoredPendingRoomCancellation>,
        prunedOrphanWorkerFiles: 0,
      })),
    );
    yield* replayAllPendingRecovery(network.id);
    return result.count;
  });

  const tick = Effect.gen(function* () {
    const network = assistant.network;
    if (network?.role !== "coordinator") return;
    yield* replayAllPendingRecovery(network.id);
  });

  return PavraFamilyChat.of({
    ownerCommand,
    memberCommand,
    readRoomFile,
    subscribeOwnerEvents,
    reconcileOrphans,
    tick,
    acquirePendingWs,
    registerPendingWsDevice,
    promoteWsSession,
    releaseWsSession,
  });
});

export const layer = Layer.effect(PavraFamilyChat, make);
