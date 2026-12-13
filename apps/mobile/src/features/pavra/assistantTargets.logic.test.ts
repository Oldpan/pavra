import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildMemoryReadRequest,
  buildMemorySaveRequest,
  buildSupervisorOpenRequest,
  classifyMemorySaveResult,
  doesMemorySnapshotMatchTarget,
  resolveMobilePavraTargets,
  resolveMobileThreadMemoryTarget,
  type MobilePavraEnvironmentCandidate,
} from "./assistantTargets.logic";

const SPARK_ENV = EnvironmentId.make("env-spark");
const MAC_ENV = EnvironmentId.make("env-mac");
const LOCAL_ENV = EnvironmentId.make("env-local");
const SPARK_SUPERVISOR = ThreadId.make("pavra-supervisor-spark");
const MAC_SUPERVISOR = ThreadId.make("pavra-supervisor-mac");
const SPARK_PERSONAL = ThreadId.make("pavra-assistant-spark");

function coordinatorEnv(connected = true): MobilePavraEnvironmentCandidate {
  return {
    environmentId: SPARK_ENV,
    label: "Spark host",
    connection: { phase: connected ? "connected" : "reconnecting" },
    serverConfig: {
      pavraAssistant: true,
      pavraMachine: {
        role: "coordinator",
        name: "Spark",
        supervisorThreadId: SPARK_SUPERVISOR,
      },
    },
  };
}

function memberEnv(connected = true): MobilePavraEnvironmentCandidate {
  return {
    environmentId: MAC_ENV,
    label: "Mac host",
    connection: { phase: connected ? "connected" : "reconnecting" },
    serverConfig: {
      pavraMachine: {
        role: "member",
        name: "Mac",
        supervisorThreadId: MAC_SUPERVISOR,
      },
    },
  };
}

function standaloneEnv(): MobilePavraEnvironmentCandidate {
  return {
    environmentId: LOCAL_ENV,
    label: "Standalone dev",
    connection: { phase: "connected" },
    serverConfig: { pavraAssistant: true },
  };
}

describe("resolveMobilePavraTargets", () => {
  it("keeps personal assistant on the coordinator and focuses the filtered machine supervisor", () => {
    const resolved = resolveMobilePavraTargets({
      environments: [memberEnv(true), standaloneEnv(), coordinatorEnv(true)],
      selectedEnvironmentId: MAC_ENV,
    });

    expect(resolved.mode).toBe("bound");
    expect(resolved.coordinatorOffline).toBe(false);
    expect(resolved.personalTargets).toEqual([
      { environmentId: SPARK_ENV, label: "Spark", role: "coordinator" },
    ]);
    expect(resolved.visibleSupervisors).toEqual([
      {
        environmentId: MAC_ENV,
        machineName: "Mac",
        machineRole: "member",
        supervisorThreadId: MAC_SUPERVISOR,
        connected: true,
      },
    ]);
  });

  it("blocks fallback to another host when bound coordinator is offline while keeping member supervisor reachable", () => {
    const resolved = resolveMobilePavraTargets({
      environments: [coordinatorEnv(false), memberEnv(true), standaloneEnv()],
      selectedEnvironmentId: null,
    });

    expect(resolved.mode).toBe("bound");
    expect(resolved.personalTargets).toEqual([]);
    expect(resolved.coordinatorOffline).toBe(true);
    expect(resolved.offlineCoordinatorName).toBe("Spark");
    expect(
      resolved.visibleSupervisors.map((entry) => [entry.machineName, entry.connected]),
    ).toEqual([
      ["Spark", false],
      ["Mac", true],
    ]);
  });

  it("preserves standalone behavior when no machine is bound", () => {
    const resolved = resolveMobilePavraTargets({
      environments: [standaloneEnv()],
      selectedEnvironmentId: null,
    });

    expect(resolved.mode).toBe("standalone");
    expect(resolved.coordinatorOffline).toBe(false);
    expect(resolved.visibleSupervisors).toEqual([]);
    expect(resolved.personalTargets).toEqual([
      { environmentId: LOCAL_ENV, label: "Standalone dev", role: "standalone" },
    ]);
  });
});

