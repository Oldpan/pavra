import { RegistryContext } from "@effect/atom-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import {
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { PavraFamilyError, type PavraFamilyClient } from "@t3tools/client-runtime/pavra/family";
import {
  createFamilyChatController,
  type FamilyChatController,
} from "@t3tools/client-runtime/pavra/familyChatStore";
import type {
  FamilyChatCommandResult,
  FamilyChatConnectionState,
  FamilyChatTransport,
  FamilyChatTransportListeners,
} from "@t3tools/client-runtime/pavra/familyChatTransport";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { PavraFamilySession } from "@t3tools/contracts/pavraFamily";
import type {
  PavraFamilyChatEvent,
  PavraFamilyChatOwnerCommand,
  PavraFamilyChatOwnerResult,
  PavraFamilyDirectoryEntry,
  PavraFamilyHumanActorId,
  PavraFamilyMessage,
  PavraFamilyRoomDetail,
  PavraFamilyRoomId,
  PavraFamilyRoomSummary,
} from "@t3tools/contracts/pavraFamilyChat";
import type { ServerConfig } from "@t3tools/contracts/server";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { ToastProvider } from "~/components/ui/toast";
import { SidebarProvider } from "~/components/ui/sidebar";
import { environmentCatalog } from "~/connection/catalog";
import { connectionAtomRuntime } from "~/connection/runtime";
import "~/index.css";
import { environmentPresentations } from "~/state/presentation";
import { environmentSession } from "~/state/session";
import { render } from "../../test/render";
import { PavraFamilyChatProvider, resetOwnerFamilyChatStateForTests } from "./familyChatClient";
import { FamilyChatsSidebarEntry } from "./FamilyChatsSidebarEntry";
import { PavraFamilyClientProvider } from "./FamilyContext";
import { FamilyOwnerChatsPage } from "./FamilyOwnerChatsPage";
import { FamilyShareExcerptDialog } from "./FamilyShareExcerptDialog";
import { FamilyStandalonePage } from "./FamilyStandalonePage";
import { writeStoredFamilyLocationRaw } from "./familyStorage";
import { Route as PairRoute } from "../routes/pair";

const MOBILE_VIEWPORT = { width: 412, height: 915 } as const;
const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;
const PUBKEY = new Uint8Array(32).fill(0x44);
const TEST_ORIGIN = pavraRelayOrigin("wss://family-chat.example.test", PUBKEY);
const TEST_HOST_ID = pavraHostId(PUBKEY);
const DEVICE_1_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MEMBER_2_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DIRECT_ROOM_ID = "10000000-0000-4000-8000-000000000001";
const DM_ROOM_ID = "10000000-0000-4000-8000-000000000002";
const GROUP_ROOM_ID = "10000000-0000-4000-8000-000000000003";
const TOPIC_ROOM_ID = "10000000-0000-4000-8000-000000000004";
const SHARED_TOPIC_ROOM_ID = "10000000-0000-4000-8000-000000000005";
const FILE_1_ID = "50000000-0000-4000-8000-000000000001";
const EXCERPT_1_ID = "60000000-0000-4000-8000-000000000001";
const FILE_SHA256 = "a".repeat(64);
const ISO_T1 = "2026-12-17T10:00:00.000Z";
const ISO_T2 = "2026-12-17T10:05:00.000Z";
const ISO_T3 = "2026-12-17T10:10:00.000Z";

const OWNER_ENTRY: PavraFamilyDirectoryEntry = {
  kind: "owner",
  id: "owner",
  name: "Oldpan",
  avatar: null,
};
const MEMBER_ENTRY: PavraFamilyDirectoryEntry = {
  kind: "member",
  id: MEMBER_ID,
  name: "小明",
  avatar: "🐼",
};
const MEMBER_2_ENTRY: PavraFamilyDirectoryEntry = {
  kind: "member",
  id: MEMBER_2_ID,
  name: "小红",
  avatar: "🐱",
};
const PAVRA_ACTOR = {
  kind: "pavra" as const,
  id: "pavra" as const,
  name: "Pavra",
  avatar: null,
};

const FULL_SCOPES: readonly AuthEnvironmentScope[] = [
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
];

function makeActiveMemberSession(): PavraFamilySession {
  return {
    state: "active",
    deviceId: DEVICE_1_ID,
    member: {
      id: MEMBER_ID,
      name: "小明",
      avatar: "🐼",
      joinedAt: ISO_T1,
      devices: [{ id: DEVICE_1_ID, label: "Mac", addedAt: ISO_T1 }],
    },
    invites: [],
  };
}

function makeFakeMemberApi(
  initial: PavraFamilySession = makeActiveMemberSession(),
): PavraFamilyClient {
  let session = initial;
  return {
    restore: vi.fn(async () => session),
    join: vi.fn(async () => session),
    claim: vi.fn(async () => session),
    send: vi.fn(async (action) => {
      if (action.action === "logout") {
        session = { state: "signedOut" };
      }
      return session;
    }),
    forgetLocal: vi.fn(async () => {
      session = { state: "signedOut" };
    }),
  };
}

interface FakeChatBackendOptions {
  readonly role: "member" | "owner";
  readonly initialState?: FamilyChatConnectionState;
  readonly chatSupported?: boolean;
  readonly workersSupported?: boolean;
  readonly attachableWorkers?: ReadonlyArray<{
    readonly workerId: string;
    readonly workerName: string;
    readonly machineName: string;
    readonly status: "completed" | "working" | "waiting";
    readonly kind: "project" | "sandbox";
  }>;
  readonly rooms: readonly PavraFamilyRoomDetail[];
  readonly messagesByRoomId?: Readonly<Record<string, readonly PavraFamilyMessage[]>>;
  readonly selfReadSeqByRoomId?: Readonly<Record<string, number>>;
  readonly onSendMessage?: (
    command: Extract<PavraFamilyChatOwnerCommand, { readonly command: "sendMessage" }>,
  ) => Promise<Extract<PavraFamilyChatOwnerResult, { readonly command: "sendMessage" }>>;
  readonly onShareSideChat?: (
    command: Extract<PavraFamilyChatOwnerCommand, { readonly command: "shareSideChat" }>,
  ) => Promise<Extract<PavraFamilyChatOwnerResult, { readonly command: "shareSideChat" }>>;
}

