import { expect, it } from "@effect/vitest";
import { AuthAdministrativeClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectWriteFileInput } from "@t3tools/contracts/project";
import type { ReviewDiffPreviewInput } from "@t3tools/contracts/review";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createProjectEnvironmentAtoms } from "./projectCommands.ts";
import { createReviewEnvironmentAtoms } from "./review.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("project-commands"),
  label: "Project commands",
  httpBaseUrl: "https://project-commands.example.test",
  wsBaseUrl: "wss://project-commands.example.test",
});

it.effect("saving a file refreshes uncommitted diffs of the repositories that contain it", () =>
  Effect.gen(function* () {
    const reads = new Map<string, number>();
    const rpcSession = {
      client: {
        [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
          Effect.sync(() => {
            const key = `${input.cwd}@${input.commitSha ?? "working-tree"}`;
            reads.set(key, (reads.get(key) ?? 0) + 1);
            return { cwd: input.cwd, generatedAt: DateTime.makeUnsafe(0), sources: [] };
          }),
        [WS_METHODS.projectsWriteFile]: (input: ProjectWriteFileInput) =>
          Effect.succeed({ relativePath: input.relativePath }),
      },
    } as unknown as RpcSession.RpcSession;
    const state: SupervisorConnectionState = {
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    };
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: TARGET,
      state: yield* SubscriptionRef.make(state),
      session: yield* SubscriptionRef.make(Option.some(rpcSession)),
      prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
    const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
      _environmentId,
      effect,
    ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
      _environmentId,
      stream,
    ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(
          EnvironmentRegistry.EnvironmentRegistry,
          EnvironmentRegistry.EnvironmentRegistry.of({
            run,
            followStream,
            stateChanges: () => SubscriptionRef.changes(supervisor.state),
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        ),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size)),
        ),
      ),
    );
    const projects = createProjectEnvironmentAtoms(runtime, { projectAtom: () => Atom.make(null) });
    const review = createReviewEnvironmentAtoms(runtime);
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const previews = [
      { cwd: "/workspace/nested" },
      { cwd: "/workspace/nested", commitSha: "abc123" },
      { cwd: "/elsewhere" },
    ].map((input) => review.diffPreview({ environmentId: TARGET.environmentId, input }));
    const settle = Effect.forEach(previews, (preview) =>
      // getResult resumes inside the query's listener and only unsubscribes once this yields.
      AtomRegistry.getResult(registry, preview, { suspendOnWaiting: true }).pipe(
        Effect.tap(() => Effect.yieldNow),
      ),
    );
    for (const preview of previews) registry.mount(preview);
    yield* settle;

    yield* projects.writeFile.run(registry, {
      environmentId: TARGET.environmentId,
      input: { cwd: "/workspace", relativePath: "nested/src/a.ts", contents: "saved" },
    });
    yield* settle;

    expect(Object.fromEntries(reads)).toEqual({
      "/workspace/nested@working-tree": 2,
      "/workspace/nested@abc123": 1,
      "/elsewhere@working-tree": 1,
    });
  }),
);