describe("resolveMobileThreadMemoryTarget", () => {
  const baseEnv = {
    environmentId: MAC_ENV,
    label: "Mac host",
  } as const;

  it("binds supervisor threads to supervisor role and rejects personal threads on a bound member", () => {
    const memberConfig = {
      environment: baseEnv,
      pavraMachine: {
        role: "member" as const,
        name: "Mac",
        supervisorThreadId: MAC_SUPERVISOR,
      },
    };

    expect(
      resolveMobileThreadMemoryTarget({
        environmentId: MAC_ENV,
        threadId: MAC_SUPERVISOR,
        serverConfig: memberConfig,
      }),
    ).toEqual({
      role: "supervisor",
      environmentId: MAC_ENV,
      threadId: MAC_SUPERVISOR,
      label: "Mac",
    });

    expect(
      resolveMobileThreadMemoryTarget({
        environmentId: MAC_ENV,
        threadId: SPARK_PERSONAL,
        serverConfig: memberConfig,
      }),
    ).toBeNull();

    expect(
      resolveMobileThreadMemoryTarget({
        environmentId: MAC_ENV,
        threadId: ThreadId.make("pavra-supervisor-stale"),
        serverConfig: memberConfig,
      }),
    ).toBeNull();

    expect(
      resolveMobileThreadMemoryTarget({
        environmentId: MAC_ENV,
        threadId: ThreadId.make("thread-regular"),
        serverConfig: memberConfig,
      }),
    ).toBeNull();
  });

  it("separates personal and supervisor roles on the coordinator host", () => {
    const coordinatorConfig = {
      environment: { environmentId: SPARK_ENV, label: "Spark host" },
      pavraAssistant: true as const,
      pavraMachine: {
        role: "coordinator" as const,
        name: "Spark",
        supervisorThreadId: SPARK_SUPERVISOR,
      },
    };

    expect(
      resolveMobileThreadMemoryTarget({
        environmentId: SPARK_ENV,
        threadId: SPARK_PERSONAL,
        serverConfig: coordinatorConfig,
      }),
    ).toEqual({
      role: "personal",
      environmentId: SPARK_ENV,
      threadId: SPARK_PERSONAL,
      label: "Spark",
    });

    expect(
      resolveMobileThreadMemoryTarget({
        environmentId: SPARK_ENV,
        threadId: SPARK_SUPERVISOR,
        serverConfig: coordinatorConfig,
      }),
    ).toEqual({
      role: "supervisor",
      environmentId: SPARK_ENV,
      threadId: SPARK_SUPERVISOR,
      label: "Spark",
    });
  });

  it("builds role-tagged requests and validates thread and id bindings", () => {
    expect(buildSupervisorOpenRequest()).toEqual({ action: "open", role: "supervisor" });
    expect(buildMemoryReadRequest("supervisor")).toEqual({ action: "read", role: "supervisor" });
    expect(
      buildMemorySaveRequest({
        role: "supervisor",
        snapshot: {
          id: "22222222-2222-4222-8222-222222222222",
          revision: "b".repeat(64),
        },
        content: "Notes",
      }),
    ).toEqual({
      action: "save",
      role: "supervisor",
      id: "22222222-2222-4222-8222-222222222222",
      revision: "b".repeat(64),
      content: "Notes",
    });
    expect(
      doesMemorySnapshotMatchTarget({
        role: "supervisor",
        snapshot: {
          id: "22222222-2222-4222-8222-222222222222",
          threadId: MAC_SUPERVISOR,
        },
        expectedThreadId: MAC_SUPERVISOR,
        expectedId: "22222222-2222-4222-8222-222222222222",
      }),
    ).toBe(true);
    expect(
      doesMemorySnapshotMatchTarget({
        role: "supervisor",
        snapshot: {
          id: "22222222-2222-4222-8222-222222222222",
          threadId: SPARK_PERSONAL,
        },
        expectedThreadId: MAC_SUPERVISOR,
      }),
    ).toBe(false);

    const conflictSnapshot = {
      id: "22222222-2222-4222-8222-222222222222",
      name: "Mac",
      projectId: ProjectId.make("pavra-home-mac"),
      threadId: MAC_SUPERVISOR,
      content: "Newer supervisor notes",
      revision: "c".repeat(64),
      conflict: true,
    };
    expect(
      classifyMemorySaveResult({
        role: "supervisor",
        expectedThreadId: MAC_SUPERVISOR,
        expectedId: "22222222-2222-4222-8222-222222222222",
        result: conflictSnapshot,
      }),
    ).toEqual({ kind: "conflict", latest: conflictSnapshot });

    expect(
      classifyMemorySaveResult({
        role: "personal",
        expectedThreadId: SPARK_PERSONAL,
        expectedId: "22222222-2222-4222-8222-222222222222",
        result: conflictSnapshot,
      }),
    ).toEqual({ kind: "mismatch" });
  });
});
