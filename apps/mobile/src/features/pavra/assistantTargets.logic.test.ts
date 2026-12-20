import { EnvironmentId, PAVRA_SIDE_CHAT_PREFIX, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildMemoryReadRequest,
  buildMemorySaveRequest,
  buildSupervisorOpenRequest,
  classifyMemorySaveResult,
  doesMemorySnapshotMatchTarget,
  isExpectedRoleThread,
  resolveMobilePavraTargets,
  resolveMobileThreadMemoryTarget,
  type MobilePavraEnvironmentCandidate,
} from "./assistantTargets.logic";

const SPARK_ENV = EnvironmentId.make("env-spark");
const SECOND_HOST_ENV = EnvironmentId.make("env-host-b");
const MAC_ENV = EnvironmentId.make("env-mac");
const LINUX_ENV = EnvironmentId.make("env-linux");
const MINI_ENV = EnvironmentId.make("env-mini");
const LOCAL_ENV = EnvironmentId.make("env-local");

const HOST_ID = "a".repeat(64);
const MAC_MACHINE_ID = "c".repeat(64);
const LINUX_MACHINE_ID = "d".repeat(64);

const SPARK_SUPERVISOR = ThreadId.make("pavra-supervisor-spark");
const MAC_SUPERVISOR = ThreadId.make("pavra-supervisor-mac");
const LINUX_SUPERVISOR = ThreadId.make("pavra-supervisor-linux");
const MINI_SUPERVISOR = ThreadId.make("pavra-supervisor-mini");
const SPARK_PERSONAL = ThreadId.make("pavra-assistant-spark");
const SPARK_SIDE_CHAT = ThreadId.make(
  `${PAVRA_SIDE_CHAT_PREFIX}11111111-1111-4111-8111-111111111111`,
);
const ORDINARY_THREAD = ThreadId.make("thread-regular");

function newCoordinatorEnv(
  connected = true,
  options?: {
    readonly environmentId?: EnvironmentId;
    readonly name?: string;
  },
): MobilePavraEnvironmentCandidate {
  const name = options?.name ?? "Spark";
  return {
    environmentId: options?.environmentId ?? SPARK_ENV,
    label: `${name} host`,
    connection: { phase: connected ? "connected" : "reconnecting" },
    serverConfig: {
      pavraAssistant: true,
      pavraHost: {
        role: "coordinator",
        id: HOST_ID,
        name,
        taskProgress: true,
        sideChatTasks: true,
        routines: true,
        deliveries: true,
      },
    },
  };
}

function legacyCoordinatorEnv(
  connected = true,
  options?: {
    readonly environmentId?: EnvironmentId;
    readonly name?: string;
  },
): MobilePavraEnvironmentCandidate {
  const name = options?.name ?? "Spark";
  return {
    environmentId: options?.environmentId ?? SPARK_ENV,
    label: `${name} host`,
    connection: { phase: connected ? "connected" : "reconnecting" },
    serverConfig: {
      pavraAssistant: true,
      pavraMachine: {
        role: "coordinator",
        name,
        supervisorThreadId: SPARK_SUPERVISOR,
      },
    },
  };
}

