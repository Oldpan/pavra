import {
  PAVRA_ASSISTANT_THREAD_PREFIX,
  PAVRA_SIDE_CHAT_PREFIX,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  ThreadId,
  type PavraTaskDetails,
  type PavraTaskSummary,
  type ServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  isPavraMemberSupervisor,
  isPavraTaskProgressSupported,
  resolveTaskSnapshot,
} from "./taskProgress.ts";

const HOST_ID = "a".repeat(64);
const MEMBER_ID = "b".repeat(64);
const mainThreadId = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}main-1`);
const sideThreadId = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}11111111-1111-4111-8111-111111111111`);
const coordinatorSupervisorThreadId = ThreadId.make(`${PAVRA_SUPERVISOR_THREAD_PREFIX}spark`);
const memberSupervisorThreadId = ThreadId.make(`${PAVRA_SUPERVISOR_THREAD_PREFIX}mac`);
const otherSupervisorThreadId = ThreadId.make(`${PAVRA_SUPERVISOR_THREAD_PREFIX}linux`);
const ordinaryThreadId = ThreadId.make("thread-ordinary");

type TaskProgressServerConfig = Pick<ServerConfig, "pavraAssistant" | "pavraHost" | "pavraMachine">;

const newCoordinatorConfig: TaskProgressServerConfig = {
  pavraAssistant: true,
  pavraHost: {
    role: "coordinator",
    id: HOST_ID,
    name: "Spark",
    taskProgress: true,
    sideChatTasks: true,
    routines: true,
    deliveries: true,
  },
};

const legacyCoordinatorConfig: TaskProgressServerConfig = {
  pavraAssistant: true,
  pavraMachine: {
    role: "coordinator",
    name: "Spark",
    supervisorThreadId: coordinatorSupervisorThreadId,
    taskProgress: true,
  },
};

const legacyCoordinatorWithSideChatsConfig: TaskProgressServerConfig = {
  pavraAssistant: true,
  pavraMachine: {
    role: "coordinator",
    name: "Spark",
    supervisorThreadId: coordinatorSupervisorThreadId,
    taskProgress: true,
    sideChatTasks: true,
  },
};

const newMemberConfig: TaskProgressServerConfig = {
  pavraMachine: {
    role: "member",
    id: MEMBER_ID,
    name: "Mac",
    supervisorThreadId: memberSupervisorThreadId,
    taskProgress: true,
    directDeliveries: true,
  },
};

const legacyMemberConfig: TaskProgressServerConfig = {
  pavraMachine: {
    role: "member",
    name: "Mac",
    supervisorThreadId: memberSupervisorThreadId,
    taskProgress: true,
  },
};

it("only shows supervisor UI on the exact member route even when restoring older sessions", () => {
  expect(isPavraMemberSupervisor(memberSupervisorThreadId, legacyMemberConfig)).toBe(true);
  expect(isPavraMemberSupervisor(memberSupervisorThreadId, newMemberConfig)).toBe(true);
  expect(isPavraMemberSupervisor(memberSupervisorThreadId, null)).toBe(false);
  expect(isPavraMemberSupervisor(otherSupervisorThreadId, newMemberConfig)).toBe(false);
  expect(isPavraMemberSupervisor(coordinatorSupervisorThreadId, legacyCoordinatorConfig)).toBe(
    false,
  );
  expect(
    isPavraMemberSupervisor(memberSupervisorThreadId, {
      ...newCoordinatorConfig,
      ...newMemberConfig,
    }),
  ).toBe(false);
  expect(
    isPavraMemberSupervisor(ordinaryThreadId, {
      pavraMachine: { role: "member", name: "Mac", supervisorThreadId: ordinaryThreadId },
    }),
  ).toBe(false);
});

describe("isPavraTaskProgressSupported", () => {
  it("supports personal and advertised side chats on new pavraHost coordinators without supervisor entries", () => {
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: newCoordinatorConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: newCoordinatorConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: coordinatorSupervisorThreadId,
        serverConfig: newCoordinatorConfig,
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: ordinaryThreadId,
        serverConfig: newCoordinatorConfig,
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: {
          pavraAssistant: true,
          pavraHost: {
            role: "coordinator",
            id: HOST_ID,
            name: "Spark",
            taskProgress: true,
          },
        },
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: {
          pavraAssistant: true,
          pavraHost: {
            role: "coordinator",
            id: HOST_ID,
            name: "Spark",
            sideChatTasks: true,
          },
        },
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: {
          pavraHost: newCoordinatorConfig.pavraHost!,
        },
      }),
    ).toBe(false);
  });

  it("treats legacy coordinator hosts as assistant hosts only and blocks their local supervisor thread", () => {
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: legacyCoordinatorConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: legacyCoordinatorConfig,
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: coordinatorSupervisorThreadId,
        serverConfig: legacyCoordinatorConfig,
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: ordinaryThreadId,
        serverConfig: legacyCoordinatorConfig,
      }),
    ).toBe(false);

    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: legacyCoordinatorWithSideChatsConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: legacyCoordinatorWithSideChatsConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: coordinatorSupervisorThreadId,
        serverConfig: legacyCoordinatorWithSideChatsConfig,
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: {
          pavraAssistant: true,
          pavraMachine: {
            role: "coordinator",
            name: "Spark",
            supervisorThreadId: coordinatorSupervisorThreadId,
            sideChatTasks: true,
          },
        },
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: {
          pavraMachine: legacyCoordinatorWithSideChatsConfig.pavraMachine!,
        },
      }),
    ).toBe(false);
  });

  it("keeps pavraHost authoritative over any stray pavraMachine metadata on the same server", () => {
    const hybridConfig: TaskProgressServerConfig = {
      pavraAssistant: true,
      pavraHost: newCoordinatorConfig.pavraHost!,
      pavraMachine: newMemberConfig.pavraMachine!,
    };
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: hybridConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: memberSupervisorThreadId,
        serverConfig: hybridConfig,
      }),
    ).toBe(false);
  });

  it("allows only the member's own supervisor thread on new and legacy members and denies personal, ordinary and unbound threads", () => {
    for (const memberConfig of [newMemberConfig, legacyMemberConfig]) {
      expect(
        isPavraTaskProgressSupported({
          threadId: memberSupervisorThreadId,
          serverConfig: memberConfig,
        }),
      ).toBe(true);
      expect(
        isPavraTaskProgressSupported({
          threadId: otherSupervisorThreadId,
          serverConfig: memberConfig,
        }),
      ).toBe(false);
      expect(
        isPavraTaskProgressSupported({
          threadId: mainThreadId,
          serverConfig: memberConfig,
        }),
      ).toBe(false);
      expect(
        isPavraTaskProgressSupported({
          threadId: sideThreadId,
          serverConfig: memberConfig,
        }),
      ).toBe(false);
      expect(
        isPavraTaskProgressSupported({
          threadId: ordinaryThreadId,
          serverConfig: memberConfig,
        }),
      ).toBe(false);
    }

    expect(
      isPavraTaskProgressSupported({
        threadId: memberSupervisorThreadId,
        serverConfig: {
          pavraMachine: {
            role: "member",
            name: "Mac",
            supervisorThreadId: memberSupervisorThreadId,
          },
        },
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
            supervisorThreadId: memberSupervisorThreadId,
            taskProgress: true,
            sideChatTasks: true,
          },
        },
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: { pavraAssistant: true },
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
        threadId: ordinaryThreadId,
        serverConfig: {},
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: null,
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: undefined,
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
