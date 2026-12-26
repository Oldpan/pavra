import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_ASSISTANT_THREAD_PREFIX,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
} from "@t3tools/contracts/pavraAssistant";
import { PAVRA_SIDE_CHAT_PREFIX } from "@t3tools/contracts/pavraWorkspace";
import {
  McpCapabilityUnavailableError,
  PreviewAutomationUnavailableError,
} from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "./McpInvocationContext.ts";

it.effect("reports other missing capabilities with the neutral error", () => {
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["preview"]),
    issuedAt: 1,
  };

  return Effect.gen(function* () {
    const error = yield* McpInvocationContext.requireMcpCapability("pull-requests").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.flip,
    );

    expect(error).toBeInstanceOf(McpCapabilityUnavailableError);
    expect(error).toMatchObject({
      capability: "pull-requests",
      threadId: invocation.thread?.threadId,
    });

    const scope = yield* McpInvocationContext.requireMcpCapability("preview").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    );
    expect(scope).toBe(invocation);
  });
});

it.effect("refuses thread-owned capabilities to a caller signed in from outside a thread", () => {
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "client:session-1",
    thread: undefined,
    client: { sessionId: "session-1", label: "Claude Code", access: "auto" },
    capabilities: new Set(["preview", "orchestration"]),
    issuedAt: 1,
  };

  return Effect.gen(function* () {
    const error = yield* McpInvocationContext.requireThreadMcpCapability("preview").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.flip,
    );
    expect(error).toBeInstanceOf(PreviewAutomationUnavailableError);
    expect(error).toMatchObject({ capability: "preview", environmentId: "environment-1" });
    expect(error.threadId).toBeUndefined();
  });
});

it("acts at an administrator's ceiling for a client approved above it", () => {
  const scope = (
    access: McpInvocationContext.McpClientCaller["access"],
    narrowedTo?: McpInvocationContext.ClientModes,
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "client:session-1",
    thread: undefined,
    client: { sessionId: "session-1", label: "Claude Code", access, narrowedTo },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  });
  const modes = (invocation: McpInvocationContext.McpInvocationScope, ceiling?: "auto") =>
    McpInvocationContext.clientModeCeiling(
      McpInvocationContext.withRuntimeModeCeiling(invocation, ceiling).client,
    );

  expect(modes(scope("full-access"), "auto")).toEqual({
    runtimeMode: "auto",
    interactionMode: "default",
  });
  // A narrower request and the approved mode still win below the ceiling.
  expect(
    modes(
      scope("full-access", { runtimeMode: "approval-required", interactionMode: "plan" }),
      "auto",
    ),
  ).toEqual({ runtimeMode: "approval-required", interactionMode: "plan" });
  expect(modes(scope("auto-accept-edits"), "auto").runtimeMode).toBe("auto-accept-edits");
  expect(modes(scope("full-access")).runtimeMode).toBe("full-access");
  // The scope says what the ceiling is, for a thread caller too.
  expect(
    McpInvocationContext.withRuntimeModeCeiling(scope("full-access"), "auto").runtimeModeCeiling,
  ).toBe("auto");
  expect(
    McpInvocationContext.withRuntimeModeCeiling(
      { ...scope("full-access"), client: undefined },
      "auto",
    ).runtimeModeCeiling,
  ).toBe("auto");
});

it.effect("restricts pavraPersonalThreadsOnly to local non-subagent personal assistant chats", () =>
  Effect.gen(function* () {
    const check = (scope: McpInvocationContext.McpInvocationScope | undefined) =>
      Effect.sync(() => McpInvocationContext.pavraPersonalThreadsOnly()).pipe(
        scope === undefined
          ? (effect) => effect
          : Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      );
    const threadScope = (
      threadId: ThreadId,
      options?: {
        readonly subagent?: boolean;
        readonly client?: McpInvocationContext.McpClientCaller;
      },
    ): McpInvocationContext.McpInvocationScope => ({
      environmentId: EnvironmentId.make("environment-1"),
      requestNamespace: `session:${threadId}`,
      thread: {
        threadId,
        providerSessionId: `session:${threadId}`,
        providerInstanceId: ProviderInstanceId.make("codex"),
        ...(options?.subagent === undefined ? {} : { subagent: options.subagent }),
      },
      client: options?.client,
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    });

    const mainId = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}main`);
    const sideId = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}bd1429ea-dd44-41dd-979d-9abb961cf49c`);
    const supervisorId = ThreadId.make(`${PAVRA_SUPERVISOR_THREAD_PREFIX}mac`);
    const devId = ThreadId.make("thread:dev");

    expect(yield* check(threadScope(mainId))).toBe(true);
    expect(yield* check(threadScope(sideId))).toBe(true);
    expect(yield* check(threadScope(supervisorId))).toBe(false);
    expect(yield* check(threadScope(devId))).toBe(false);
    expect(yield* check(threadScope(mainId, { subagent: true }))).toBe(false);
    expect(yield* check(threadScope(sideId, { subagent: true }))).toBe(false);
    expect(
      yield* check(
        threadScope(mainId, {
          client: { sessionId: "peer-1", label: "Peer", access: "full-access", linked: true },
        }),
      ),
    ).toBe(false);
    expect(
      yield* check({
        environmentId: EnvironmentId.make("environment-1"),
        requestNamespace: "client:1",
        thread: undefined,
        client: { sessionId: "client-1", label: "Outside", access: "full-access" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      }),
    ).toBe(false);
    expect(yield* check(undefined)).toBe(false);
  }),
);
