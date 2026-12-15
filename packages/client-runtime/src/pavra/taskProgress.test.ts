import {
  PAVRA_ASSISTANT_THREAD_PREFIX,
  PAVRA_SIDE_CHAT_PREFIX,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  ThreadId,
  type PavraTaskSummary,
  type PavraTaskDetails,
  type ServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { isPavraTaskProgressSupported, resolveTaskSnapshot } from "./taskProgress.ts";

const mainThreadId = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}main-1`);
const sideThreadId = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}11111111-1111-4111-8111-111111111111`);
const supervisorThreadId = ThreadId.make(`${PAVRA_SUPERVISOR_THREAD_PREFIX}spark`);
const ordinaryThreadId = ThreadId.make("thread-ordinary");

type TaskProgressServerConfig = Pick<ServerConfig, "pavraMachine" | "pavraAssistant">;

const oldCoordinatorConfig: TaskProgressServerConfig = {
  pavraAssistant: true,
  pavraMachine: {
    role: "coordinator",
    name: "Spark",
    supervisorThreadId,
    taskProgress: true,
  },
};

const newCoordinatorMachine = {
  role: "coordinator" as const,
  name: "Spark",
  supervisorThreadId,
  taskProgress: true as const,
  sideChatTasks: true as const,
};

const newCoordinatorConfig: TaskProgressServerConfig = {
  pavraAssistant: true,
  pavraMachine: newCoordinatorMachine,
};

const memberConfig: TaskProgressServerConfig = {
  pavraMachine: {
    role: "member",
    name: "Mac",
    supervisorThreadId,
    taskProgress: true,
  },
};

describe("isPavraTaskProgressSupported", () => {
  it("keeps side chat tasks off on old coordinator hosts while preserving main and supervisor", () => {
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: oldCoordinatorConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: supervisorThreadId,
        serverConfig: oldCoordinatorConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: oldCoordinatorConfig,
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: ordinaryThreadId,
        serverConfig: oldCoordinatorConfig,
      }),
    ).toBe(false);
  });

  it("enables side chat task progress only when coordinator advertises sideChatTasks and taskProgress", () => {
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: newCoordinatorConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: newCoordinatorConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: {
          pavraAssistant: true,
          pavraMachine: {
            role: "coordinator",
            name: "Spark",
            supervisorThreadId,
            sideChatTasks: true,
          },
        },
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: {
          pavraMachine: newCoordinatorMachine,
        },
      }),
    ).toBe(false);
  });

  it("denies personal and side chats on member and unbound hosts", () => {
    expect(
      isPavraTaskProgressSupported({
        threadId: supervisorThreadId,
        serverConfig: memberConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: memberConfig,
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: {
          pavraAssistant: true,
          pavraMachine: {
            role: "member",
            name: "Mac",
            supervisorThreadId,
            taskProgress: true,
            sideChatTasks: true,
          },
        },
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: { pavraAssistant: true },
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: null,
      }),
    ).toBe(false);
  });
});

it("resolves live and older linked task snapshots without fabricating timestamps", () => {
  const TASK_1 = "a".repeat(64);
  const TASK_2 = "b".repeat(64);
  const liveTask: PavraTaskSummary = {
    id: TASK_1,
    machineId: "e".repeat(64),
    machineName: "MacBook",
    title: "Run tests",
    status: "waiting",
    updatedAt: null,
    unreachable: false,
    history: [
      { status: "pending", at: "2026-12-15T10:00:00.000Z" },
      { status: "waiting", at: "2026-12-15T10:02:00.000Z" },
    ],
  };
  const liveSnap = resolveTaskSnapshot(liveTask, null);
  expect(liveSnap).toMatchObject({
    taskId: TASK_1,
    machineName: "MacBook",
    status: "waiting",
    updatedAt: null,
    waitingForMachine: true,
  });
  expect(liveSnap.history).toHaveLength(2);

  const olderDetails: PavraTaskDetails = {
    id: TASK_2,
    machineName: "Spark",
    status: "completed",
    updatedAt: "2026-12-10T08:00:00.000Z",
    history: [
      { status: "received", at: "2026-12-10T07:55:00.000Z" },
      { status: "completed", at: "2026-12-10T08:00:00.000Z" },
    ],
    text: "Check logs",
    result: "No errors found.",
    workers: [],
  };
  expect(resolveTaskSnapshot(TASK_2, olderDetails)).toMatchObject({
    taskId: TASK_2,
    machineName: "Spark",
    hasMachineName: true,
    status: "completed",
    updatedAt: "2026-12-10T08:00:00.000Z",
    waitingForMachine: false,
  });

  const stale = { ...olderDetails, id: TASK_1 };
  const liveWithDetails = resolveTaskSnapshot(liveTask, stale);
  expect(liveWithDetails.history).toEqual(liveSnap.history);
  expect(liveWithDetails.status).toBe("waiting");
  expect(liveWithDetails.updatedAt).toBeNull();

  const legacyDetails: PavraTaskDetails = {
    id: TASK_2,
    text: "Legacy task",
    result: null,
    workers: [],
  };
  expect(resolveTaskSnapshot(TASK_2, legacyDetails)).toEqual({
    taskId: TASK_2,
    machineName: null,
    hasMachineName: false,
    status: null,
    updatedAt: null,
    unreachable: false,
    history: [],
    waitingForMachine: false,
  });
});
