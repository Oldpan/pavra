import { describe, expect, it } from "@effect/vitest";
import {
  AuthFilesystemWriteScope,
  AuthStandardClientScopes,
  EnvironmentId,
  ProjectId,
  ProjectReadFileError,
  ProjectReadFileResult,
  ThreadId,
  type AuthSessionState,
  type ScopedProjectRef,
  WS_METHODS,
} from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Stream from "effect/Stream";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { canConfirmPavraTaskCancellation } from "../pavra/taskProgress.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { EnvironmentProject } from "./models.ts";
import { createProjectEnvironmentAtoms } from "./projectCommands.ts";
const decodeReadFileResult = Schema.decodeUnknownSync(ProjectReadFileResult);
const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(AsyncResult.initial()),
);
const PROJECT_ID = ProjectId.make("scratch");
const PROJECT = {
  id: PROJECT_ID,
  environmentId: ENVIRONMENT_ID,
  workspaceRoot: "/scratch",
} as EnvironmentProject;

const workingTask = {
  id: "a".repeat(64),
  machineId: "b".repeat(64),
  machineName: "Mac",
  title: "Verify the build",
  status: "working",
  updatedAt: null,
  unreachable: false,
} as const;

const makeHarness = Effect.fn("TestProjectCommands.makeHarness")(function* () {
  const metadataRequests: string[][] = [];
  const reports = new Map<ThreadId, { id: string; text: string; result: string | null }>();
  const file = { byteLength: 5 };
  const readResponse = {
    wait: Effect.void as Effect.Effect<void, ProjectReadFileError>,
    missing: false,
    contents: "old",
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Test",
      connectionId: "test",
    }),
    session: yield* SubscriptionRef.make(
      Option.some({
        client: {
          [WS_METHODS.pavraSubscribeRoutines]: ({ threadId }: { threadId: ThreadId }) =>
            Stream.concat(
              Stream.make({ threadId, revision: 0, items: [], proposals: [] }),
              Stream.never,
            ),
          [WS_METHODS.pavraSubscribeTasks]: () =>
            Stream.concat(Stream.make([workingTask]), Stream.never),
          [WS_METHODS.pavraWorkOverview]: ({
            threadId,
            beforeTaskId,
          }: {
            threadId: ThreadId;
            beforeTaskId?: string;
          }) =>
            Effect.succeed({
              threadId:
                beforeTaskId === "f".repeat(64) ? ThreadId.make("pavra-assistant-other") : threadId,
              machines: [
                { id: workingTask.machineId, name: "Spark", state: "local", lastContactAt: null },
              ],
              reports: beforeTaskId
                ? []
                : [{ ...workingTask, status: "completed", reportPreview: "Verified" }],
              nextBeforeTaskId: beforeTaskId ? null : workingTask.id,
            }),
          [WS_METHODS.pavraTaskDetails]: ({ threadId }: { threadId: ThreadId }) =>
            Effect.sync(() => ({ ...reports.get(threadId), workers: [] })),
          [WS_METHODS.projectsEnsureScratch]: () => Effect.succeed({ projectId: PROJECT_ID }),
          [WS_METHODS.projectsReadFile]: () =>
            Effect.gen(function* () {
              const byteLength = file.byteLength;
              yield* readResponse.wait;
              return decodeReadFileResult(
                readResponse.missing
                  ? {
                      relativePath: "foo",
                      byteLength: 0,
                      contents: "",
                      truncated: false,
                      exists: false,
                    }
                  : {
                      relativePath: "foo",
                      byteLength,
                      contents: readResponse.contents,
                      truncated: false,
                    },
              );
            }),
          [WS_METHODS.projectsWriteFile]: () =>
            Effect.sync(() => {
              file.byteLength = 10;
              return { relativePath: "foo" };
            }),
          [WS_METHODS.filesystemGetMetadata]: (input: { paths: string[] }) =>
            Effect.sync(() => {
              metadataRequests.push(input.paths);
              return {
                entries: input.paths.map(() =>
                  readResponse.missing
                    ? null
                    : { kind: "file" as const, byteLength: file.byteLength },
                ),
              };
            }),
        },
      } as unknown as RpcSession),
    ),
    state: yield* SubscriptionRef.make({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected" as const,
    }),
  } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        followStream: (_environmentId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size)),
      ),
    ),
  );
  const storedProject = Atom.make<EnvironmentProject | null>(null);
  const commands = createProjectEnvironmentAtoms(runtime, {
    projectAtom: (ref: ScopedProjectRef) =>
      ref.environmentId === ENVIRONMENT_ID && ref.projectId === PROJECT_ID
        ? storedProject
        : Atom.make(null),
  });
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  registry.set(
    sessions(ENVIRONMENT_ID),
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable" as const,
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: [AuthFilesystemWriteScope],
      permissions: [AuthFilesystemWriteScope],
    }),
  );
  const openScratch = Effect.exit(
    commands.openScratch.run(registry, { environmentId: ENVIRONMENT_ID, input: {} }),
  );
  return {
    registry,
    storedProject,
    openScratch,
    commands,
    metadataRequests,
    readResponse,
    reports,
  };
});