it.effect(
  "gates pavraStudyGoalNow, pavraDecideGoalSuggestion, and executeIdea on coordinator role (rejects member hosts even if capability booleans are set)",
  () =>
    Effect.gen(function* () {
      let rpcCalls = 0;
      const rpcSession = {
        client: {
          [WS_METHODS.pavraStudyGoalNow]: () =>
            Effect.sync(() => {
              rpcCalls += 1;
              return {};
            }),
          [WS_METHODS.pavraDecideGoalSuggestion]: () =>
            Effect.sync(() => {
              rpcCalls += 1;
              return {};
            }),
          [WS_METHODS.pavraUpdateJournal]: () =>
            Effect.sync(() => {
              rpcCalls += 1;
              return undefined;
            }),
          [WS_METHODS.pavraUpdateSpaceApp]: () =>
            Effect.sync(() => {
              rpcCalls += 1;
              return {
                spaceId: "00000000-0000-4000-8000-000000000002",
                mode: "markdown",
                revision: "rev-1",
                proposal: null,
                versions: [],
                state: {},
              };
            }),
          [WS_METHODS.pavraGetSpaceContext]: () =>
            Effect.sync(() => {
              rpcCalls += 1;
              return {
                space: {
                  id: "00000000-0000-4000-8000-000000000002",
                  title: "Space",
                  kind: "markdown",
                  version: 0,
                },
                goals: [],
                tasks: [],
              };
            }),
          [WS_METHODS.pavraBuildSpaceProposal]: () =>
            Effect.sync(() => {
              rpcCalls += 1;
              return {};
            }),
          [WS_METHODS.pavraDismissSpaceProposal]: () =>
            Effect.sync(() => {
              rpcCalls += 1;
              return {};
            }),
          [WS_METHODS.pavraRespondTaskRequest]: () =>
            Effect.sync(() => {
              rpcCalls += 1;
              return undefined;
            }),
        },
      } as unknown as RpcSession.RpcSession;
      const state: SupervisorConnectionState = {
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "connected",
        attempt: 1,
        generation: 1,
      };
      const preparedConnection: PreparedConnection = {
        environmentId: TARGET.environmentId,
        label: TARGET.label,
        httpBaseUrl: TARGET.httpBaseUrl,
        socketUrl: TARGET.wsBaseUrl,
        httpAuthorization: null,
        target: TARGET,
      };
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(state),
        session: yield* SubscriptionRef.make(Option.some(rpcSession)),
        prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
          Option.some(preparedConnection),
        ),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
        _environmentId,
        effect,
      ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
        _environmentId,
        stream,
      ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const ownerSessionJson = JSON.stringify({
        authenticated: true,
        auth: {
          policy: "loopback-browser",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["browser-session-cookie"],
          sessionCookieName: "t3_session",
        },
        scopes: [...AuthAdministrativeClientScopes],
        permissions: [...AuthAdministrativeClientScopes],
      });
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(
            EnvironmentRegistry.EnvironmentRegistry,
            EnvironmentRegistry.EnvironmentRegistry.of({
              run,
              followStream,
              stateChanges: () => SubscriptionRef.changes(supervisor.state),
            } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          ),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(ownerSessionJson, {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                ),
              ),
            ),
          ),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size)),
          ),
        ),
      );
      const memberConfig = {
        pavraJournal: true,
        pavraProactiveOutreach: true,
        pavraExecutableIdeas: true,
        pavraGoalBookkeeping: true,
        pavraInteractiveSpaces: true,
        pavraTaskApprovals: false,
        pavraMachine: {
          role: "member",
          id: "b".repeat(64),
          name: "Member Mac",
          supervisorThreadId: ThreadId.make("pavra-supervisor-member"),
        },
      } as unknown as ServerConfig;
      const coordinatorConfig = {
        pavraJournal: true,
        pavraProactiveOutreach: true,
        pavraExecutableIdeas: true,
        pavraGoalBookkeeping: true,
        pavraInteractiveSpaces: true,
        pavraTaskApprovals: true,
        pavraMachine: {
          role: "coordinator",
          id: "a".repeat(64),
          name: "Coordinator Spark",
          supervisorThreadId: ThreadId.make("pavra-supervisor-coord"),
        },
      } as unknown as ServerConfig;
      const configAtom = Atom.make<ServerConfig | null>(memberConfig);
      const projects = createProjectEnvironmentAtoms(runtime, {
        projectAtom: () => Atom.make(null),
        serverConfigValueAtom: () => configAtom,
      });
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const mainThread = ThreadId.make("pavra-assistant-main");
      const goalId = "00000000-0000-4000-8000-000000000001";

      // Member host MUST reject all three RPCs BEFORE touching transport!
      const studyExit = yield* projects.pavraStudyGoalNow
        .run(registry, {
          environmentId: TARGET.environmentId,
          input: { threadId: mainThread, goalId },
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(studyExit)).toBe(true);

      const decideExit = yield* projects.pavraDecideGoalSuggestion
        .run(registry, {
          environmentId: TARGET.environmentId,
          input: {
            threadId: mainThread,
            goalId,
            suggestionId: "a".repeat(64),
            decision: "dismiss",
          },
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(decideExit)).toBe(true);

      const execExit = yield* projects.pavraUpdateJournal
        .run(registry, {
          environmentId: TARGET.environmentId,
          input: {
            threadId: mainThread,
            revision: "rev-1",
            change: { action: "executeIdea", itemId: "a".repeat(64) },
          },
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(execExit)).toBe(true);

      const spaceId = "00000000-0000-4000-8000-000000000002";
      const appExit = yield* projects.pavraUpdateSpaceApp
        .run(registry, {
          environmentId: TARGET.environmentId,
          input: { threadId: mainThread, spaceId, change: { action: "clearApp" } },
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(appExit)).toBe(true);

      const ctxExit = yield* projects.pavraGetSpaceContext
        .run(registry, {
          environmentId: TARGET.environmentId,
          input: { threadId: mainThread, spaceId },
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(ctxExit)).toBe(true);

      const buildExit = yield* projects.pavraBuildSpaceProposal
        .run(registry, {
          environmentId: TARGET.environmentId,
          input: { threadId: mainThread, proposalId: "c".repeat(64) },
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(buildExit)).toBe(true);

      const dismissExit = yield* projects.pavraDismissSpaceProposal
        .run(registry, {
          environmentId: TARGET.environmentId,
          input: { threadId: mainThread, proposalId: "c".repeat(64) },
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(dismissExit)).toBe(true);

      // Member host MUST also reject checkHeartbeatNow (even with pavraProactiveOutreach: true)
      // and pavraRespondTaskRequest (when pavraTaskApprovals is absent/false)!
      const hbExit = yield* projects.pavraUpdateJournal
        .run(registry, {
          environmentId: TARGET.environmentId,
          input: {
            threadId: mainThread,
            revision: "rev-1",
            change: { action: "checkHeartbeatNow" },
          },
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(hbExit)).toBe(true);

      const respondExit = yield* projects.pavraRespondTaskRequest
        .run(registry, {
          environmentId: TARGET.environmentId,
          input: {
            threadId: mainThread,
            taskId: "d".repeat(64),
            requestId: "req-1",
            decision: "approve",
          },
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(respondExit)).toBe(true);
      expect(rpcCalls).toBe(0);

      // Coordinator host MUST permit all RPCs!
      registry.set(configAtom, coordinatorConfig);
      yield* projects.pavraStudyGoalNow.run(registry, {
        environmentId: TARGET.environmentId,
        input: { threadId: mainThread, goalId },
      });
      yield* projects.pavraDecideGoalSuggestion.run(registry, {
        environmentId: TARGET.environmentId,
        input: {
          threadId: mainThread,
          goalId,
          suggestionId: "a".repeat(64),
          decision: "dismiss",
        },
      });
      yield* projects.pavraUpdateJournal.run(registry, {
        environmentId: TARGET.environmentId,
        input: {
          threadId: mainThread,
          revision: "rev-1",
          change: { action: "executeIdea", itemId: "a".repeat(64) },
        },
      });
      yield* projects.pavraUpdateJournal.run(registry, {
        environmentId: TARGET.environmentId,
        input: {
          threadId: mainThread,
          revision: "rev-1",
          change: { action: "checkHeartbeatNow" },
        },
      });
      yield* projects.pavraUpdateSpaceApp.run(registry, {
        environmentId: TARGET.environmentId,
        input: { threadId: mainThread, spaceId, change: { action: "clearApp" } },
      });
      yield* projects.pavraGetSpaceContext.run(registry, {
        environmentId: TARGET.environmentId,
        input: { threadId: mainThread, spaceId },
      });
      yield* projects.pavraBuildSpaceProposal.run(registry, {
        environmentId: TARGET.environmentId,
        input: { threadId: mainThread, proposalId: "c".repeat(64) },
      });
      yield* projects.pavraDismissSpaceProposal.run(registry, {
        environmentId: TARGET.environmentId,
        input: { threadId: mainThread, proposalId: "c".repeat(64) },
      });
      yield* projects.pavraRespondTaskRequest.run(registry, {
        environmentId: TARGET.environmentId,
        input: {
          threadId: mainThread,
          taskId: "d".repeat(64),
          requestId: "req-1",
          decision: "approve",
        },
      });
      expect(rpcCalls).toBe(9);
    }),
);
