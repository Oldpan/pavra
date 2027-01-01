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
  type DeviceSummary,
} from "@t3tools/contracts/device";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
import { DeviceStandardToolkit } from "./tools.ts";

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
    "redacts other active thread titles and IDs from device_open quickStart for Pavra workers",
    () => {
      const workerThreadId = ThreadId.make("pavra-worker-secret-test");
      const otherThreadId = ThreadId.make("thread-private-finance-42");
      const hostId = DeviceHostId.make("local");
      const deviceId = DeviceId.make("emulator-5554");
      const device: DeviceSummary = {
        id: deviceId,
        hostId,
        platform: "android",
        name: "Pixel 9",
        booted: true,
        physical: false,
        version: "15",
      };
      const state: DeviceServiceState = {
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
        devices: [device],
        sessions: [],
      };
      const deviceLayer = Layer.succeed(DeviceService.DeviceService, {
        list: Effect.succeed(state),
        state: Effect.succeed(state),
        locateDevice: () => Effect.succeedSome(device),
        agentReadinessIfSupported: () => Effect.succeed(true),
        open: (input: {
          readonly threadId: ThreadId;
          readonly hostId: DeviceHostId;
          readonly deviceId: DeviceId;
          readonly platform: DevicePlatform;
        }) =>
          Effect.succeed({
            id: "sess-1",
            threadId: input.threadId,
            hostId: input.hostId,
            deviceId: input.deviceId,
            platform: input.platform,
          }),
        agentClaims: () =>
          Effect.succeed([{ threadId: otherThreadId, hostId, deviceId, session: "other-session" }]),
        releaseIdleClaim: (_claim: unknown, idle: Effect.Effect<boolean>) => Effect.as(idle, false),
        agentTarget: () =>
          Effect.succeed({
            agentDeviceId: deviceId,
            args: ["--session", "worker-sess"],
            session: "worker-sess",
          }),
        agentLauncher: () => Effect.succeedSome("agent-device"),
      } as unknown as DeviceService.DeviceService["Service"]);

      const threadLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getThreadShell: (tid: ThreadId) =>
          Effect.succeed(
            tid === otherThreadId
              ? {
                  id: otherThreadId,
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
        deviceLayer,
        threadLayer,
        projectLayer,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-device-worker-test-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        NodeServices.layer,
        Layer.succeed(HostProcess.Platform, "darwin"),
      );

      const invokeOpen = (scope: McpInvocationContext.McpInvocationScope) =>
        DeviceStandardToolkit.pipe(
          Effect.flatMap((built) =>
            built
              .handle("device_open", { deviceId, hostId } as never)
              .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
          ),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provide(envLayer),
        );

      return Effect.gen(function* () {
        const workerResult = yield* invokeOpen({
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
        });
        const workerQuickStart = (workerResult.result as { readonly quickStart: string })
          .quickStart;
        expect(workerQuickStart).toContain("Another session also has this device open");
        expect(workerQuickStart).not.toContain("Top Secret Tax Audit");
        expect(workerQuickStart).not.toContain(otherThreadId);

        // Normal dev thread still receives full holder identification.
        const devResult = yield* invokeOpen({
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
        });
        const devQuickStart = (devResult.result as { readonly quickStart: string }).quickStart;
        expect(devQuickStart).toContain("Top Secret Tax Audit");
        expect(devQuickStart).toContain(otherThreadId);
      }).pipe(Effect.scoped);
    },
  );
});
