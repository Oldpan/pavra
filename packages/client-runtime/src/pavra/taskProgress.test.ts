import {
  PAVRA_ASSISTANT_THREAD_PREFIX,
  PAVRA_SIDE_CHAT_PREFIX,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  ThreadId,
  type ServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { isPavraTaskProgressSupported } from "./taskProgress.ts";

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