function memberEnv(
  connected = true,
  options?: {
    readonly environmentId?: EnvironmentId;
    readonly name?: string;
    readonly supervisorThreadId?: ThreadId;
    readonly id?: string;
    readonly legacy?: boolean;
    readonly pavraAssistant?: true;
  },
): MobilePavraEnvironmentCandidate {
  const name = options?.name ?? "Mac";
  return {
    environmentId: options?.environmentId ?? MAC_ENV,
    label: `${name} host`,
    connection: { phase: connected ? "connected" : "reconnecting" },
    serverConfig: {
      ...(options?.pavraAssistant ? { pavraAssistant: true as const } : {}),
      pavraMachine: {
        role: "member",
        name,
        supervisorThreadId: options?.supervisorThreadId ?? MAC_SUPERVISOR,
        ...(options?.legacy
          ? {}
          : {
              id: options?.id ?? MAC_MACHINE_ID,
              directDeliveries: true as const,
            }),
        taskProgress: true,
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
  it("resolves a new pavraHost coordinator with zero members as assistant host only", () => {
    const resolved = resolveMobilePavraTargets({
      environments: [newCoordinatorEnv(true)],
      selectedEnvironmentId: SPARK_ENV,
    });

    expect(resolved.mode).toBe("bound");
    expect(resolved.coordinatorOffline).toBe(false);
    expect(resolved.personalTargets).toEqual([
      { environmentId: SPARK_ENV, label: "Spark", role: "coordinator" },
    ]);
    expect(resolved.coordinators).toEqual([
      { environmentId: SPARK_ENV, label: "Spark", connected: true },
    ]);
    expect(resolved.visibleSupervisors).toEqual([]);
  });

  it("keeps personal assistant on the coordinator and exposes only N member supervisors across filters", () => {
    const environments = [
      memberEnv(true, {
        environmentId: MAC_ENV,
        name: "Mac",
        supervisorThreadId: MAC_SUPERVISOR,
        id: MAC_MACHINE_ID,
      }),
      memberEnv(true, {
        environmentId: LINUX_ENV,
        name: "Linux",
        supervisorThreadId: LINUX_SUPERVISOR,
        id: LINUX_MACHINE_ID,
      }),
      memberEnv(false, {
        environmentId: MINI_ENV,
        name: "Mini",
        supervisorThreadId: MINI_SUPERVISOR,
        legacy: true,
      }),
      standaloneEnv(),
      newCoordinatorEnv(true),
    ];

    const filteredMember = resolveMobilePavraTargets({
      environments,
      selectedEnvironmentId: MAC_ENV,
    });
    expect(filteredMember.mode).toBe("bound");
    expect(filteredMember.coordinatorOffline).toBe(false);
    expect(filteredMember.personalTargets).toEqual([
      { environmentId: SPARK_ENV, label: "Spark", role: "coordinator" },
    ]);
    expect(filteredMember.visibleSupervisors).toEqual([
      {
        environmentId: MAC_ENV,
        machineName: "Mac",
        machineRole: "member",
        supervisorThreadId: MAC_SUPERVISOR,
        connected: true,
      },
    ]);

    const filteredCoordinator = resolveMobilePavraTargets({
      environments,
      selectedEnvironmentId: SPARK_ENV,
    });
    expect(
      filteredCoordinator.visibleSupervisors.map((entry) => [entry.machineName, entry.connected]),
    ).toEqual([
      ["Mac", true],
      ["Linux", true],
      ["Mini", false],
    ]);
  });

  it("blocks fallback to another host when bound coordinator is offline and excludes legacy coordinators from supervisors", () => {
    for (const offlineCoordinator of [newCoordinatorEnv(false), legacyCoordinatorEnv(false)]) {
      const resolved = resolveMobilePavraTargets({
        environments: [
          offlineCoordinator,
          memberEnv(true, { pavraAssistant: true }),
          standaloneEnv(),
        ],
        selectedEnvironmentId: null,
      });

      expect(resolved.mode).toBe("bound");
      expect(resolved.personalTargets).toEqual([]);
      expect(resolved.coordinators).toEqual([
        { environmentId: SPARK_ENV, label: "Spark", connected: false },
      ]);
      expect(resolved.coordinatorOffline).toBe(true);
      expect(resolved.offlineCoordinatorName).toBe("Spark");
      expect(resolved.visibleSupervisors).toEqual([
        {
          environmentId: MAC_ENV,
          machineName: "Mac",
          machineRole: "member",
          supervisorThreadId: MAC_SUPERVISOR,
          connected: true,
        },
      ]);
    }
  });

  it("stays in bound mode when an offline new pavraHost coordinator has no members alongside a standalone host", () => {
    const resolved = resolveMobilePavraTargets({
      environments: [newCoordinatorEnv(false), standaloneEnv()],
      selectedEnvironmentId: null,
    });

    expect(resolved.mode).toBe("bound");
    expect(resolved.personalTargets).toEqual([]);
    expect(resolved.coordinatorOffline).toBe(true);
    expect(resolved.offlineCoordinatorName).toBe("Spark");
    expect(resolved.visibleSupervisors).toEqual([]);
  });

  it("tracks both offline and connected coordinators when multiple coordinator hosts exist", () => {
    const resolved = resolveMobilePavraTargets({
      environments: [
        newCoordinatorEnv(false, { environmentId: SPARK_ENV, name: "Host A" }),
        legacyCoordinatorEnv(true, { environmentId: SECOND_HOST_ENV, name: "Host B" }),
        memberEnv(true),
      ],
      selectedEnvironmentId: null,
    });

    expect(resolved.mode).toBe("bound");
    expect(resolved.coordinatorOffline).toBe(false);
    expect(resolved.coordinators).toEqual([
      { environmentId: SPARK_ENV, label: "Host A", connected: false },
      { environmentId: SECOND_HOST_ENV, label: "Host B", connected: true },
    ]);
    expect(resolved.personalTargets).toEqual([
      { environmentId: SECOND_HOST_ENV, label: "Host B", role: "coordinator" },
    ]);
    expect(resolved.visibleSupervisors.map((entry) => entry.machineName)).toEqual(["Mac"]);
  });

  it("preserves standalone behavior when no machine is bound and hides entries on non-Pavra servers", () => {
    const standalone = resolveMobilePavraTargets({
      environments: [standaloneEnv()],
      selectedEnvironmentId: null,
    });
    expect(standalone.mode).toBe("standalone");
    expect(standalone.coordinatorOffline).toBe(false);
    expect(standalone.coordinators).toEqual([]);
    expect(standalone.visibleSupervisors).toEqual([]);
    expect(standalone.personalTargets).toEqual([
      { environmentId: LOCAL_ENV, label: "Standalone dev", role: "standalone" },
    ]);

    const upstream = resolveMobilePavraTargets({
      environments: [
        {
          environmentId: LOCAL_ENV,
          label: "Upstream",
          connection: { phase: "connected" },
          serverConfig: {},
        },
      ],
      selectedEnvironmentId: null,
    });
    expect(upstream.mode).toBe("standalone");
    expect(upstream.personalTargets).toEqual([]);
    expect(upstream.visibleSupervisors).toEqual([]);
  });
});

describe("resolveMobileThreadMemoryTarget", () => {
  const baseEnv = {
    environmentId: MAC_ENV,
    label: "Mac host",
  } as const;

  it("binds supervisor threads to supervisor role and rejects personal or ordinary threads on a bound member", () => {
    const memberConfig = {
      environment: baseEnv,
      pavraAssistant: true as const,
      pavraMachine: {
        role: "member" as const,
        id: MAC_MACHINE_ID,
        name: "Mac",
        supervisorThreadId: MAC_SUPERVISOR,
        directDeliveries: true as const,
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
        threadId: ORDINARY_THREAD,
        serverConfig: memberConfig,
      }),
    ).toBeNull();
  });

  it("allows only main personal memory on both new pavraHost and legacy coordinator hosts and blocks supervisor threads", () => {
    const newHostConfig = {
      environment: { environmentId: SPARK_ENV, label: "Spark host" },
      pavraAssistant: true as const,
      pavraHost: {
        role: "coordinator" as const,
        id: HOST_ID,
        name: "Spark",
      },
    };
    const legacyHostConfig = {
      environment: { environmentId: SPARK_ENV, label: "Spark host" },
      pavraAssistant: true as const,
      pavraMachine: {
        role: "coordinator" as const,
        name: "Spark",
        supervisorThreadId: SPARK_SUPERVISOR,
      },
    };

    for (const hostConfig of [newHostConfig, legacyHostConfig]) {
      expect(
        resolveMobileThreadMemoryTarget({
          environmentId: SPARK_ENV,
          threadId: SPARK_PERSONAL,
          serverConfig: hostConfig,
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
          threadId: SPARK_SIDE_CHAT,
          serverConfig: hostConfig,
        }),
      ).toBeNull();

      expect(
        resolveMobileThreadMemoryTarget({
          environmentId: SPARK_ENV,
          threadId: SPARK_SUPERVISOR,
          serverConfig: hostConfig,
        }),
      ).toBeNull();

      expect(
        resolveMobileThreadMemoryTarget({
          environmentId: SPARK_ENV,
          threadId: ORDINARY_THREAD,
          serverConfig: hostConfig,
        }),
      ).toBeNull();
    }
  });

  it("preserves standalone personal memory and rejects non-Pavra servers", () => {
    expect(
      resolveMobileThreadMemoryTarget({
        environmentId: LOCAL_ENV,
        threadId: SPARK_PERSONAL,
        serverConfig: {
          environment: { label: "Standalone dev" },
          pavraAssistant: true,
        },
      }),
    ).toEqual({
      role: "personal",
      environmentId: LOCAL_ENV,
      threadId: SPARK_PERSONAL,
      label: "Standalone dev",
    });

    expect(
      resolveMobileThreadMemoryTarget({
        environmentId: LOCAL_ENV,
        threadId: SPARK_PERSONAL,
        serverConfig: {
          environment: { label: "Upstream" },
        },
      }),
    ).toBeNull();
  });

  it("builds role-tagged requests and validates thread and id bindings", () => {
    expect(buildSupervisorOpenRequest()).toEqual({ action: "open", role: "supervisor" });
    expect(buildMemoryReadRequest("supervisor")).toEqual({ action: "read", role: "supervisor" });
    expect(isExpectedRoleThread("personal", SPARK_PERSONAL)).toBe(true);
    expect(isExpectedRoleThread("personal", SPARK_SIDE_CHAT)).toBe(false);
    expect(isExpectedRoleThread("personal", ORDINARY_THREAD)).toBe(false);
    expect(isExpectedRoleThread("supervisor", MAC_SUPERVISOR)).toBe(true);
    expect(isExpectedRoleThread("supervisor", SPARK_PERSONAL)).toBe(false);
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

  it("recognizes 2-tier supervisor-less pavraNode members as bound mode on mobile without exposing legacy supervisors", () => {
    const nodeMember: MobilePavraEnvironmentCandidate = {
      environmentId: MAC_ENV,
      label: "Mac",
      connection: { phase: "connected" },
      serverConfig: {
        pavraNode: {
          role: "member",
          id: MAC_MACHINE_ID,
          name: "Mac",
          directWorkers: true,
          machineNotes: true,
          directDeliveries: true,
        },
      },
    };
    const resolved = resolveMobilePavraTargets({
      environments: [newCoordinatorEnv(true), nodeMember, standaloneEnv()],
      selectedEnvironmentId: MAC_ENV,
    });
    expect(resolved.mode).toBe("bound");
    expect(resolved.personalTargets).toEqual([
      { environmentId: SPARK_ENV, label: "Spark", role: "coordinator" },
    ]);
    expect(resolved.visibleSupervisors).toEqual([]);

    const offlineCoordinator = resolveMobilePavraTargets({
      environments: [nodeMember, standaloneEnv()],
      selectedEnvironmentId: null,
    });
    expect(offlineCoordinator.mode).toBe("bound");
    expect(offlineCoordinator.personalTargets).toEqual([]);
    expect(offlineCoordinator.coordinatorOffline).toBe(true);
  });
});
