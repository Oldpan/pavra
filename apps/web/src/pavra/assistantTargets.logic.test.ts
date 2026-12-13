import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildMemorySaveRequest,
  buildPersonalMemoryLoadRequest,
  buildPersonalOpenRequest,
  buildSupervisorMemoryLoadRequest,
  buildSupervisorOpenRequest,
  classifyMemorySaveResult,
  doesMemorySnapshotMatchTarget,
  resolvePavraTargets,
  type PavraEnvironmentCandidate,
} from "./assistantTargets.logic";

const SPARK_ENV = EnvironmentId.make("env-spark");
const MAC_ENV = EnvironmentId.make("env-mac");
const LOCAL_ENV = EnvironmentId.make("env-local");
const SPARK_SUPERVISOR = ThreadId.make("pavra-supervisor-spark");
const MAC_SUPERVISOR = ThreadId.make("pavra-supervisor-mac");
const SPARK_PERSONAL = ThreadId.make("pavra-assistant-spark");
const LOCAL_PERSONAL = ThreadId.make("pavra-assistant-local");

function coordinatorEnv(connected = true): PavraEnvironmentCandidate {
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

function memberEnv(connected = true): PavraEnvironmentCandidate {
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
  it("prefers the unique coordinator for personal assistant even when working on a member or standalone host", () => {
    const resolved = resolvePavraTargets({
      environments: [memberEnv(true), standaloneEnv(), coordinatorEnv(true)],
      route: scopeThreadRef(MAC_ENV, ThreadId.make("thread-work-1")),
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
    expect(resolved.supervisors.map((entry) => entry.machineName)).toEqual(["Spark", "Mac"]);
    expect(resolved.activeSupervisor).toBeNull();
  });

  it("refuses to create or redirect a personal assistant when a bound coordinator disconnects", () => {
    const resolved = resolvePavraTargets({
      environments: [coordinatorEnv(false), memberEnv(true), standaloneEnv()],
      route: scopeThreadRef(MAC_ENV, MAC_SUPERVISOR),
      primaryEnvironmentId: LOCAL_ENV,
      selectedEnvironmentId: LOCAL_ENV,
    });

    expect(resolved.mode).toBe("bound");
    expect(resolved.personalTarget).toBeNull();
    expect(resolved.personalTargets).toEqual([]);
    expect(resolved.coordinatorOffline).toBe(true);
    expect(resolved.offlineCoordinatorName).toBe("Spark");
    expect(resolved.connectedSupervisors).toEqual([
      {
        environmentId: MAC_ENV,
        machineName: "Mac",
        machineRole: "member",
        supervisorThreadId: MAC_SUPERVISOR,
        connected: true,
      },
    ]);
    expect(resolved.activeSupervisor?.environmentId).toBe(MAC_ENV);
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
      route: null,
      primaryEnvironmentId: LOCAL_ENV,
      selectedEnvironmentId: null,
    });

    expect(resolved.mode).toBe("standalone");
    expect(resolved.personalTarget).toBeNull();
    expect(resolved.personalTargets).toEqual([]);
    expect(resolved.supervisors).toEqual([]);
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

  it("binds saves to role + thread + id and rejects role or thread mismatches", () => {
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