function createFakeFamilyChatHarness(options: FakeChatBackendOptions) {
  const selfActorId: PavraFamilyHumanActorId = options.role === "owner" ? "owner" : MEMBER_ID;
  const directory: readonly PavraFamilyDirectoryEntry[] = [
    OWNER_ENTRY,
    MEMBER_ENTRY,
    MEMBER_2_ENTRY,
  ];
  const roomsById = new Map<PavraFamilyRoomId, PavraFamilyRoomDetail>(
    options.rooms.map((room) => [room.id, room]),
  );
  const messagesByRoomId = new Map<PavraFamilyRoomId, Array<PavraFamilyMessage>>(
    Object.entries(options.messagesByRoomId ?? {}).map(([roomId, list]) => [roomId, [...list]]),
  );
  const listeners = new Set<FamilyChatTransportListeners>();
  const sentCommands: Array<PavraFamilyChatOwnerCommand> = [];
  const downloadedFiles: Array<{
    readonly roomId: string;
    readonly fileId: string;
    readonly expectedSha256?: string | undefined;
  }> = [];

  let state: FamilyChatConnectionState =
    options.chatSupported === false ? "unsupported" : (options.initialState ?? "connected");
  let chatSupported = options.chatSupported ?? true;
  const workersSupported = options.workersSupported ?? false;
  let seqCounter = 100;

  function toSummary(detail: PavraFamilyRoomDetail): PavraFamilyRoomSummary {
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
      ...(detail.workers && detail.workers.length > 0 ? { workers: detail.workers } : {}),
    };
  }

  function emitState(next: FamilyChatConnectionState) {
    state = next;
    chatSupported = next !== "unsupported";
    for (const listener of Array.from(listeners)) {
      listener.onStateChange?.(next);
    }
  }

  function emitEvent(event: PavraFamilyChatEvent) {
    for (const listener of Array.from(listeners)) {
      listener.onEvent?.(event);
    }
  }

  const transport: FamilyChatTransport<PavraFamilyChatOwnerCommand> = {
    role: options.role,
    getState: () => state,
    isChatSupported: () => chatSupported,
    isWorkersSupported: () => chatSupported && workersSupported,
    start: () => {
      emitState(state);
    },
    stop: () => {},
    reconnect: () => {
      emitState("connected");
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    downloadFile: async (input) => {
      downloadedFiles.push(input);
      return {
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: "text/plain",
        sha256: FILE_SHA256,
        filename: "plan.txt",
      };
    },
    send: async <C extends PavraFamilyChatOwnerCommand>(
      command: C,
    ): Promise<FamilyChatCommandResult<C>> => {
      sentCommands.push(command);
      const execute = async (): Promise<PavraFamilyChatOwnerResult> => {
        switch (command.command) {
          case "sync": {
            const readCursors = Object.entries(options.selfReadSeqByRoomId ?? {}).map(
              ([roomId, lastReadSeq]) => ({
                roomId,
                lastReadSeq,
                readAt: ISO_T1,
              }),
            );
            return {
              command: "sync",
              selfActorId,
              directory,
              rooms: [...roomsById.values()].map(toSummary),
              readCursors,
              activeInvocations: [],
            };
          }
          case "getMessages": {
            const room = roomsById.get(command.roomId);
            if (!room) throw new PavraFamilyError({ code: "denied" });
            return {
              command: "getMessages",
              room,
              messages: [...(messagesByRoomId.get(command.roomId) ?? [])],
              invocations: [],
              hasMore: false,
              nextBeforeSeq: null,
            };
          }
          case "sendMessage": {
            if (options.onSendMessage) {
              return await options.onSendMessage(command);
            }
            const room = roomsById.get(command.roomId);
            if (!room) throw new PavraFamilyError({ code: "denied" });
            seqCounter += 1;
            const author = selfActorId === "owner" ? OWNER_ENTRY : MEMBER_ENTRY;
            const created: PavraFamilyMessage = {
              id: `70000000-0000-4000-8000-${String(seqCounter).padStart(12, "0")}`,
              roomId: command.roomId,
              seq: seqCounter,
              clientMessageId: command.clientMessageId,
              author,
              text: command.text,
              mentions: command.mentions.map((mention) => ({
                target: mention.target,
                displayLabel:
                  mention.target.kind === "human"
                    ? (directory.find(
                        (entry) =>
                          mention.target.kind === "human" && entry.id === mention.target.actorId,
                      )?.name ?? "User")
                    : mention.target.kind === "worker"
                      ? (room.workers?.find(
                          (worker) =>
                            mention.target.kind === "worker" &&
                            worker.workerId === mention.target.workerId,
                        )?.workerName ?? "Worker")
                      : "Pavra",
                ...(mention.offset !== undefined && mention.length !== undefined
                  ? { offset: mention.offset, length: mention.length }
                  : {}),
              })),
              replyToMessageId: command.replyToMessageId ?? null,
              invocationId: null,
              createdAt: ISO_T3,
            };
            const list = messagesByRoomId.get(command.roomId) ?? [];
            list.push(created);
            messagesByRoomId.set(command.roomId, list);
            roomsById.set(command.roomId, {
              ...room,
              lastSeq: created.seq,
              lastActivityAt: created.createdAt,
              lastMessagePreview: created.text.slice(0, 120),
            });
            return {
              command: "sendMessage",
              message: created,
              invocation: null,
              deduplicated: false,
            };
          }
          case "markRead":
            return {
              command: "markRead",
              roomId: command.roomId,
              lastReadSeq: command.lastReadSeq,
              readAt: ISO_T3,
            };
          case "setAssistantEnabled": {
            const room = roomsById.get(command.roomId);
            if (!room) throw new PavraFamilyError({ code: "denied" });
            const nextCandidates = room.mentionCandidates.filter((c) => c.target.kind !== "pavra");
            if (command.enabled) {
              nextCandidates.push({
                target: { kind: "pavra", targetId: "pavra" },
                label: "Pavra",
                avatar: null,
                invocable: true,
              });
            }
            const updated: PavraFamilyRoomDetail = {
              ...room,
              assistantEnabled: command.enabled,
              mentionCandidates: nextCandidates,
            };
            roomsById.set(command.roomId, updated);
            return {
              command: "setAssistantEnabled",
              room: updated,
            };
          }
          case "shareSideChat": {
            if (options.onShareSideChat) {
              return await options.onShareSideChat(command);
            }
            const createdRoom: PavraFamilyRoomDetail = {
              id: SHARED_TOPIC_ROOM_ID,
              kind: "topic",
              title: command.title,
              participantIds: command.participantIds,
              createdBy: "owner",
              createdAt: ISO_T3,
              lastActivityAt: ISO_T3,
              lastSeq: 0,
              lastMessagePreview: null,
              assistantEnabled: command.assistantEnabled,
              readOnly: false,
              originSummary: {
                kind: "owner-excerpt",
                excerptCount: command.excerpts.length,
                fileCount: command.files.length,
              },
              origin: {
                kind: "owner-excerpt",
                excerpts: command.excerpts.map((item, idx) => ({
                  id: `60000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
                  label: item.label,
                  text: item.text,
                })),
                files: [],
              },
              readCursors: [],
              mentionCandidates: [],
            };
            roomsById.set(createdRoom.id, createdRoom);
            return {
              command: "shareSideChat",
              room: createdRoom,
            };
          }
          case "createGroup": {
            const newId = "88888888-8888-4888-8888-888888888888";
            const createdRoom: PavraFamilyRoomDetail = {
              id: newId,
              kind: "group",
              title: command.title,
              participantIds: command.participantIds,
              createdBy: selfActorId,
              createdAt: ISO_T3,
              lastActivityAt: ISO_T3,
              lastSeq: 0,
              lastMessagePreview: null,
              assistantEnabled: false,
              readOnly: false,
              originSummary: null,
              origin: null,
              readCursors: [],
              mentionCandidates: [],
            };
            roomsById.set(newId, createdRoom);
            return { command: "createGroup", room: createdRoom };
          }
          case "listAttachableWorkers": {
            return {
              command: "listAttachableWorkers",
              workers: [...(options.attachableWorkers ?? [])],
            };
          }
          case "addRoomWorker": {
            const room = roomsById.get(command.roomId);
            const target = (options.attachableWorkers ?? []).find(
              (w) => w.workerId === command.workerId,
            );
            if (!room || !target) throw new PavraFamilyError({ code: "invalid" });
            const nextWorkers = [
              ...(room.workers ?? []),
              {
                workerId: target.workerId,
                workerName: target.workerName,
                machineName: target.machineName,
                allowMemberMentions: command.allowMemberMentions === true,
                joinedAfterSeq: room.lastSeq,
                joinedAt: ISO_T3,
              },
            ];
            const updated: PavraFamilyRoomDetail = {
              ...room,
              workers: nextWorkers,
              mentionCandidates: [
                ...room.mentionCandidates,
                {
                  target: { kind: "worker", workerId: target.workerId },
                  label: target.workerName,
                  avatar: null,
                  invocable: true,
                  machineName: target.machineName,
                },
              ],
            };
            roomsById.set(command.roomId, updated);
            return { command: "addRoomWorker", room: updated };
          }
          case "setRoomWorkerPermissions": {
            const room = roomsById.get(command.roomId);
            if (!room) throw new PavraFamilyError({ code: "denied" });
            const updated: PavraFamilyRoomDetail = {
              ...room,
              workers: (room.workers ?? []).map((w) =>
                w.workerId === command.workerId
                  ? { ...w, allowMemberMentions: command.allowMemberMentions }
                  : w,
              ),
            };
            roomsById.set(command.roomId, updated);
            return { command: "setRoomWorkerPermissions", room: updated };
          }
          case "removeRoomWorker": {
            const room = roomsById.get(command.roomId);
            if (!room) throw new PavraFamilyError({ code: "denied" });
            const remaining = (room.workers ?? []).filter((w) => w.workerId !== command.workerId);
            const { workers: _prev, ...rest } = room;
            const updated: PavraFamilyRoomDetail = {
              ...rest,
              ...(remaining.length > 0 ? { workers: remaining } : {}),
              mentionCandidates: room.mentionCandidates.filter(
                (c) => !(c.target.kind === "worker" && c.target.workerId === command.workerId),
              ),
            };
            roomsById.set(command.roomId, updated);
            return { command: "removeRoomWorker", room: updated };
          }
          default:
            throw new PavraFamilyError({ code: "invalid" });
        }
      };
      return (await execute()) as FamilyChatCommandResult<C>;
    },
  };

  function createController(onRevoked?: () => void): FamilyChatController {
    return createFamilyChatController({
      transport,
      readDebounceMs: 10,
      maxTransientRetries: 0,
      ...(onRevoked ? { onRevoked } : {}),
    });
  }

  return {
    transport,
    sentCommands,
    downloadedFiles,
    emitState,
    emitEvent,
    createController,
  };
}

function makeStandardRooms(): readonly PavraFamilyRoomDetail[] {
  const directPavra: PavraFamilyRoomDetail = {
    id: DIRECT_ROOM_ID,
    kind: "direct-pavra",
    title: "Pavra",
    participantIds: [MEMBER_ID],
    createdBy: MEMBER_ID,
    createdAt: ISO_T1,
    lastActivityAt: ISO_T1,
    lastSeq: 1,
    lastMessagePreview: "How can I help today?",
    assistantEnabled: true,
    readOnly: false,
    originSummary: null,
    origin: null,
    readCursors: [],
    mentionCandidates: [
      {
        target: { kind: "pavra", targetId: "pavra" },
        label: "Pavra",
        avatar: null,
        invocable: true,
      },
    ],
  };

  const dmRoom: PavraFamilyRoomDetail = {
    id: DM_ROOM_ID,
    kind: "dm",
    title: "Oldpan",
    participantIds: ["owner", MEMBER_ID],
    createdBy: MEMBER_ID,
    createdAt: ISO_T1,
    lastActivityAt: ISO_T3,
    lastSeq: 2,
    lastMessagePreview: "Dinner at 7?",
    assistantEnabled: false,
    readOnly: false,
    originSummary: null,
    origin: null,
    readCursors: [{ actorId: "owner", lastReadSeq: 1, readAt: ISO_T1 }],
    mentionCandidates: [
      {
        target: { kind: "human", actorId: "owner" },
        label: "Oldpan",
        avatar: null,
        invocable: false,
      },
    ],
  };

  const groupRoom: PavraFamilyRoomDetail = {
    id: GROUP_ROOM_ID,
    kind: "group",
    title: "Family Home",
    participantIds: ["owner", MEMBER_ID, MEMBER_2_ID],
    createdBy: "owner",
    createdAt: ISO_T1,
    lastActivityAt: ISO_T2,
    lastSeq: 2,
    lastMessagePreview: "Welcome everyone",
    assistantEnabled: true,
    readOnly: false,
    originSummary: null,
    origin: null,
    readCursors: [{ actorId: MEMBER_2_ID, lastReadSeq: 2, readAt: ISO_T2 }],
    mentionCandidates: [
      {
        target: { kind: "human", actorId: "owner" },
        label: "Oldpan",
        avatar: null,
        invocable: false,
      },
      {
        target: { kind: "human", actorId: MEMBER_2_ID },
        label: "小红",
        avatar: "🐱",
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

  const topicRoom: PavraFamilyRoomDetail = {
    id: TOPIC_ROOM_ID,
    kind: "topic",
    title: "Shared Itinerary",
    participantIds: ["owner", MEMBER_ID],
    createdBy: "owner",
    createdAt: ISO_T1,
    lastActivityAt: ISO_T1,
    lastSeq: 0,
    lastMessagePreview: null,
    assistantEnabled: false,
    readOnly: false,
    originSummary: {
      kind: "owner-excerpt",
      excerptCount: 1,
      fileCount: 1,
    },
    origin: {
      kind: "owner-excerpt",
      excerpts: [
        {
          id: EXCERPT_1_ID,
          label: "Pavra",
          text: "Flight departs at 09:30 from Terminal 2.",
        },
      ],
      files: [
        {
          id: FILE_1_ID,
          name: "plan.txt",
          mimeType: "text/plain",
          sizeBytes: 24,
          sha256: FILE_SHA256,
        },
      ],
    },
    readCursors: [],
    mentionCandidates: [
      {
        target: { kind: "human", actorId: "owner" },
        label: "Oldpan",
        avatar: null,
        invocable: false,
      },
    ],
  };

  return [directPavra, dmRoom, groupRoom, topicRoom];
}

function makeOwnerTestRegistry(options: {
  readonly chatSupported: boolean;
  readonly workersSupported?: boolean;
}) {
  const sparkId = EnvironmentId.make("env-spark-chat");

  const serverConfig: Pick<
    ServerConfig,
    "pavraHost" | "pavraFamily" | "pavraFamilyChat" | "pavraFamilyWorkers"
  > = {
    pavraHost: {
      id: TEST_HOST_ID,
      name: "Spark",
      role: "coordinator",
    },
    pavraFamily: true,
    ...(options.chatSupported ? { pavraFamilyChat: true as const } : {}),
    ...(options.workersSupported ? { pavraFamilyWorkers: true as const } : {}),
  };

  const sessionState: AuthSessionState = {
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["dpop-access-token"],
      sessionCookieName: "t3_session",
    },
    permissions: FULL_SCOPES,
  };

  const target = new PrimaryConnectionTarget({
    environmentId: sparkId,
    label: "Spark",
    httpBaseUrl: "http://127.0.0.1:1",
    wsBaseUrl: "ws://127.0.0.1:1/ws",
  });

  const presentation: EnvironmentPresentation = {
    entry: {
      target,
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    serverConfig: serverConfig as EnvironmentPresentation["serverConfig"],
    refusedRouteIds: [],
  };

  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (targetId, effect) =>
    targetId === sparkId
      ? SubscriptionRef.make(Option.some({} as never)).pipe(
          Effect.flatMap((sessionRef) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, {
              target,
              session: sessionRef,
            } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
          ),
        )
      : Effect.fail(
          new EnvironmentRegistry.EnvironmentNotRegisteredError({ environmentId: targetId }),
        );

  const envRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

  const runtimeContext = Context.make(EnvironmentRegistry.EnvironmentRegistry, envRegistry);
  const atoms: Array<Atom.Atom<unknown>> = [];
  const seed = <A,>(atom: Atom.Atom<A>, value: A, skipInitialRun = false) => {
    atoms.push(atom);
    return skipInitialRun
      ? Atom.initialValue(atom, value, { skipInitialRun: true })
      : Atom.initialValue(atom, value);
  };

  const registry = AtomRegistry.make({
    initialValues: [
      seed(connectionAtomRuntime, AsyncResult.success(runtimeContext as never), true),
      seed(
        environmentCatalog.catalogAtom,
        AsyncResult.success({ isReady: true, entries: new Map([[sparkId, presentation.entry]]) }),
        true,
      ),
      seed(
        environmentPresentations.presentationsAtom,
        new Map<EnvironmentId, EnvironmentPresentation>([[sparkId, presentation]]),
      ),
      seed(environmentSession.sessionStateAtom(sparkId), AsyncResult.success(sessionState), true),
    ],
  });
  const unmounts = atoms.map((atom) => registry.mount(atom));

  return {
    sparkId,
    registry,
    [Symbol.dispose]() {
      for (const unmount of unmounts) unmount();
      registry.dispose();
    },
  };
}

describe("FamilyChat Web UI", () => {
  it("renders the member 3-tab shell, Tasks CTA to Direct Pavra, Me tab links, and Chinese copy on 412x915", async () => {
    await page.viewport(MOBILE_VIEWPORT.width, MOBILE_VIEWPORT.height);
    const rooms = makeStandardRooms();
    const harness = createFakeFamilyChatHarness({
      role: "member",
      rooms,
      messagesByRoomId: {
        [DIRECT_ROOM_ID]: [
          {
            id: "20000000-0000-4000-8000-000000000001",
            roomId: DIRECT_ROOM_ID,
            seq: 1,
            clientMessageId: null,
            author: PAVRA_ACTOR,
            text: "How can I help today?",
            mentions: [],
            replyToMessageId: null,
            invocationId: null,
            createdAt: ISO_T1,
          },
        ],
      },
      selfReadSeqByRoomId: { [DM_ROOM_ID]: 1 },
    });

    await using screen = await render(
      <ToastProvider>
        <PavraFamilyClientProvider
          client={makeFakeMemberApi()}
          readStoredLocation={() => ({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID })}
        >
          <PavraFamilyChatProvider
            createMemberController={({ onRevoked }) => harness.createController(onRevoked)}
          >
            <FamilyStandalonePage />
          </PavraFamilyChatProvider>
        </PavraFamilyClientProvider>
      </ToastProvider>,
      { router: "/family" },
    );

    await expect.element(screen.getByRole("tab", { name: /Chats/i })).toBeVisible();
    await expect.element(screen.getByRole("tab", { name: "Tasks" })).toBeVisible();
    await expect.element(screen.getByRole("tab", { name: "Me" })).toBeVisible();
    await expect.element(screen.getByText("Family Home")).toBeVisible();
    await expect.element(screen.getByText("Shared Itinerary")).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(MOBILE_VIEWPORT.width + 1);

    // Filter chips: Groups & Topics
    await userEvent.click(screen.getByRole("tab", { name: "Groups" }));
    await expect.element(screen.getByText("Family Home")).toBeVisible();
    await expect.element(screen.getByText("Shared Itinerary")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: "Topics" }));
    await expect.element(screen.getByText("Shared Itinerary")).toBeVisible();
    await expect.element(screen.getByText("Family Home")).not.toBeInTheDocument();

    // Tasks tab shows Phase 3 readiness shell and Ask Pavra CTA opens Direct Pavra
    await userEvent.click(screen.getByRole("tab", { name: "Tasks" }));
    await expect
      .element(screen.getByText(/Tasks requested through Pavra or authorized machine supervisors/i))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Ask Pavra" }));
    await expect
      .element(screen.getByRole("article").getByText("How can I help today?"))
      .toBeVisible();

    // Return to list and inspect Me tab (profile + Add environment link)
    const mobileBackButton = screen.getByRole("button", { name: "Back" });
    await expect.element(mobileBackButton).toBeVisible();
    await userEvent.click(mobileBackButton);
    await userEvent.click(screen.getByRole("tab", { name: "Me" }));
    await expect.element(screen.getByRole("heading", { name: "小明" })).toBeVisible();
    const addEnvironmentLink = screen.getByRole("link", { name: "Add environment" });
    await expect.element(addEnvironmentLink).toBeVisible();
    await expect.element(addEnvironmentLink).toHaveAttribute("href", "/pair?addEnvironment=1");
    await expect.element(screen.getByRole("link", { name: "Open Connections" })).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(MOBILE_VIEWPORT.width + 1);

    // Chinese locale renders translated 3-tab labels
    await using zhScreen = await render(
      <ToastProvider>
        <PavraFamilyClientProvider
          client={makeFakeMemberApi()}
          readStoredLocation={() => ({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID })}
        >
          <PavraFamilyChatProvider
            createMemberController={({ onRevoked }) => harness.createController(onRevoked)}
          >
            <FamilyStandalonePage />
          </PavraFamilyChatProvider>
        </PavraFamilyClientProvider>
      </ToastProvider>,
      { router: "/family", locale: "zh" },
    );
    await expect.element(zhScreen.getByRole("tab", { name: /聊天/ })).toBeVisible();
    await expect.element(zhScreen.getByRole("tab", { name: "任务" })).toBeVisible();
    await expect.element(zhScreen.getByRole("tab", { name: "我的" })).toBeVisible();
  });

  it("enforces explicit @Pavra mention picker, rejects raw @Pavra/email/code mentions, and prevents XSS", async () => {
    await page.viewport(DESKTOP_VIEWPORT.width, DESKTOP_VIEWPORT.height);
    const rooms = makeStandardRooms();
    const xssPayload =
      '<img src=x onerror="window.__familyXss=1"><script>window.__familyXss=2</script>';
    const harness = createFakeFamilyChatHarness({
      role: "member",
      rooms,
      messagesByRoomId: {
        [DM_ROOM_ID]: [
          {
            id: "20000000-0000-4000-8000-000000000010",
            roomId: DM_ROOM_ID,
            seq: 1,
            clientMessageId: null,
            author: OWNER_ENTRY,
            text: xssPayload,
            mentions: [],
            replyToMessageId: null,
            invocationId: null,
            createdAt: ISO_T1,
          },
          {
            id: "20000000-0000-4000-8000-000000000011",
            roomId: DM_ROOM_ID,
            seq: 2,
            clientMessageId: null,
            author: OWNER_ENTRY,
            text: "Dinner at 7?",
            mentions: [],
            replyToMessageId: null,
            invocationId: null,
            createdAt: ISO_T3,
          },
        ],
        [GROUP_ROOM_ID]: [
          {
            id: "20000000-0000-4000-8000-000000000020",
            roomId: GROUP_ROOM_ID,
            seq: 1,
            clientMessageId: null,
            author: OWNER_ENTRY,
            text: "Welcome @小明",
            mentions: [
              {
                target: { kind: "human", actorId: MEMBER_ID },
                displayLabel: "小明",
                offset: 8,
                length: 3,
              },
            ],
            replyToMessageId: null,
            invocationId: null,
            createdAt: ISO_T1,
          },
        ],
      },
      selfReadSeqByRoomId: { [DM_ROOM_ID]: 1 },
    });

    await using screen = await render(
      <PavraFamilyClientProvider
        client={makeFakeMemberApi()}
        readStoredLocation={() => ({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID })}
      >
        <PavraFamilyChatProvider
          createMemberController={({ onRevoked }) => harness.createController(onRevoked)}
        >
          <FamilyStandalonePage />
        </PavraFamilyChatProvider>
      </PavraFamilyClientProvider>,
      { router: "/family" },
    );

    // 1. Open human 1:1 DM: verify Back button is hidden on >= md 2-pane desktop layout, XSS payload renders strictly as plain text, and New messages divider appears
    await userEvent.click(screen.getByRole("button", { name: /Oldpan/i }));
    const desktopBackButton = screen.container.querySelector('button[aria-label="Back"]');
    expect(desktopBackButton).not.toBeNull();
    expect(getComputedStyle(desktopBackButton!).display).toBe("none");
    await expect.element(page.elementLocator(desktopBackButton!)).not.toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Back" })).not.toBeInTheDocument();
    await expect.element(screen.getByText(xssPayload)).toBeVisible();
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect((window as unknown as { __familyXss?: unknown }).__familyXss).toBeUndefined();
    await expect.element(screen.getByRole("separator", { name: "New messages" })).toBeVisible();

    // In 1:1 DM, @Pavra is NEVER in mention picker
    const dmInput = screen.getByLabelText("Family chat message");
    await userEvent.click(screen.getByRole("button", { name: "Mention someone" }));
    await expect
      .element(screen.getByRole("listbox", { name: "Mention someone in this room" }))
      .toBeVisible();
    await expect.element(screen.getByRole("option", { name: /Pavra/i })).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");

    // Typing raw @Pavra, email, path, and inline code sends mentions: []
    await userEvent.fill(dmInput, "Raw @Pavra test alice@pavra.example src/@types `@Pavra`");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));

    await vi.waitFor(() => {
      const sent = harness.sentCommands.filter((cmd) => cmd.command === "sendMessage");
      expect(sent).toHaveLength(1);
      expect(sent[0]?.mentions).toEqual([]);
    });

    // 2. Open Group with assistantEnabled: true -> pick @Pavra explicitly from picker
    await userEvent.click(screen.getByRole("button", { name: /Family Home/i }));
    const groupInput = screen.getByLabelText("Family chat message");
    await userEvent.fill(groupInput, "Hey @");
    await expect
      .element(screen.getByRole("listbox", { name: "Mention someone in this room" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("option", { name: /Pavra/i }));

    // Visible removable Mentioning chip appears
    await expect.element(screen.getByLabelText("Mentioning")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Remove mention Pavra" }))
      .toBeVisible();
    await userEvent.type(groupInput, "plan dinner");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));

    await vi.waitFor(() => {
      const sent = harness.sentCommands.filter((cmd) => cmd.command === "sendMessage");
      expect(sent).toHaveLength(2);
      const groupSend = sent[1]!;
      expect(groupSend.mentions).toEqual([
        {
          target: { kind: "pavra", targetId: "pavra" },
          offset: 4,
          length: 6,
        },
      ]);
      // Client input must never stamp displayLabel
      expect("displayLabel" in groupSend.mentions[0]!).toBe(false);
    });

    // 3. Shared excerpt quote card + safe file download
    await userEvent.click(screen.getByRole("button", { name: /Shared Itinerary/i }));
    await expect
      .element(screen.getByText("Flight departs at 09:30 from Terminal 2."))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Download plan.txt" }));
    await vi.waitFor(() => {
      expect(harness.downloadedFiles).toEqual([
        expect.objectContaining({
          roomId: TOPIC_ROOM_ID,
          fileId: FILE_1_ID,
          expectedSha256: FILE_SHA256,
        }),
      ]);
    });
  });

  it("handles read receipts, offline outbox retry/discard, revocation wipe, StrictMode remount, and Phase 2 unsupported degradation", async () => {
    await page.viewport(DESKTOP_VIEWPORT.width, DESKTOP_VIEWPORT.height);
    let failFirstSend = true;
    const rooms = makeStandardRooms();
    const harness = createFakeFamilyChatHarness({
      role: "member",
      rooms,
      messagesByRoomId: {
        [GROUP_ROOM_ID]: [
          {
            id: "20000000-0000-4000-8000-000000000030",
            roomId: GROUP_ROOM_ID,
            seq: 2,
            clientMessageId: null,
            author: MEMBER_ENTRY,
            text: "Hello group!",
            mentions: [],
            replyToMessageId: null,
            invocationId: null,
            createdAt: ISO_T2,
          },
        ],
      },
      onSendMessage: async (command) => {
        if (failFirstSend) {
          failFirstSend = false;
          throw new PavraFamilyError({ code: "limit" });
        }
        return {
          command: "sendMessage",
          message: {
            id: "20000000-0000-4000-8000-000000000031",
            roomId: command.roomId,
            seq: 3,
            clientMessageId: command.clientMessageId,
            author: MEMBER_ENTRY,
            text: command.text,
            mentions: [],
            replyToMessageId: null,
            invocationId: null,
            createdAt: ISO_T3,
          },
          invocation: null,
          deduplicated: false,
        };
      },
    });

    // StrictMode mount -> unmount -> remount safety
    const memberApi = makeFakeMemberApi();
    const forgetLocalSpy = vi.spyOn(memberApi, "forgetLocal");
    await using screen = await render(
      <StrictMode>
        <PavraFamilyClientProvider
          client={memberApi}
          readStoredLocation={() => ({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID })}
        >
          <PavraFamilyChatProvider
            createMemberController={({ onRevoked }) => harness.createController(onRevoked)}
          >
            <FamilyStandalonePage />
          </PavraFamilyChatProvider>
        </PavraFamilyClientProvider>
      </StrictMode>,
      { router: "/family" },
    );

    await userEvent.click(screen.getByRole("button", { name: /Family Home/i }));

    // Read by 1 popover in group room
    await userEvent.click(screen.getByRole("button", { name: /Read by 1/i }));
    await expect.element(page.getByText("小红")).toBeVisible();
    await userEvent.keyboard("{Escape}");

    // Outbox failure -> Retry reuses exact clientMessageId
    const input = screen.getByLabelText("Family chat message");
    await userEvent.fill(input, "Retriable draft");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));

    await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Delete draft" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));

    await vi.waitFor(() => {
      const sends = harness.sentCommands.filter((cmd) => cmd.command === "sendMessage");
      expect(sends).toHaveLength(2);
      expect(sends[0]?.clientMessageId).toBe(sends[1]?.clientMessageId);
    });
    await expect.element(screen.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();

    // Queue while offline + Delete draft
    harness.emitState("offline");
    await userEvent.fill(input, "Offline draft");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await expect.element(screen.getByText("Waiting for connection…")).toBeVisible();

    // Revocation event immediately wipes chat, clears persisted local storage, and returns to signed-out notice
    harness.emitEvent({ type: "revoked" });
    await expect.element(screen.getByText(/Access on this device was revoked/i)).toBeVisible();
    await expect.element(screen.getByText("Offline draft")).not.toBeInTheDocument();
    await vi.waitFor(() => {
      expect(forgetLocalSpy).toHaveBeenCalledTimes(1);
    });

    // Phase 2 coordinator degradation: chatSupported: false notice while Me tab keeps working
    const phase2Harness = createFakeFamilyChatHarness({
      role: "member",
      rooms: [],
      chatSupported: false,
    });
    await using p2Screen = await render(
      <PavraFamilyClientProvider
        client={makeFakeMemberApi()}
        readStoredLocation={() => ({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID })}
      >
        <PavraFamilyChatProvider
          createMemberController={({ onRevoked }) => phase2Harness.createController(onRevoked)}
        >
          <FamilyStandalonePage />
        </PavraFamilyChatProvider>
      </PavraFamilyClientProvider>,
      { router: "/family" },
    );
    await expect.element(p2Screen.getByText("Update coordinator for family chat.")).toBeVisible();
    await userEvent.click(p2Screen.getByRole("tab", { name: "Me" }));
    await expect.element(p2Screen.getByRole("heading", { name: "小明" })).toBeVisible();
  });

  it("gates owner sidebar entry, toggles group assistantEnabled, and enforces safe shareSideChat confirmation", async () => {
    await page.viewport(DESKTOP_VIEWPORT.width, DESKTOP_VIEWPORT.height);
    resetOwnerFamilyChatStateForTests();

    // 1. Sidebar entry is hidden when coordinator does not support family chat
    {
      using oldOwner = makeOwnerTestRegistry({ chatSupported: false });
      await using hiddenScreen = await render(
        <RegistryContext.Provider value={oldOwner.registry}>
          <SidebarProvider>
            <FamilyChatsSidebarEntry />
          </SidebarProvider>
        </RegistryContext.Provider>,
        { router: "/" },
      );
      await expect
        .element(hiddenScreen.getByRole("button", { name: /Family chats/i }))
        .not.toBeInTheDocument();
    }

    // 2. Sidebar entry displays unread badge when coordinator supports family chat
    const groupOff: PavraFamilyRoomDetail = {
      ...makeStandardRooms()[2]!,
      assistantEnabled: false,
      mentionCandidates: [
        {
          target: { kind: "human", actorId: MEMBER_ID },
          label: "小明",
          avatar: "🐼",
          invocable: false,
        },
      ],
    };
    const ownerHarness = createFakeFamilyChatHarness({
      role: "owner",
      rooms: [groupOff],
      selfReadSeqByRoomId: { [GROUP_ROOM_ID]: 0 },
    });
    const sharedController = ownerHarness.createController();
    sharedController.start();

    using ownerEnv = makeOwnerTestRegistry({ chatSupported: true });
    await using sidebarScreen = await render(
      <RegistryContext.Provider value={ownerEnv.registry}>
        <PavraFamilyChatProvider
          acquireOwnerController={() => ({
            controller: sharedController,
            release: () => {},
          })}
        >
          <SidebarProvider>
            <FamilyChatsSidebarEntry />
          </SidebarProvider>
        </PavraFamilyChatProvider>
      </RegistryContext.Provider>,
      { router: "/" },
    );

    await expect
      .element(sidebarScreen.getByRole("button", { name: /Family chats/i }))
      .toBeVisible();
    await expect.element(sidebarScreen.getByText("2")).toBeVisible();

    // 3. Owner FamilyOwnerChatsPage: toggle assistantEnabled in Group Info sheet
    await using pageScreen = await render(
      <RegistryContext.Provider value={ownerEnv.registry}>
        <PavraFamilyChatProvider
          acquireOwnerController={() => ({
            controller: sharedController,
            release: () => {},
          })}
        >
          <SidebarProvider>
            <FamilyOwnerChatsPage />
          </SidebarProvider>
        </PavraFamilyChatProvider>
      </RegistryContext.Provider>,
      { router: "/family-chats" },
    );

    await userEvent.click(pageScreen.getByRole("button", { name: /Family Home/i }));
    await userEvent.click(pageScreen.getByRole("button", { name: "Room info" }));
    const toggle = page.getByRole("switch", { name: "Allow Pavra to reply in this group" });
    await expect.element(toggle).toHaveAttribute("aria-checked", "false");
    await userEvent.click(toggle);

    await vi.waitFor(() => {
      expect(ownerHarness.sentCommands).toContainEqual({
        command: "setAssistantEnabled",
        roomId: GROUP_ROOM_ID,
        enabled: true,
      });
    });

    // Stale composer mention pruning: pick @Pavra while enabled, then disable assistantEnabled mid-draft
    await userEvent.keyboard("{Escape}");
    const ownerInput = pageScreen.getByLabelText("Family chat message");
    await userEvent.click(ownerInput);
    await userEvent.keyboard("@Pav");
    await userEvent.click(pageScreen.getByRole("option", { name: /Pavra/i }));
    await expect
      .element(pageScreen.getByRole("button", { name: "Remove mention Pavra" }))
      .toBeVisible();

    ownerHarness.emitEvent({
      type: "room.upsert",
      room: {
        ...groupOff,
        assistantEnabled: false,
      },
    });
    await expect
      .element(pageScreen.getByRole("button", { name: "Remove mention Pavra" }))
      .not.toBeInTheDocument();
    await userEvent.click(pageScreen.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => {
      const sent = ownerHarness.sentCommands.find((cmd) => cmd.command === "sendMessage");
      expect(sent).toBeDefined();
      expect(sent?.mentions).toEqual([]);
    });

    // 4. Owner safe "Share to family topic" confirmation flow
    const onShared = vi.fn();
    const onClose = vi.fn();
    const sideThreadId = ThreadId.make("pavra-side-1");
    const delegatedThreadId = ThreadId.make("pavra-work-child");
    const sideThreadItems: readonly OrchestrationV2ProjectedTurnItem[] = [
      {
        position: 0,
        visibility: "local",
        sourceItemId: "item-1" as never,
        sourceThreadId: sideThreadId,
        item: {
          id: "item-1" as never,
          threadId: sideThreadId,
          type: "user_message",
          status: "completed",
          messageId: "msg-private" as never,
          text: "Private question with secret context",
          attachments: [],
        } as never,
      },
      {
        position: 1,
        visibility: "local",
        sourceItemId: "item-2" as never,
        sourceThreadId: sideThreadId,
        item: {
          id: "item-2" as never,
          threadId: sideThreadId,
          type: "assistant_message",
          status: "completed",
          messageId: "msg-answer" as never,
          text: "Clean summary safe to share with family.",
          streaming: false,
          attachments: [
            {
              id: "att-1" as never,
              type: "image",
              name: "itinerary.png",
              mimeType: "image/png",
              sizeBytes: 1024,
            },
            {
              id: "att-svg" as never,
              type: "image",
              name: "unsafe.svg",
              mimeType: "image/svg+xml",
              sizeBytes: 512,
            },
          ],
        } as never,
      },
      {
        position: 2,
        visibility: "local",
        sourceItemId: "item-delegated" as never,
        sourceThreadId: delegatedThreadId,
        item: {
          id: "item-delegated" as never,
          threadId: delegatedThreadId,
          type: "assistant_message",
          status: "completed",
          messageId: "msg-delegated" as never,
          text: "Secret delegated workspace output",
          streaming: false,
          attachments: [
            {
              id: "att-delegated" as never,
              type: "image",
              name: "secret-work.png",
              mimeType: "image/png",
              sizeBytes: 1024,
            },
          ],
        } as never,
      },
    ];

    await using _shareScreen = await render(
      <ToastProvider>
        <RegistryContext.Provider value={ownerEnv.registry}>
          <FamilyShareExcerptDialog
            environmentId={ownerEnv.sparkId}
            sourceThreadId={sideThreadId}
            initialTitle="Weekend Trip"
            initialMessageId="msg-answer"
            itemsOverride={sideThreadItems}
            controllerOverride={sharedController}
            onShared={onShared}
            onClose={onClose}
          />
        </RegistryContext.Provider>
      </ToastProvider>,
      { router: "/" },
    );

    // Unsafe SVG and delegated cross-thread items/files are excluded; allowlisted PNG is unchecked by default
    await expect.element(page.getByText("itinerary.png")).toBeVisible();
    await expect.element(page.getByText("unsafe.svg")).not.toBeInTheDocument();
    await expect.element(page.getByText("secret-work.png")).not.toBeInTheDocument();
    await expect
      .element(page.getByText("Secret delegated workspace output"))
      .not.toBeInTheDocument();
    // Only the tapped message is pre-checked (1 / 6), NOT select-all
    await expect.element(page.getByText("1 / 6")).toBeVisible();

    const submitButton = page.getByRole("button", { name: "Share to family topic" });
    await expect.element(submitButton).toBeDisabled();

    // Select participant 小明, confirm privacy notice checkbox
    await userEvent.click(page.getByRole("checkbox", { name: /小明/ }));
    await expect.element(submitButton).toBeDisabled();
    const confirmCheckbox = page.getByRole("checkbox", { name: /I have reviewed the 1 excerpt/i });
    await userEvent.click(confirmCheckbox);
    await expect.element(submitButton).toBeEnabled();

    // Editing share options after ticking confirmation invalidates confirmation until re-confirmed
    const shareAiSwitch = page.getByRole("switch", { name: "Allow Pavra to reply in this group" });
    await userEvent.click(shareAiSwitch);
    await expect.element(submitButton).toBeDisabled();
    await userEvent.click(shareAiSwitch);
    await expect.element(submitButton).toBeDisabled();
    await userEvent.click(confirmCheckbox);
    await expect.element(submitButton).toBeEnabled();

    await userEvent.click(submitButton);

    await vi.waitFor(() => {
      const shareCmd = ownerHarness.sentCommands.find((cmd) => cmd.command === "shareSideChat");
      expect(shareCmd).toEqual({
        command: "shareSideChat",
        sourceThreadId: ThreadId.make("pavra-side-1"),
        title: "Weekend Trip",
        participantIds: ["owner", MEMBER_ID],
        excerpts: [{ label: "Pavra", text: "Clean summary safe to share with family." }],
        files: [],
        assistantEnabled: false,
        confirmed: true,
      });
      expect(onShared).toHaveBeenCalledWith({
        roomId: SHARED_TOPIC_ROOM_ID,
        environmentId: ownerEnv.sparkId,
      });
    });

    sharedController.dispose();
    resetOwnerFamilyChatStateForTests();
  });

  it("navigates from Me tab Add environment link to /pair?addEnvironment=1 without redirecting back to /family", async () => {
    await page.viewport(DESKTOP_VIEWPORT.width, DESKTOP_VIEWPORT.height);
    writeStoredFamilyLocationRaw(JSON.stringify({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID }));

    try {
      const rooms = makeStandardRooms();
      const createEscapeRouter = (
        authGateState:
          | {
              readonly status: "requires-auth";
              readonly auth: AuthSessionState["auth"];
            }
          | { readonly status: "hosted-static" },
      ) => {
        const harness = createFakeFamilyChatHarness({ role: "member", rooms });
        const rootRoute = createRootRoute({
          beforeLoad: () => ({ authGateState }),
          component: () => (
            <ToastProvider>
              <PavraFamilyClientProvider
                client={makeFakeMemberApi()}
                readStoredLocation={() => ({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID })}
              >
                <PavraFamilyChatProvider
                  createMemberController={({ onRevoked }) => harness.createController(onRevoked)}
                >
                  <Outlet />
                </PavraFamilyChatProvider>
              </PavraFamilyClientProvider>
            </ToastProvider>
          ),
        });
        const familyRoute = createRoute({
          getParentRoute: () => rootRoute,
          path: "/family",
          component: FamilyStandalonePage,
        });
        const pairRoute = createRoute({
          getParentRoute: () => rootRoute,
          path: "/pair",
          beforeLoad: async (ctx) => {
            await PairRoute.options.beforeLoad?.(
              ctx as unknown as Parameters<NonNullable<typeof PairRoute.options.beforeLoad>>[0],
            );
          },
          component: () => <div data-testid="pair-escape-surface">Pairing route</div>,
        });
        const connectionsRoute = createRoute({
          getParentRoute: () => rootRoute,
          path: "/settings/connections",
          component: () => <div data-testid="connections-escape-surface">Connections route</div>,
        });
        const indexRoute = createRoute({
          getParentRoute: () => rootRoute,
          path: "/",
          component: () => <div data-testid="index-route">Index route</div>,
        });

        return createRouter({
          routeTree: rootRoute.addChildren([familyRoute, pairRoute, connectionsRoute, indexRoute]),
          history: createMemoryHistory({ initialEntries: ["/family"] }),
          disableGlobalCatchBoundary: true,
        });
      };

      // 1. Unauthenticated server mode: clicking Add environment navigates to /pair?addEnvironment=1 and stays there.
      const requiresAuthRouter = createEscapeRouter({
        status: "requires-auth",
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["browser-session-cookie"],
          sessionCookieName: "t3_session",
        },
      });
      await requiresAuthRouter.load();
      await using authScreen = await render(<RouterProvider router={requiresAuthRouter} />, {
        router: false,
      });

      await userEvent.click(authScreen.getByRole("tab", { name: "Me" }));
      const addEnvLink = authScreen.getByRole("link", { name: "Add environment" });
      await expect.element(addEnvLink).toHaveAttribute("href", "/pair?addEnvironment=1");
      await userEvent.click(addEnvLink);

      await expect.element(authScreen.getByText("Pairing route")).toBeVisible();
      expect(requiresAuthRouter.state.location.pathname).toBe("/pair");
      expect(requiresAuthRouter.state.location.searchStr).toBe("?addEnvironment=1");

      // Legacy JSON-stringified ?addEnvironment=%221%22 also stays on /pair.
      await requiresAuthRouter.history.push("/pair?addEnvironment=%221%22");
      await requiresAuthRouter.load();
      await expect.element(authScreen.getByText("Pairing route")).toBeVisible();
      expect(requiresAuthRouter.state.location.pathname).toBe("/pair");

      // Bare /pair without addEnvironment still redirects unpaired family members back to /family.
      await requiresAuthRouter.navigate({ to: "/pair" });
      await expect.element(authScreen.getByRole("tab", { name: /Chats/i })).toBeVisible();
      expect(requiresAuthRouter.state.location.pathname).toBe("/family");

      // 2. Hosted-static / desktop localEnvironmentEnabled:false mode: Add environment redirects to /settings/connections instead of /family.
      const hostedStaticRouter = createEscapeRouter({ status: "hosted-static" });
      await hostedStaticRouter.load();
      await using staticScreen = await render(<RouterProvider router={hostedStaticRouter} />, {
        router: false,
      });

      await userEvent.click(staticScreen.getByRole("tab", { name: "Me" }));
      await userEvent.click(staticScreen.getByRole("link", { name: "Add environment" }));

      await expect.element(staticScreen.getByText("Connections route")).toBeVisible();
      expect(hostedStaticRouter.state.location.pathname).toBe("/settings/connections");
    } finally {
      writeStoredFamilyLocationRaw(null);
    }
  });

  it("lets owner create a 0-member collaboration group, attach/mention/remove named workers, and render worker replies", async () => {
    await page.viewport(DESKTOP_VIEWPORT.width, DESKTOP_VIEWPORT.height);
    resetOwnerFamilyChatStateForTests();

    const WORKER_1 = "1".repeat(64);
    const WORKER_REPLY_MSG_ID = "20000000-0000-4000-8000-000000000099";
    const ownerHarness = createFakeFamilyChatHarness({
      role: "owner",
      workersSupported: true,
      attachableWorkers: [
        {
          workerId: WORKER_1,
          workerName: "前端",
          machineName: "MacBook Pro",
          status: "completed",
          kind: "project",
        },
      ],
      rooms: [makeStandardRooms()[2]!],
    });
    const controller = ownerHarness.createController();
    controller.start();

    using ownerEnv = makeOwnerTestRegistry({ chatSupported: true, workersSupported: true });
    await using screen = await render(
      <RegistryContext.Provider value={ownerEnv.registry}>
        <PavraFamilyChatProvider
          acquireOwnerController={() => ({
            controller,
            release: () => {},
          })}
        >
          <SidebarProvider>
            <FamilyOwnerChatsPage />
          </SidebarProvider>
        </PavraFamilyChatProvider>
      </RegistryContext.Provider>,
      { router: "/family-chats" },
    );

    // 1. Owner creates a 0-member private collaboration group.
    await userEvent.click(screen.getByRole("button", { name: "Start new family chat" }));
    await userEvent.click(page.getByRole("menuitem", { name: "New group" }));
    await userEvent.fill(page.getByPlaceholder("e.g. Weekend plans"), "多 Agent 协作室");
    await userEvent.click(page.getByRole("button", { name: "Create group" }));

    await vi.waitFor(() => {
      expect(ownerHarness.sentCommands).toContainEqual({
        command: "createGroup",
        title: "多 Agent 协作室",
        participantIds: ["owner"],
      });
    });

    // 2. Open Room info -> Add named worker `@前端`.
    await userEvent.click(screen.getByRole("button", { name: "Room info" }));
    await userEvent.click(page.getByRole("button", { name: "Add worker" }));
    await expect.element(page.getByText("@前端")).toBeVisible();
    await expect.element(page.getByText("MacBook Pro")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: /^Add$/ }));

    await vi.waitFor(() => {
      expect(ownerHarness.sentCommands).toContainEqual({
        command: "addRoomWorker",
        roomId: "88888888-8888-4888-8888-888888888888",
        workerId: WORKER_1,
        allowMemberMentions: false,
      });
    });

    // Close Room info sheet and pick `@前端` from composer `@` autocomplete.
    await userEvent.keyboard("{Escape}");
    const input = screen.getByLabelText("Family chat message");
    await userEvent.click(input);
    await userEvent.keyboard("@前");
    await expect
      .element(screen.getByRole("listbox", { name: "Mention someone in this room" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("option", { name: /前端/ }));
    await userEvent.type(input, "检查页面布局");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));

    await vi.waitFor(() => {
      const sent = ownerHarness.sentCommands.find((cmd) => cmd.command === "sendMessage");
      expect(sent?.mentions).toEqual([
        {
          target: { kind: "worker", workerId: WORKER_1 },
          offset: 0,
          length: 3,
        },
      ]);
    });

    // 3. Incoming worker reply renders with distinct Worker badge and machineName subtitle.
    ownerHarness.emitEvent({
      type: "message.created",
      message: {
        id: WORKER_REPLY_MSG_ID,
        roomId: "88888888-8888-4888-8888-888888888888",
        seq: 102,
        clientMessageId: null,
        author: {
          kind: "worker",
          id: WORKER_1,
          name: "前端",
          avatar: null,
          machineName: "MacBook Pro",
        },
        text: "布局检查通过，无水平溢出。",
        mentions: [],
        replyToMessageId: null,
        invocationId: null,
        createdAt: ISO_T3,
      },
      invocation: null,
    });

    await expect.element(screen.getByText("布局检查通过，无水平溢出。").last()).toBeVisible();
    await expect.element(screen.getByText("Worker").first()).toBeVisible();
    await expect.element(screen.getByText("MacBook Pro").first()).toBeVisible();

    // 4. Open Room info and remove `@前端`.
    await userEvent.click(screen.getByRole("button", { name: "Room info" }));
    await userEvent.click(page.getByRole("button", { name: "Remove 前端" }));
    await vi.waitFor(() => {
      expect(ownerHarness.sentCommands).toContainEqual({
        command: "removeRoomWorker",
        roomId: "88888888-8888-4888-8888-888888888888",
        workerId: WORKER_1,
      });
    });

    controller.dispose();
    resetOwnerFamilyChatStateForTests();
  });

  it("requires explicit confirmation before enabling Allow members to @, gates 0-member owner groups on workersSupported, and hides machineName for members", async () => {
    await page.viewport(DESKTOP_VIEWPORT.width, DESKTOP_VIEWPORT.height);
    resetOwnerFamilyChatStateForTests();

    const WORKER_1 = "2".repeat(64);
    const familyGroup = makeStandardRooms()[2]!;
    const roomWithWorker = {
      ...familyGroup,
      workers: [
        {
          workerId: WORKER_1,
          workerName: "coder",
          machineName: "MacStudio",
          allowMemberMentions: false,
          joinedAfterSeq: 0,
          joinedAt: ISO_T1,
        },
      ],
    };

    // 1. Confirmation dialog on enabling Allow members to @ (P1-3).
    const ownerHarness = createFakeFamilyChatHarness({
      role: "owner",
      workersSupported: true,
      rooms: [roomWithWorker],
    });
    const ownerController = ownerHarness.createController();
    ownerController.start();

    using ownerEnv = makeOwnerTestRegistry({ chatSupported: true, workersSupported: true });
    {
      await using screen = await render(
        <RegistryContext.Provider value={ownerEnv.registry}>
          <PavraFamilyChatProvider
            acquireOwnerController={() => ({
              controller: ownerController,
              release: () => {},
            })}
          >
            <SidebarProvider>
              <FamilyOwnerChatsPage />
            </SidebarProvider>
          </PavraFamilyChatProvider>
        </RegistryContext.Provider>,
        { router: "/family-chats" },
      );

      await userEvent.click(screen.getByRole("button", { name: /Family Home/i }));
      await userEvent.click(screen.getByRole("button", { name: "Room info" }));
      const toggle = page.getByRole("switch", { name: "Allow members to mention coder" });
      await userEvent.click(toggle);

      // Warning dialog appears explaining prior thread history and worker-machine tools; cancelling sends NOTHING.
      await expect.element(page.getByText("Allow members to mention @coder?")).toBeVisible();
      await expect
        .element(page.getByText(/keeps its own prior thread history and context/i))
        .toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Cancel" }));
      expect(
        ownerHarness.sentCommands.some((cmd) => cmd.command === "setRoomWorkerPermissions"),
      ).toBe(false);

      // Re-clicking and confirming sends `setRoomWorkerPermissions(..., true)`.
      await userEvent.click(toggle);
      await userEvent.click(page.getByRole("button", { name: "Allow members to @" }));
      await vi.waitFor(() => {
        expect(ownerHarness.sentCommands).toContainEqual({
          command: "setRoomWorkerPermissions",
          roomId: familyGroup.id,
          workerId: WORKER_1,
          allowMemberMentions: true,
        });
      });

      // Turning OFF executes immediately with no extra dialog.
      await userEvent.click(toggle);
      await vi.waitFor(() => {
        expect(ownerHarness.sentCommands).toContainEqual({
          command: "setRoomWorkerPermissions",
          roomId: familyGroup.id,
          workerId: WORKER_1,
          allowMemberMentions: false,
        });
      });
    }
    ownerController.dispose();
    resetOwnerFamilyChatStateForTests();

    // 2. When workersSupported is false (older 2.12.0 server), 0-member owner group is blocked (P3-2).
    const legacyOwnerHarness = createFakeFamilyChatHarness({
      role: "owner",
      workersSupported: false,
      rooms: [familyGroup],
    });
    const legacyOwnerController = legacyOwnerHarness.createController();
    legacyOwnerController.start();

    using legacyEnv = makeOwnerTestRegistry({ chatSupported: true, workersSupported: false });
    {
      await using screen = await render(
        <RegistryContext.Provider value={legacyEnv.registry}>
          <PavraFamilyChatProvider
            acquireOwnerController={() => ({
              controller: legacyOwnerController,
              release: () => {},
            })}
          >
            <SidebarProvider>
              <FamilyOwnerChatsPage />
            </SidebarProvider>
          </PavraFamilyChatProvider>
        </RegistryContext.Provider>,
        { router: "/family-chats" },
      );

      await userEvent.click(screen.getByRole("button", { name: "Start new family chat" }));
      await userEvent.click(page.getByRole("menuitem", { name: "New group" }));
      await userEvent.fill(page.getByPlaceholder("e.g. Weekend plans"), "Solo Attempt");
      await userEvent.click(page.getByRole("button", { name: "Create group" }));
      await expect
        .element(page.getByText("Choose at least one other family member for the group."))
        .toBeVisible();
      expect(legacyOwnerHarness.sentCommands.some((cmd) => cmd.command === "createGroup")).toBe(
        false,
      );
    }
    legacyOwnerController.dispose();
    resetOwnerFamilyChatStateForTests();

    // 3. Member view renders workers with omitted machineName cleanly (P3-3).
    const memberRoomWithWorker: PavraFamilyRoomDetail = {
      ...familyGroup,
      workers: [
        {
          workerId: WORKER_1,
          workerName: "coder",
          allowMemberMentions: true,
          joinedAfterSeq: 0,
          joinedAt: ISO_T1,
        },
      ],
    };
    const memberHarness = createFakeFamilyChatHarness({
      role: "member",
      workersSupported: true,
      rooms: [memberRoomWithWorker],
    });
    await using memberScreen = await render(
      <PavraFamilyClientProvider
        client={makeFakeMemberApi()}
        readStoredLocation={() => ({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID })}
      >
        <PavraFamilyChatProvider
          createMemberController={({ onRevoked }) => memberHarness.createController(onRevoked)}
        >
          <FamilyStandalonePage />
        </PavraFamilyChatProvider>
      </PavraFamilyClientProvider>,
      { router: "/family" },
    );
    await userEvent.click(memberScreen.getByRole("button", { name: /Family Home/i }));
    await userEvent.click(memberScreen.getByRole("button", { name: "Room info" }));
    await expect.element(page.getByText("@coder")).toBeVisible();
    await expect.element(page.getByText("MacStudio")).not.toBeInTheDocument();
  });
});
