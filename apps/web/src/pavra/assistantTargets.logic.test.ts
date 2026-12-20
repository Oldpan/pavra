import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, PAVRA_SIDE_CHAT_PREFIX, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildMemorySaveRequest,
  buildPersonalMemoryLoadRequest,
  buildPersonalOpenRequest,
  buildSupervisorMemoryLoadRequest,
  buildSupervisorOpenRequest,
  classifyMemorySaveResult,
  doesMemorySnapshotMatchTarget,
  isExpectedRoleThread,
  resolvePavraTargets,
  type PavraEnvironmentCandidate,
} from "./assistantTargets.logic";

const SPARK_ENV = EnvironmentId.make("env-spark");
const SECOND_HOST_ENV = EnvironmentId.make("env-host-b");
const MAC_ENV = EnvironmentId.make("env-mac");
const LINUX_ENV = EnvironmentId.make("env-linux");
const MINI_ENV = EnvironmentId.make("env-mini");
const LOCAL_ENV = EnvironmentId.make("env-local");

const HOST_ID = "a".repeat(64);
const SECOND_HOST_ID = "b".repeat(64);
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
const LOCAL_PERSONAL = ThreadId.make("pavra-assistant-local");
const ORDINARY_THREAD = ThreadId.make("thread-work-1");