it.effect("isolates schedules and requires assistant permissions for both ends of a delivery", () =>
  Effect.gen(function* () {
    const { registry, commands } = yield* makeHarness();
    const saved = yield* AtomRegistry.getResult(registry, sessions(ENVIRONMENT_ID));
    const permissions = [
      commands.pavraDispatchTask,
      commands.pavraUpdateRoutine,
      commands.pavraFetchDelivery,
      commands.pavraAuthorizeDelivery,
      commands.pavraReadMemberDelivery,
    ].map((cmd) => cmd.permissionAtom(ENVIRONMENT_ID));
    expect(permissions.every((p) => !registry.get(p))).toBe(true);
    registry.set(
      sessions(ENVIRONMENT_ID),
      AsyncResult.success({
        ...saved,
        scopes: AuthStandardClientScopes,
        permissions: AuthStandardClientScopes,
      }),
    );
    expect(permissions.every((p) => registry.get(p))).toBe(true);
    const main = { environmentId: ENVIRONMENT_ID, threadId: ThreadId.make("pavra-assistant-main") };
    const side = { ...main, threadId: ThreadId.make("pavra-assistant-side-one") };
    const first = commands.pavraRoutinesAtom(main);
    expect(first).toBe(commands.pavraRoutinesAtom(main));
    expect(first).not.toBe(
      commands.pavraRoutinesAtom({ ...main, environmentId: EnvironmentId.make("elsewhere") }),
    );
    expect(first).not.toBe(commands.pavraRoutinesAtom(side));
    for (const ref of [main, side]) {
      const atom = commands.pavraRoutinesAtom(ref);
      const unmount = registry.mount(atom);
      expect((yield* AtomRegistry.getResult(registry, atom)).threadId).toBe(ref.threadId);
      unmount();
    }
    registry.set(sessions(ENVIRONMENT_ID), AsyncResult.success(saved));
    expect(permissions.every((p) => !registry.get(p))).toBe(true);
  }),
);
it.effect("keys report pages by the original chat and cursor and refuses stale responses", () =>
  Effect.gen(function* () {
    const { registry, commands } = yield* makeHarness();
    const owner = {
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("pavra-assistant-owner"),
    };
    const side = { ...owner, threadId: ThreadId.make("pavra-assistant-side-other") };
    const permissions = commands.pavraWorkOverview.permissionAtom(ENVIRONMENT_ID);
    const session = yield* AtomRegistry.getResult(registry, sessions(ENVIRONMENT_ID));
    expect(registry.get(permissions)).toBe(false);
    registry.set(
      sessions(ENVIRONMENT_ID),
      AsyncResult.success({
        ...session,
        scopes: AuthStandardClientScopes,
        permissions: AuthStandardClientScopes,
      }),
    );
    expect(registry.get(permissions)).toBe(true);
    const first = commands.pavraWorkOverviewAtom(owner);
    const read = (thread: typeof owner, cursor?: string) => {
      const atom = commands.pavraWorkOverviewAtom(thread, cursor);
      registry.mount(atom);
      return AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
    };
    expect(first).toBe(commands.pavraWorkOverviewAtom(owner));
    expect(first).not.toBe(commands.pavraWorkOverviewAtom(side));
    expect(first).not.toBe(commands.pavraWorkOverviewAtom(owner, workingTask.id));
    expect(first).not.toBe(
      commands.pavraWorkOverviewAtom({ ...owner, environmentId: EnvironmentId.make("other") }),
    );
    const result = yield* read(owner);
    expect(result.reports[0]?.reportPreview).toBe("Verified");
    expect((yield* read(owner, workingTask.id)).reports).toEqual([]);
    expect((yield* read(side)).threadId).toBe(side.threadId);
    expect((yield* Effect.exit(read(side, "f".repeat(64))))._tag).toBe("Failure");
  }),
);

