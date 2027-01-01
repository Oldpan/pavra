import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  ProjectId,
  ProviderSessionId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  DeviceHostId,
  DeviceId,
  type DeviceHostSummary,
  type DevicePlatform,
  type DeviceServiceState,
  type DeviceSession,
  type DeviceSummary,
} from "@t3tools/contracts/device";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import * as ServerConfig from "../../../config.ts";
import * as DeviceService from "../../../device/DeviceService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { resolveHostId } from "./handlers.ts";
import * as DeviceHandlers from "./handlers.ts";
import { DeviceScreenshotToolkit, DeviceStandardToolkit } from "./tools.ts";

const hosts = [
  { id: "local", label: "This machine" },
  { id: "0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d", label: "oliverMac" },
].map((host): DeviceHostSummary => ({
  ...host,
  kind: host.id === "local" ? "local" : "ssh",
  platforms: [],
  hubInstalled: true,
  agentDeviceInstalled: true,
}));

describe("device tool helpers", () => {
  it.effect("resolves a host by exact id or case-insensitive label", () =>
    Effect.gen(function* () {
      const mac = "0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d";
      expect(yield* resolveHostId(hosts, undefined)).toBeUndefined();
      expect(yield* resolveHostId([...hosts, { ...hosts[1]!, label: "local" }], "local")).toBe(
        "local",
      );
      expect(yield* resolveHostId(hosts, mac)).toBe(mac);
      expect(yield* resolveHostId(hosts, "olivermac")).toBe(mac);
    }),
  );

  it.effect(
    "isolates Pavra workers from other threads' active or idle device claims, co-attachment, screenshots, and shutdown",
    () => {
      const workerThreadId = ThreadId.make("pavra-worker-secret-test");
      const otherActiveThreadId = ThreadId.make("thread-private-finance-42");
      const otherIdleThreadId = ThreadId.make("thread-idle-user-99");
      const hostId = DeviceHostId.make("local");
      const activeDeviceId = DeviceId.make("emulator-5554");
      const idleDeviceId = DeviceId.make("emulator-5556");
      const freeDeviceId = DeviceId.make("emulator-5558");
      const activeDevice: DeviceSummary = {
        id: activeDeviceId,
        hostId,
        platform: "android",
        name: "Pixel 9 Active",
        booted: true,
        physical: false,
        version: "15",
      };
      const idleDevice: DeviceSummary = {
        id: idleDeviceId,
        hostId,
        platform: "android",
        name: "Pixel 9 Idle",
        booted: true,
        physical: false,
        version: "15",
      };
      const freeDevice: DeviceSummary = {
        id: freeDeviceId,
        hostId,
        platform: "android",
        name: "Pixel 9 Free",
        booted: false,
        physical: false,
        version: "15",
      };
      const liveSessions: DeviceSession[] = [
        {
          threadId: otherActiveThreadId,
          hostId,
          deviceId: activeDeviceId,
          platform: "android",
          openedAt: "2026-12-26T00:00:00.000Z",
        },
        {
          threadId: otherIdleThreadId,
          hostId,
          deviceId: idleDeviceId,
          platform: "android",
          openedAt: "2026-12-26T00:00:00.000Z",
        },
      ];
      let releaseIdleClaimCalls = 0;
      const closeCalls: Array<{
        readonly threadId: ThreadId;
        readonly deviceId?: DeviceId | undefined;
        readonly shutdown?: boolean | undefined;
      }> = [];
      const currentState = (): DeviceServiceState => ({
        onboardingCompleted: true,
        agentAccessEnabled: true,
        hubBasePath: "/api/device",
        revision: 1,
        hostStatus: "ready",
        hosts: [
          {
            id: hostId,
            label: "This machine",
            kind: "local",
            platforms: [{ platform: "android", available: true }],
            hubInstalled: true,
            agentDeviceInstalled: true,
          },
        ],
        hostStatuses: { [hostId]: { status: "ready" } },
        devices: [activeDevice, idleDevice, freeDevice],
        sessions: [...liveSessions],
      });
      const deviceLayer = Layer.succeed(DeviceService.DeviceService, {
        list: Effect.sync(currentState),
        state: Effect.sync(currentState),
        locateDevice: ({ deviceId }: { readonly deviceId: DeviceId }) =>
          Effect.succeed(
            currentState().devices.find((d) => d.id === deviceId)
              ? {
                  _tag: "Some" as const,
                  value: currentState().devices.find((d) => d.id === deviceId)!,
                }
              : { _tag: "None" as const },
          ),
        locateSession: ({
          threadId,
          deviceId,
        }: {
          readonly threadId: ThreadId;
          readonly deviceId: DeviceId;
        }) => {
          const found = liveSessions.find(
            (s) => s.threadId === threadId && s.deviceId === deviceId,
          );
          return Effect.succeed(
            found ? { _tag: "Some" as const, value: found } : { _tag: "None" as const },
          );
        },
        sessionsForThread: (threadId: ThreadId) =>
          Effect.sync(() => liveSessions.filter((s) => s.threadId === threadId)),
        agentReadinessIfSupported: () => Effect.succeed(true),
        open: (input: {
          readonly threadId: ThreadId;
          readonly hostId: DeviceHostId;
          readonly deviceId: DeviceId;
          readonly platform: DevicePlatform;
        }) =>
          Effect.sync(() => {
            const session: DeviceSession = {
              threadId: input.threadId,
              hostId: input.hostId,
              deviceId: input.deviceId,
              platform: input.platform,
              openedAt: "2026-12-26T00:01:00.000Z",
            };
            liveSessions.push(session);
            return session;
          }),
        close: (input: {
          readonly threadId: ThreadId;
          readonly hostId?: DeviceHostId | undefined;
          readonly deviceId?: DeviceId | undefined;
          readonly shutdown?: boolean | undefined;
        }) =>
          Effect.sync(() => {
            closeCalls.push(input);
            for (let i = liveSessions.length - 1; i >= 0; i -= 1) {
              const s = liveSessions[i]!;
              if (
                s.threadId === input.threadId &&
                (input.deviceId === undefined || s.deviceId === input.deviceId)
              ) {
                liveSessions.splice(i, 1);
              }
            }
          }),
        agentClaims: ({
          threadId,
          hostId: targetHostId,
          deviceId,
        }: {
          readonly threadId: ThreadId;
          readonly hostId: DeviceHostId;
          readonly deviceId: DeviceId;
        }) =>
          Effect.sync(() =>
            liveSessions.filter(
              (s) =>
                s.threadId !== threadId && s.hostId === targetHostId && s.deviceId === deviceId,
            ),
          ),
        releaseIdleClaim: (_claim: unknown, idle: Effect.Effect<boolean>) =>
          Effect.suspend(() => {
            releaseIdleClaimCalls += 1;
            return Effect.as(idle, false);
          }),
        agentTarget: ({ deviceId }: { readonly deviceId: DeviceId }) =>
          Effect.succeed({
            agentDeviceId: deviceId,
            args: ["--session", "worker-sess"],
            session: "worker-sess",
          }),
        agentLauncher: () => Effect.succeedSome("agent-device"),
        screenshot: () =>
          Effect.succeed({
            device: freeDevice,
            png: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
          }),
      } as unknown as DeviceService.DeviceService["Service"]);

      const threadLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getThreadShell: (tid: ThreadId) =>
          Effect.succeed(
            tid === otherActiveThreadId
              ? {
                  id: otherActiveThreadId,
                  projectId: ProjectId.make("proj-other"),
                  title: "Top Secret Tax Audit",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  status: "running" as const,
                  activeRunId: RunId.make("run-active"),
                  pendingBackgroundTasks: [],
                  worktreePath: null,
                  deletedAt: null,
                  archivedAt: null,
                }
              : tid === otherIdleThreadId
                ? {
                    id: otherIdleThreadId,
                    projectId: ProjectId.make("proj-idle"),
                    title: "Idle Personal Banking",
                    providerInstanceId: ProviderInstanceId.make("codex"),
                    status: "idle" as const,
                    activeRunId: null,
                    pendingBackgroundTasks: [],
                    worktreePath: null,
                    deletedAt: null,
                    archivedAt: null,
                  }
                : {
                    id: workerThreadId,
                    projectId: ProjectId.make("proj-worker"),
                    title: "Worker",
                    providerInstanceId: ProviderInstanceId.make("codex"),
                    status: "running" as const,
                    activeRunId: RunId.make("run-worker"),
                    pendingBackgroundTasks: [],
                    worktreePath: null,
                    deletedAt: null,
                    archivedAt: null,
                  },
          ),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

      const projectLayer = Layer.succeed(ProjectService.ProjectService, {
        getById: () => Effect.succeedNone,
      } as unknown as ProjectService.ProjectService["Service"]);

      const envLayer = Layer.mergeAll(
        McpToolAccess.HandlersLayer.layer(DeviceHandlers.layerStandard),
        McpToolAccess.HandlersLayer.layer(DeviceHandlers.layerScreenshot),
        deviceLayer,
        threadLayer,
        projectLayer,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-device-worker-test-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        NodeServices.layer,
        Layer.succeed(HostProcess.Platform, "darwin"),
      );

      const workerScope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("local"),
        requestNamespace: "none",
        thread: {
          threadId: workerThreadId,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerSessionId: ProviderSessionId.make("ps-worker"),
          pavraWorker: true,
        },
        client: undefined,
        capabilities: new Set(["orchestration", "device"]),
        issuedAt: 1,
      };
      const devScope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("local"),
        requestNamespace: "none",
        thread: {
          threadId: ThreadId.make("thread-dev-1"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerSessionId: ProviderSessionId.make("ps-dev"),
        },
        client: undefined,
        capabilities: new Set(["orchestration", "device"]),
        issuedAt: 1,
      };

      const callStandard = (
        scope: McpInvocationContext.McpInvocationScope,
        tool: "device_list" | "device_open" | "device_close",
        params: Record<string, unknown>,
      ) =>
        DeviceStandardToolkit.pipe(
          Effect.flatMap((built) =>
            built
              .handle(tool, params as never)
              .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
          ),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provide(envLayer),
          Effect.result,
        );

      const callScreenshot = (
        scope: McpInvocationContext.McpInvocationScope,
        params: Record<string, unknown>,
      ) =>
        DeviceScreenshotToolkit.pipe(
          Effect.flatMap((built) =>
            built
              .handle("device_screenshot", params as never)
              .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
          ),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provide(envLayer),
          Effect.result,
        );

      return Effect.gen(function* () {
        // 1. device_list for Pavra Worker omits busy devices owned by other threads without leaking IDs/titles.
        const workerList = yield* callStandard(workerScope, "device_list", {});
        expect(Result.isSuccess(workerList)).toBe(true);
        const listedDevices = Result.isSuccess(workerList)
          ? (workerList.success.result as unknown as { readonly devices: DeviceSummary[] }).devices
          : [];
        expect(listedDevices.map((d) => d.id)).toEqual([freeDeviceId]);
        expect(JSON.stringify(workerList)).not.toContain("Top Secret Tax Audit");
        expect(JSON.stringify(workerList)).not.toContain("Idle Personal Banking");
        expect(JSON.stringify(workerList)).not.toContain(otherActiveThreadId);
        expect(JSON.stringify(workerList)).not.toContain(otherIdleThreadId);

        // 2. Pavra Worker cannot co-attach onto or screenshot another active thread's device.
        const activeOpen = yield* callStandard(workerScope, "device_open", {
          deviceId: activeDeviceId,
          hostId,
        });
        expect(Result.isFailure(activeOpen)).toBe(true);
        expect(String(Result.isFailure(activeOpen) ? activeOpen.failure : "")).not.toContain(
          "Top Secret Tax Audit",
        );
        expect(String(Result.isFailure(activeOpen) ? activeOpen.failure : "")).not.toContain(
          otherActiveThreadId,
        );
        const activeShot = yield* callScreenshot(workerScope, {
          deviceId: activeDeviceId,
          hostId,
        });
        expect(Result.isFailure(activeShot)).toBe(true);

        // 3. Pavra Worker cannot steal an idle thread's device claim (releaseIdleClaim is NEVER called!).
        const idleOpen = yield* callStandard(workerScope, "device_open", {
          deviceId: idleDeviceId,
          hostId,
        });
        expect(Result.isFailure(idleOpen)).toBe(true);
        expect(releaseIdleClaimCalls).toBe(0);
        expect(String(Result.isFailure(idleOpen) ? idleOpen.failure : "")).not.toContain(
          "Idle Personal Banking",
        );
        expect(String(Result.isFailure(idleOpen) ? idleOpen.failure : "")).not.toContain(
          otherIdleThreadId,
        );

        // 4. Auto-pick (no deviceId) skips busy devices and exclusively picks the free device.
        const autoOpen = yield* callStandard(workerScope, "device_open", {
          platform: "android",
          hostId,
        });
        expect(Result.isSuccess(autoOpen)).toBe(true);
        expect(
          Result.isSuccess(autoOpen)
            ? (autoOpen.success.result as { readonly device: DeviceSummary }).device.id
            : undefined,
        ).toBe(freeDeviceId);
        expect(releaseIdleClaimCalls).toBe(0);

        // 5. Pavra Worker cannot close or shut down another thread's device.
        const closeOther = yield* callStandard(workerScope, "device_close", {
          deviceId: activeDeviceId,
          hostId,
          shutdown: true,
        });
        expect(Result.isFailure(closeOther)).toBe(true);
        expect(closeCalls).toHaveLength(0);

        // 6. If a normal dev thread later co-attaches onto the worker's device, the worker cannot shut it down or screenshot it,
        //    but CAN release its own session cleanly via shutdown=false without affecting the dev thread's session!
        const devCoAttach = yield* callStandard(devScope, "device_open", {
          deviceId: freeDeviceId,
          hostId,
        });
        expect(Result.isSuccess(devCoAttach)).toBe(true);
        const shutdownShared = yield* callStandard(workerScope, "device_close", {
          deviceId: freeDeviceId,
          hostId,
          shutdown: true,
        });
        expect(Result.isFailure(shutdownShared)).toBe(true);
        expect(closeCalls).toHaveLength(0);
        const sharedShot = yield* callScreenshot(workerScope, {
          deviceId: freeDeviceId,
          hostId,
        });
        expect(Result.isFailure(sharedShot)).toBe(true);

        const detachShared = yield* callStandard(workerScope, "device_close", {
          deviceId: freeDeviceId,
          hostId,
          shutdown: false,
        });
        expect(Result.isSuccess(detachShared)).toBe(true);
        expect(closeCalls).toHaveLength(1);
        expect(closeCalls[0]?.threadId).toBe(workerThreadId);
        expect(closeCalls[0]?.deviceId).toBe(freeDeviceId);
        expect(closeCalls[0]?.shutdown).toBe(false);
        expect(
          liveSessions.some((s) => s.threadId === workerThreadId && s.deviceId === freeDeviceId),
        ).toBe(false);
        expect(
          liveSessions.some(
            (s) => s.threadId === devScope.thread!.threadId && s.deviceId === freeDeviceId,
          ),
        ).toBe(true);

        // Once the other thread leaves, the worker can reopen freeDevice exclusively and shut it down.
        const devIdx = liveSessions.findIndex(
          (s) => s.threadId === devScope.thread!.threadId && s.deviceId === freeDeviceId,
        );
        if (devIdx >= 0) liveSessions.splice(devIdx, 1);
        const reopenExclusive = yield* callStandard(workerScope, "device_open", {
          deviceId: freeDeviceId,
          hostId,
        });
        expect(Result.isSuccess(reopenExclusive)).toBe(true);
        const exclusiveShutdown = yield* callStandard(workerScope, "device_close", {
          deviceId: freeDeviceId,
          hostId,
          shutdown: true,
        });
        expect(Result.isSuccess(exclusiveShutdown)).toBe(true);
        expect(closeCalls).toHaveLength(2);
        expect(closeCalls[1]?.deviceId).toBe(freeDeviceId);
        expect(closeCalls[1]?.shutdown).toBe(true);

        // 7. Normal dev thread still receives full holder identification on active device.
        const devResult = yield* callStandard(devScope, "device_open", {
          deviceId: activeDeviceId,
          hostId,
        });
        expect(Result.isSuccess(devResult)).toBe(true);
        const devQuickStart = Result.isSuccess(devResult)
          ? (devResult.success.result as { readonly quickStart: string }).quickStart
          : "";
        expect(devQuickStart).toContain("Top Secret Tax Audit");
        expect(devQuickStart).toContain(otherActiveThreadId);
      }).pipe(Effect.scoped);
    },
  );
});