function newCoordinatorEnv(
  connected = true,
  options?: {
    readonly environmentId?: EnvironmentId;
    readonly id?: string;
    readonly name?: string;
    readonly pavraAssistant?: true;
  },
): PavraEnvironmentCandidate {
  const name = options?.name ?? "Spark";
  return {
    environmentId: options?.environmentId ?? SPARK_ENV,
    label: `${name} host`,
    connection: { phase: connected ? "connected" : "reconnecting" },
    serverConfig: {
      ...(options?.pavraAssistant === undefined ? { pavraAssistant: true as const } : {}),
      pavraHost: {
        role: "coordinator",
        id: options?.id ?? HOST_ID,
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
): PavraEnvironmentCandidate {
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
        taskProgress: true,
        sideChatTasks: true,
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
): PavraEnvironmentCandidate {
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

function standaloneEnv(id = LOCAL_ENV, label = "Local dev"): PavraEnvironmentCandidate {
  return {
    environmentId: id,
    label,
    connection: { phase: "connected" },
    serverConfig: {
      pavraAssistant: true,
    },
  };
}

describe("resolvePavraTargets", () => {
  it("resolves a new pavraHost coordinator with zero members as personal assistant only", () => {
    const resolved = resolvePavraTargets({
      environments: [newCoordinatorEnv(true)],
      route: scopeThreadRef(SPARK_ENV, ORDINARY_THREAD),
      primaryEnvironmentId: SPARK_ENV,
      selectedEnvironmentId: null,
    });

    expect(resolved.mode).toBe("bound");
    expect(resolved.coordinatorOffline).toBe(false);
    expect(resolved.personalTarget).toEqual({
      environmentId: SPARK_ENV,
      label: "Spark",
      role: "coordinator",
    });
    expect(resolved.supervisors).toEqual([]);
    expect(resolved.connectedSupervisors).toEqual([]);
    expect(resolved.activeSupervisor).toBeNull();
  });

  it("pins personal assistant to the coordinator and exposes only N member machines as supervisors", () => {
    const resolved = resolvePavraTargets({
      environments: [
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
      ],
      route: scopeThreadRef(MAC_ENV, ORDINARY_THREAD),
      primaryEnvironmentId: LOCAL_ENV,
      selectedEnvironmentId: LOCAL_ENV,
    });

    expect(resolved.mode).toBe("bound");
    expect(resolved.coordinatorOffline).toBe(false);
    expect(resolved.personalTarget).toEqual({
      environmentId: SPARK_ENV,
      label: "Spark",
      role: "coordinator",
    });
    expect(resolved.personalTargets).toEqual([
      { environmentId: SPARK_ENV, label: "Spark", role: "coordinator" },
    ]);
    expect(resolved.supervisors).toEqual([
      {
        environmentId: MAC_ENV,
        machineName: "Mac",
        machineRole: "member",
        supervisorThreadId: MAC_SUPERVISOR,
        connected: true,
      },
      {
        environmentId: LINUX_ENV,
        machineName: "Linux",
        machineRole: "member",
        supervisorThreadId: LINUX_SUPERVISOR,
        connected: true,
      },
      {
        environmentId: MINI_ENV,
        machineName: "Mini",
        machineRole: "member",
        supervisorThreadId: MINI_SUPERVISOR,
        connected: false,
      },
    ]);
    expect(resolved.connectedSupervisors.map((entry) => entry.machineName)).toEqual([
      "Mac",
      "Linux",
    ]);
    expect(resolved.activeSupervisor).toBeNull();
  });

  it("recognizes legacy coordinator pavraMachine as assistant host only and never exposes it as a supervisor", () => {
    const resolved = resolvePavraTargets({
      environments: [legacyCoordinatorEnv(true), memberEnv(true, { legacy: true })],
      route: scopeThreadRef(SPARK_ENV, SPARK_SUPERVISOR),
      primaryEnvironmentId: SPARK_ENV,
      selectedEnvironmentId: null,
    });

    expect(resolved.mode).toBe("bound");
    expect(resolved.coordinatorOffline).toBe(false);
    expect(resolved.personalTarget).toEqual({
      environmentId: SPARK_ENV,
      label: "Spark",
      role: "coordinator",
    });
    expect(resolved.supervisors).toEqual([
      {
        environmentId: MAC_ENV,
        machineName: "Mac",
        machineRole: "member",
        supervisorThreadId: MAC_SUPERVISOR,
        connected: true,
      },
    ]);
    expect(resolved.activeSupervisor).toBeNull();
  });

  it("refuses to create or redirect a personal assistant when a bound coordinator disconnects", () => {
    for (const offlineCoordinator of [newCoordinatorEnv(false), legacyCoordinatorEnv(false)]) {
      const resolved = resolvePavraTargets({
        environments: [
          offlineCoordinator,
          memberEnv(true, { pavraAssistant: true }),
          standaloneEnv(),
        ],
        route: scopeThreadRef(MAC_ENV, MAC_SUPERVISOR),
        primaryEnvironmentId: LOCAL_ENV,
        selectedEnvironmentId: LOCAL_ENV,
      });

      expect(resolved.mode).toBe("bound");
      expect(resolved.personalTarget).toBeNull();
      expect(resolved.personalTargets).toEqual([]);
      expect(resolved.coordinatorOffline).toBe(true);
      expect(resolved.offlineCoordinatorName).toBe("Spark");
      expect(resolved.supervisors).toEqual([
        {
          environmentId: MAC_ENV,
          machineName: "Mac",
          machineRole: "member",
          supervisorThreadId: MAC_SUPERVISOR,
          connected: true,
        },
      ]);
      expect(resolved.connectedSupervisors).toEqual(resolved.supervisors);
      expect(resolved.activeSupervisor?.environmentId).toBe(MAC_ENV);
    }
  });

  it("stays in bound mode when an offline new pavraHost coordinator is paired alongside a standalone host with no members", () => {
    const resolved = resolvePavraTargets({
      environments: [newCoordinatorEnv(false), standaloneEnv()],
      route: null,
      primaryEnvironmentId: LOCAL_ENV,
      selectedEnvironmentId: LOCAL_ENV,
    });

    expect(resolved.mode).toBe("bound");
    expect(resolved.personalTarget).toBeNull();
    expect(resolved.personalTargets).toEqual([]);
    expect(resolved.coordinatorOffline).toBe(true);
    expect(resolved.offlineCoordinatorName).toBe("Spark");
    expect(resolved.supervisors).toEqual([]);
  });

  it("stays in bound mode with coordinatorOffline when only a member has loaded config", () => {
    const unresolvedCoordinator: PavraEnvironmentCandidate = {
      environmentId: SPARK_ENV,
      label: "Spark",
      connection: { phase: "offline" },
      serverConfig: null,
    };
    const resolved = resolvePavraTargets({
      environments: [unresolvedCoordinator, memberEnv(true), standaloneEnv()],
      route: null,
      primaryEnvironmentId: LOCAL_ENV,
      selectedEnvironmentId: null,
    });

    expect(resolved.mode).toBe("bound");
    expect(resolved.personalTarget).toBeNull();
    expect(resolved.coordinatorOffline).toBe(true);
    expect(resolved.offlineCoordinatorName).toBeNull();
  });

  it("does not silently redirect across multiple coordinator hosts when one goes offline or primary is a member", () => {
    const hostAOffline = newCoordinatorEnv(false, {
      environmentId: SPARK_ENV,
      id: HOST_ID,
      name: "Host A",
    });
    const hostBOnline = legacyCoordinatorEnv(true, {
      environmentId: SECOND_HOST_ENV,
      name: "Host B",
    });

    // When the selected or active coordinator disconnects while another coordinator is online,
    // keep personalTarget null so clicks/memory edits never silently jump to the other host.
    const pinnedOffline = resolvePavraTargets({
      environments: [hostAOffline, hostBOnline, memberEnv(true)],
      route: scopeThreadRef(SPARK_ENV, SPARK_PERSONAL),
      primaryEnvironmentId: SECOND_HOST_ENV,
      selectedEnvironmentId: null,
    });
    expect(pinnedOffline.mode).toBe("bound");
    expect(pinnedOffline.personalTarget).toBeNull();
    expect(pinnedOffline.personalTargets).toEqual([
      { environmentId: SECOND_HOST_ENV, label: "Host B", role: "coordinator" },
    ]);
    expect(pinnedOffline.coordinatorOffline).toBe(true);
    expect(pinnedOffline.offlineCoordinatorName).toBe("Host A");
    expect(pinnedOffline.supervisors.map((entry) => entry.machineName)).toEqual(["Mac"]);

    // Explicitly selecting the online coordinator switches cleanly.
    const explicitlySelected = resolvePavraTargets({
      environments: [hostAOffline, hostBOnline, memberEnv(true)],
      route: scopeThreadRef(SPARK_ENV, SPARK_PERSONAL),
      primaryEnvironmentId: MAC_ENV,
      selectedEnvironmentId: SECOND_HOST_ENV,
    });
    expect(explicitlySelected.personalTarget).toEqual({
      environmentId: SECOND_HOST_ENV,
      label: "Host B",
      role: "coordinator",
    });
    expect(explicitlySelected.coordinatorOffline).toBe(false);
    expect(explicitlySelected.offlineCoordinatorName).toBeNull();

    // When both coordinators are online and primary is a member, never guess a host.
    const ambiguousPrimary = resolvePavraTargets({
      environments: [
        newCoordinatorEnv(true, { environmentId: SPARK_ENV, id: HOST_ID, name: "Host A" }),
        newCoordinatorEnv(true, {
          environmentId: SECOND_HOST_ENV,
          id: SECOND_HOST_ID,
          name: "Host B",
        }),
        memberEnv(true),
      ],
      route: scopeThreadRef(MAC_ENV, ORDINARY_THREAD),
      primaryEnvironmentId: MAC_ENV,
      selectedEnvironmentId: null,
    });
    expect(ambiguousPrimary.personalTarget).toBeNull();
    expect(ambiguousPrimary.personalTargets.map((entry) => entry.label)).toEqual([
      "Host A",
      "Host B",
    ]);
    expect(ambiguousPrimary.coordinatorOffline).toBe(false);

    // A side chat on Host A keeps Host A selected among multiple coordinators without claiming main route.
    const onSideChat = resolvePavraTargets({
      environments: [
        newCoordinatorEnv(true, { environmentId: SPARK_ENV, id: HOST_ID, name: "Host A" }),
        newCoordinatorEnv(true, {
          environmentId: SECOND_HOST_ENV,
          id: SECOND_HOST_ID,
          name: "Host B",
        }),
      ],
      route: scopeThreadRef(SPARK_ENV, SPARK_SIDE_CHAT),
      primaryEnvironmentId: SECOND_HOST_ENV,
      selectedEnvironmentId: null,
    });
    expect(onSideChat.personalTarget?.environmentId).toBe(SPARK_ENV);
    expect(onSideChat.activePersonalRoute).toBeNull();
  });

  it("preserves standalone development behavior when no machine is bound", () => {
    const resolved = resolvePavraTargets({
      environments: [standaloneEnv()],
      route: scopeThreadRef(LOCAL_ENV, LOCAL_PERSONAL),
      primaryEnvironmentId: LOCAL_ENV,
      selectedEnvironmentId: null,
    });

    expect(resolved.mode).toBe("standalone");
    expect(resolved.coordinatorOffline).toBe(false);
    expect(resolved.supervisors).toEqual([]);
    expect(resolved.personalTarget).toEqual({
      environmentId: LOCAL_ENV,
      label: "Local dev",
      role: "standalone",
    });
  });

  it("never exposes a personal assistant or supervisor on non-Pavra servers", () => {
    const upstream: PavraEnvironmentCandidate = {
      environmentId: LOCAL_ENV,
      label: "Upstream",
      connection: { phase: "connected" },
      serverConfig: {},
    };
    const resolved = resolvePavraTargets({
      environments: [upstream],
      route: scopeThreadRef(LOCAL_ENV, ORDINARY_THREAD),
      primaryEnvironmentId: LOCAL_ENV,
      selectedEnvironmentId: null,
    });

    expect(resolved.mode).toBe("standalone");
    expect(resolved.personalTarget).toBeNull();
    expect(resolved.personalTargets).toEqual([]);
    expect(resolved.supervisors).toEqual([]);
    expect(resolved.activePersonalRoute).toBeNull();
    expect(resolved.activeSupervisor).toBeNull();
  });

  it("recognizes 2-tier supervisor-less pavraNode members as bound mode without exposing legacy supervisors", () => {
    const nodeMember: PavraEnvironmentCandidate = {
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
    const resolved = resolvePavraTargets({
      environments: [newCoordinatorEnv(true), nodeMember, standaloneEnv()],
      route: scopeThreadRef(MAC_ENV, ORDINARY_THREAD),
      primaryEnvironmentId: MAC_ENV,
      selectedEnvironmentId: null,
    });
    expect(resolved.mode).toBe("bound");
    expect(resolved.personalTarget).toEqual({
      environmentId: SPARK_ENV,
      label: "Spark",
      role: "coordinator",
    });
    expect(resolved.supervisors).toEqual([]);

    const offlineOnlyMember = resolvePavraTargets({
      environments: [nodeMember, standaloneEnv()],
      route: null,
      primaryEnvironmentId: LOCAL_ENV,
      selectedEnvironmentId: null,
    });
    expect(offlineOnlyMember.mode).toBe("bound");
    expect(offlineOnlyMember.personalTarget).toBeNull();
    expect(offlineOnlyMember.coordinatorOffline).toBe(true);
  });
});

describe("pavra request and memory binding helpers", () => {
  it("keeps supervisor open and memory read strictly role-scoped without creating a supervisor", () => {
    expect(buildPersonalOpenRequest("Personal assistant")).toEqual({
      action: "open",
      role: "personal",
      initialTitle: "Personal assistant",
    });
    expect(buildSupervisorOpenRequest()).toEqual({
      action: "open",
      role: "supervisor",
    });

    const supervisorLoad = buildSupervisorMemoryLoadRequest({
      environmentId: MAC_ENV,
      machineName: "Mac",
      machineRole: "member",
      supervisorThreadId: MAC_SUPERVISOR,
      connected: true,
    });
    expect(supervisorLoad).toEqual({
      request: { action: "read", role: "supervisor" },
      expectedThreadId: MAC_SUPERVISOR,
    });

    const personalRead = buildPersonalMemoryLoadRequest({
      targetEnvironmentId: SPARK_ENV,
      activePersonalRoute: scopeThreadRef(SPARK_ENV, SPARK_PERSONAL),
      initialTitle: "Personal assistant",
    });
    expect(personalRead).toEqual({
      request: { action: "read", role: "personal" },
      expectedThreadId: SPARK_PERSONAL,
    });

    const personalCrossHost = buildPersonalMemoryLoadRequest({
      targetEnvironmentId: SPARK_ENV,
      activePersonalRoute: scopeThreadRef(LOCAL_ENV, LOCAL_PERSONAL),
      initialTitle: "Personal assistant",
    });
    expect(personalCrossHost).toEqual({
      request: { action: "open", role: "personal", initialTitle: "Personal assistant" },
      expectedThreadId: null,
    });
  });

  it("rejects side chats and ordinary threads as main personal threads and binds saves strictly", () => {
    expect(isExpectedRoleThread("personal", SPARK_PERSONAL)).toBe(true);
    expect(isExpectedRoleThread("personal", SPARK_SIDE_CHAT)).toBe(false);
    expect(isExpectedRoleThread("personal", MAC_SUPERVISOR)).toBe(false);
    expect(isExpectedRoleThread("personal", ORDINARY_THREAD)).toBe(false);
    expect(isExpectedRoleThread("supervisor", MAC_SUPERVISOR)).toBe(true);
    expect(isExpectedRoleThread("supervisor", SPARK_PERSONAL)).toBe(false);
    expect(isExpectedRoleThread("supervisor", ORDINARY_THREAD)).toBe(false);

    const save = buildMemorySaveRequest({
      role: "supervisor",
      snapshot: {
        id: "11111111-1111-4111-8111-111111111111",
        revision: "a".repeat(64),
      },
      content: "Keep local builds quiet.",
    });
    expect(save).toEqual({
      action: "save",
      role: "supervisor",
      id: "11111111-1111-4111-8111-111111111111",
      revision: "a".repeat(64),
      content: "Keep local builds quiet.",
    });

    expect(
      doesMemorySnapshotMatchTarget({
        role: "supervisor",
        snapshot: {
          id: "11111111-1111-4111-8111-111111111111",
          threadId: MAC_SUPERVISOR,
        },
        expectedThreadId: MAC_SUPERVISOR,
        expectedId: "11111111-1111-4111-8111-111111111111",
      }),
    ).toBe(true);

    // A personal assistant thread must never satisfy a supervisor target.
    expect(
      doesMemorySnapshotMatchTarget({
        role: "supervisor",
        snapshot: {
          id: "11111111-1111-4111-8111-111111111111",
          threadId: SPARK_PERSONAL,
        },
        expectedThreadId: null,
      }),
    ).toBe(false);

    expect(
      doesMemorySnapshotMatchTarget({
        role: "supervisor",
        snapshot: {
          id: "11111111-1111-4111-8111-111111111111",
          threadId: SPARK_SUPERVISOR,
        },
        expectedThreadId: MAC_SUPERVISOR,
      }),
    ).toBe(false);

    const latest = {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Mac",
      projectId: ProjectId.make("pavra-home-mac"),
      threadId: MAC_SUPERVISOR,
      content: "Updated elsewhere",
      revision: "b".repeat(64),
      conflict: true,
    };
    expect(
      classifyMemorySaveResult({
        role: "supervisor",
        expectedThreadId: MAC_SUPERVISOR,
        expectedId: "11111111-1111-4111-8111-111111111111",
        result: latest,
      }),
    ).toEqual({ kind: "conflict", latest });

    expect(
      classifyMemorySaveResult({
        role: "supervisor",
        expectedThreadId: MAC_SUPERVISOR,
        expectedId: "11111111-1111-4111-8111-111111111111",
        result: { ...latest, conflict: false },
      }),
    ).toEqual({ kind: "saved" });

    expect(
      classifyMemorySaveResult({
        role: "supervisor",
        expectedThreadId: MAC_SUPERVISOR,
        expectedId: "11111111-1111-4111-8111-111111111111",
        result: { ...latest, threadId: SPARK_SUPERVISOR },
      }),
    ).toEqual({ kind: "mismatch" });
  });
});