it.effect(
  "isolates the two sides of a Pavra task and reads a fresh report after a remote update",
  () =>
    Effect.gen(function* () {
      const { registry, commands, reports } = yield* makeHarness();
      const assistant = {
        environmentId: ENVIRONMENT_ID,
        threadId: ThreadId.make("pavra-assistant-owner"),
      };
      const supervisor = { ...assistant, threadId: ThreadId.make("pavra-supervisor-local") };
      const task = workingTask;
      reports.set(assistant.threadId, { id: task.id, text: "Original request", result: null });
      reports.set(supervisor.threadId, {
        id: task.id,
        text: "Local request",
        result: "Local report",
      });
      const read = (thread: typeof assistant, status: "working" | "completed") => {
        const atom = commands.pavraTaskDetailsAtom(thread, { ...task, status });
        registry.mount(atom);
        return AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
      };
      const session = yield* AtomRegistry.getResult(registry, sessions(ENVIRONMENT_ID));
      expect(registry.get(commands.pavraTaskDetails.permissionAtom(ENVIRONMENT_ID))).toBe(false);
      expect(registry.get(commands.pavraCancelTask.permissionAtom(ENVIRONMENT_ID))).toBe(false);
      registry.set(
        sessions(ENVIRONMENT_ID),
        AsyncResult.success({
          ...session,
          scopes: AuthStandardClientScopes,
          permissions: AuthStandardClientScopes,
        }),
      );
      const tasks = commands.pavraTasksAtom(assistant);
      registry.mount(tasks);
      expect(canConfirmPavraTaskCancellation(registry.get(tasks), task.id)).toBe(false);
      yield* AtomRegistry.getResult(registry, tasks, { suspendOnWaiting: false });
      expect(canConfirmPavraTaskCancellation(registry.get(tasks), task.id)).toBe(true);
      expect(canConfirmPavraTaskCancellation(registry.get(tasks), "b".repeat(64))).toBe(false);
      expect(
        canConfirmPavraTaskCancellation(
          AsyncResult.success([{ ...task, status: "cancelling" }], { waiting: true }),
          task.id,
        ),
      ).toBe(false);
      expect((yield* read(assistant, "working"))?.result).toBeNull();
      expect((yield* read(supervisor, "working"))?.result).toBe("Local report");
      reports.set(assistant.threadId, {
        id: task.id,
        text: "Original request",
        result: "Remote report",
      });
      expect((yield* read(assistant, "completed"))?.result).toBe("Remote report");
      reports.set(supervisor.threadId, {
        id: "b".repeat(64),
        text: "Other task",
        result: "Unrelated report",
      });
      expect(yield* read(supervisor, "completed")).toBeNull();
    }),
);

describe("readFile", () => {
  it.effect("reads the file afresh when it is reopened after another client changed it", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const query = h.commands.readFile({
        environmentId: ENVIRONMENT_ID,
        input: { cwd: "/repo", relativePath: "foo" },
      });
      // Stale-while-revalidate refreshes from a task on the registry scheduler;
      // queue behind it so the read sees the revalidation instead of racing it.
      const afterScheduledTasks = Effect.callback<void>((resume) => {
        h.registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
      });
      const readContents = afterScheduledTasks.pipe(
        Effect.andThen(AtomRegistry.getResult(h.registry, query, { suspendOnWaiting: true })),
        Effect.map((result) => result.contents),
      );

      const closeFile = h.registry.mount(query);
      expect(yield* readContents).toBe("old");
      closeFile();
      yield* afterScheduledTasks;

      // Saved on another device; this client did not write it.
      h.readResponse.contents = "saved elsewhere";
      h.registry.mount(query);
      expect(yield* readContents).toBe("saved elsewhere");
    }),
  );
});

describe("writeFile metadata", () => {
  it.effect("retires a saved overlay after an equal read succeeds, preserving newer drafts", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const target = { environmentId: ENVIRONMENT_ID, cwd: "/repo", relativePath: "foo" };
      const query = h.commands.readFile({
        environmentId: ENVIRONMENT_ID,
        input: { cwd: target.cwd, relativePath: target.relativePath },
      });
      h.registry.mount(query);
      const read = () => AtomRegistry.getResult(h.registry, query, { suspendOnWaiting: true });
      const original = yield* read();
      const overlay = h.commands.optimisticFile(target);
      h.registry.mount(overlay);
      const saved = { ...original, contents: "saved" };
      h.registry.set(overlay, { data: saved, saved: true, confirmingQuery: query });
      h.readResponse.wait = Effect.fail(
        new ProjectReadFileError({
          cwd: "/repo",
          relativePath: "foo",
          failure: "operation_failed",
        }),
      );
      h.registry.refresh(query);
      yield* Effect.exit(read());
      expect(h.registry.get(overlay)?.data.contents).toBe("saved");

      h.readResponse.wait = Effect.void;
      h.registry.refresh(query);
      const refreshed = yield* read();
      // The production query shares equal file values across this failed confirmation.
      expect(refreshed).toBe(original);
      expect(h.registry.get(overlay)).toBeNull();

      h.registry.set(overlay, { data: { ...saved, contents: "newer draft" }, saved: false });
      h.registry.refresh(query);
      yield* read();
      expect(h.registry.get(overlay)?.data.contents).toBe("newer draft");
    }),
  );
});

describe("openScratch", () => {
  it.effect("resolves once the created project reaches the client store", () =>
    Effect.gen(function* () {
      const { registry, storedProject, openScratch } = yield* makeHarness();
      const opening = yield* Effect.forkChild(openScratch);
      yield* Effect.yieldNow;
      registry.set(storedProject, PROJECT);
      const result = yield* Fiber.join(opening);
      expect(result).toMatchObject({ _tag: "Success", value: PROJECT });
    }),
  );
});
