// oxlint-disable effecttsgo/node-builtin-import -- Test crash recovery, restart persistence and file isolation in isolated temporary directories.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PAVRA_ASSISTANT_PROJECT_PREFIX,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  type PavraTaskDetails,
  type PavraTaskStatus,
} from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_ROUTINE_LIMITS,
  type PavraRoutineSchedule,
  type PavraRoutineUpdate,
  type PavraRoutinesSnapshot,
} from "@t3tools/contracts/pavraRoutines";
import { PAVRA_SIDE_CHAT_PREFIX } from "@t3tools/contracts/pavraWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ServerConfig } from "../config.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import type { Binding } from "./assistantHome.ts";
import type { PavraNetwork } from "./network.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import type { PavraTaskInput } from "./PavraDispatch.ts";
import * as PavraRoutines from "./PavraRoutines.ts";
import { PavraTaskEngine } from "./PavraTaskEngine.ts";
import { routineDispatchRequestId } from "./routinesLogic.ts";
import {
  routineAutonomyStore,
  routineReportModeStore,
  routinesPaths,
  routinesStore,
  type StoredRoutines,
} from "./routinesStore.ts";
import { taskKey } from "./taskLedger.ts";

const isDispatchError = Schema.is(OrchestrationDispatchCommandError);

const BINDING_ID = "00000000-0000-4000-8000-000000000001";
const MAIN_THREAD = ThreadId.make("pavra-assistant-11111111-1111-4111-8111-111111111111");
const MAIN_REPLACED = ThreadId.make("pavra-assistant-99999999-9999-4999-8999-999999999999");
const SIDE_THREAD = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + "22222222-2222-4222-8222-222222222222");
const SPACE_THREAD = ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + "33333333-3333-4333-8333-333333333333");
const SUPERVISOR_THREAD = ThreadId.make(
  PAVRA_SUPERVISOR_THREAD_PREFIX + "44444444-4444-4444-8444-444444444444",
);
const ORDINARY_THREAD = ThreadId.make("thread-ordinary-project-1");

const ROUTINE_1 = "11111111-1111-4111-8111-111111111111";
const ROUTINE_2 = "22222222-2222-4222-8222-222222222222";
const ROUTINE_3 = "33333333-3333-4333-8333-333333333333";
const ROUTINE_4 = "44444444-4444-4444-8444-444444444444";
const SPARK_ID = "a".repeat(64);
const MAC_ID = "b".repeat(64);
const UNKNOWN_MACHINE_ID = "c".repeat(64);
const WORKSTATION_ID = "d".repeat(64);
const REVOKED_MEMBER_ID = "e".repeat(64);

const tempRoots: string[] = [];
async function makeTempStateDir(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-routines-svc-"));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

interface FakeConversation {
  archived: boolean;
  deleted: boolean;
  projectId: ProjectId;
}

interface RecordedRunCall {
  readonly threadId: ThreadId;
  readonly input: PavraTaskInput & { readonly routine?: true | undefined };
}

interface FakeEngineTask {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly machineId: string;
  readonly requestId: string;
  readonly text: string;
  status: PavraTaskStatus;
}

function makeFakeNetwork(options: {
  readonly role?: "coordinator" | "member" | null | undefined;
  readonly includeMac?: boolean | undefined;
  readonly macName?: string | undefined;
  readonly includeWorkstation?: boolean | undefined;
}): PavraNetwork | null {
  if (options.role === null) return null;
  const role = options.role ?? "coordinator";
  const members =
    role === "coordinator"
      ? [
          ...(options.includeMac !== false
            ? [
                {
                  id: MAC_ID,
                  name: options.macName ?? "Mac",
                  origin: "https://mac.pavra.invalid",
                  token: "2".repeat(64),
                  endpoint: {
                    origin: "https://mac.pavra.invalid",
                    relayUrl: "ws://127.0.0.1:24931",
                    publicKey: new Uint8Array(32),
                  },
                },
              ]
            : []),
          ...(options.includeWorkstation !== false
            ? [
                {
                  id: WORKSTATION_ID,
                  name: "Workstation",
                  origin: "https://workstation.pavra.invalid",
                  token: "3".repeat(64),
                  endpoint: {
                    origin: "https://workstation.pavra.invalid",
                    relayUrl: "ws://127.0.0.1:24931",
                    publicKey: new Uint8Array(32),
                  },
                },
              ]
            : []),
        ]
      : [];
  return {
    version: 1,
    id: SPARK_ID,
    name: role === "coordinator" ? "Spark" : "Mac",
    role,
    relayUrl: "ws://127.0.0.1:24931",
    origin: "https://spark.pavra.invalid",
    secretKey: new Uint8Array(32),
    registrationKey: "1".repeat(64),
    projects: [],
    members,
  } as unknown as PavraNetwork;
}

function makeHarness(options: {
  readonly stateDir: string;
  readonly role?: "coordinator" | "member" | null;
  readonly includeMac?: boolean;
  readonly includeWorkstation?: boolean;
}) {
  let currentNetwork = makeFakeNetwork({
    role: options.role,
    includeMac: options.includeMac,
    includeWorkstation: options.includeWorkstation,
  });
  let currentBinding: Binding | null = {
    version: 1,
    launched: true,
    id: BINDING_ID,
    projectId: ProjectId.make(PAVRA_ASSISTANT_PROJECT_PREFIX + BINDING_ID),
    threadId: MAIN_THREAD,
  };
  const conversations = new Map<ThreadId, FakeConversation>([
    [
      MAIN_THREAD,
      {
        archived: false,
        deleted: false,
        projectId: ProjectId.make(PAVRA_ASSISTANT_PROJECT_PREFIX + BINDING_ID),
      },
    ],
    [
      SIDE_THREAD,
      {
        archived: false,
        deleted: false,
        projectId: ProjectId.make(PAVRA_ASSISTANT_PROJECT_PREFIX + "side-1"),
      },
    ],
    [
      SPACE_THREAD,
      {
        archived: false,
        deleted: false,
        projectId: ProjectId.make(PAVRA_ASSISTANT_PROJECT_PREFIX + "space-1"),
      },
    ],
  ]);

  const runCalls: RecordedRunCall[] = [];
  const detailsCalls: Array<{ readonly threadId: ThreadId; readonly taskId: string }> = [];
  const tasksByKey = new Map<string, FakeEngineTask>();
  const tasksById = new Map<string, FakeEngineTask>();
  let nextRunFailure: OrchestratorMcpFailure | null = null;
  let nextDetailsFailure: OrchestratorMcpFailure | null = null;
  let lookupUnavailable = false;
  let onNotifyHook: (() => Effect.Effect<void>) | null = null;

  const assistant: PavraAssistant["Service"] = {
    get network() {
      return currentNetwork;
    },
    provision: Effect.void,
    features: () => ({}),
    resolve: () =>
      Effect.suspend(() =>
        currentBinding
          ? Effect.succeed(currentBinding)
          : Effect.fail(
              new OrchestrationDispatchCommandError({
                message: "No active personal assistant binding.",
              }),
            ),
      ),
    retiredTaskOrigins: (candidates) =>
      Effect.sync(() => {
        const retired = new Set<ThreadId>();
        for (const id of candidates) {
          const conv = conversations.get(id);
          if (!conv || conv.deleted) retired.add(id);
        }
        return retired;
      }),
    resolvePersonalConversation: (threadId) =>
      Effect.suspend(() => {
        if (!currentBinding) {
          return Effect.fail(
            new OrchestrationDispatchCommandError({
              message: "No active personal assistant binding.",
            }),
          );
        }
        const conv = conversations.get(threadId);
        if (!conv || conv.deleted) {
          return Effect.fail(
            new OrchestrationDispatchCommandError({
              message: "Only active personal conversations can use routines.",
            }),
          );
        }
        return Effect.succeed({
          binding: currentBinding,
          projectId: conv.projectId,
          archived: conv.archived,
        });
      }),
    request: () => Effect.die("unused in routine tests"),
    plan: () => Effect.die("unused in routine tests"),
    subscribeWorkspace: () => Stream.die("unused in routine tests"),
    updateWorkspace: () => Effect.die("unused in routine tests"),
    commitPage: () => Effect.die("unused in routine tests"),
  };

  const engine: PavraTaskEngine["Service"] = {
    run: (threadId, rawInput) =>
      Effect.gen(function* () {
        const input = rawInput as PavraTaskInput & { readonly routine?: true | undefined };
        runCalls.push({ threadId, input });
        if (nextRunFailure) {
          const failure = nextRunFailure;
          nextRunFailure = null;
          return yield* failure;
        }
        if (input.action !== "notify" || !input.machineId || !input.requestId || !input.text) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Expected notify with machineId, requestId and text.",
          });
        }
        const key = `${threadId}\0${input.requestId}`;
        const existing = tasksByKey.get(key);
        if (existing) {
          if (existing.machineId !== input.machineId || existing.text !== input.text) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "RequestId already used with different payload.",
            });
          }
          return {
            message: JSON.stringify({
              taskId: existing.id,
              status: existing.status,
              machineId: existing.machineId,
            }),
          };
        }
        const id = taskKey(SPARK_ID, BINDING_ID, threadId, input.requestId);
        const created: FakeEngineTask = {
          id,
          threadId,
          machineId: input.machineId,
          requestId: input.requestId,
          text: input.text,
          status: "pending",
        };
        tasksByKey.set(key, created);
        tasksById.set(id, created);
        if (onNotifyHook) {
          const hook = onNotifyHook;
          onNotifyHook = null;
          yield* hook();
        }
        return {
          message: JSON.stringify({
            taskId: created.id,
            status: created.status,
            machineId: created.machineId,
          }),
        };
      }),
    receive: () => Effect.die("unused in routine tests"),
    tick: Effect.void,
    subscribe: () => Stream.die("unused in routine tests"),
    findRoutineTask: (threadId, requestId) =>
      Effect.suspend(() => {
        if (lookupUnavailable)
          return Effect.fail(
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Task ledger unavailable",
            }),
          );
        const task = tasksByKey.get(`${threadId}\0${requestId}`);
        return Effect.succeed(task ? { id: task.id, status: task.status } : null);
      }),
    details: (threadId, taskId) =>
      Effect.suspend(() => {
        detailsCalls.push({ threadId, taskId });
        if (nextDetailsFailure) {
          const failure = nextDetailsFailure;
          nextDetailsFailure = null;
          return Effect.fail(failure);
        }
        const task = tasksById.get(taskId);
        if (!task || task.threadId !== threadId) {
          return Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Unknown personal task.",
            }),
          );
        }
        const details: PavraTaskDetails = {
          id: task.id,
          machineName:
            task.machineId === WORKSTATION_ID
              ? "Workstation"
              : task.machineId === MAC_ID
                ? "Mac"
                : "Spark",
          status: task.status,
          updatedAt: null,
          text: task.text,
          result: null,
          workers: [],
        };
        return Effect.succeed(details);
      }),
    overview: () => Effect.die("unused in routine tests"),
    machineNotes: () => Effect.die("unused in routine tests"),
    readDelivery: () => Effect.die("unused in routine tests"),
    respondTaskRequest: () => Effect.die("unused in routine tests"),
    familyWorkerBridge: {
      listAttachableWorkers: () => Effect.die("unused in routine tests"),
      getAttachableWorker: () => Effect.die("unused in routine tests"),
      invokeRoomWorker: () => Effect.die("unused in routine tests"),
    },
  };

  const configLayer = Layer.succeed(ServerConfig, {
    stateDir: options.stateDir,
    secretsDir: NodePath.join(options.stateDir, "secrets"),
  } as ServerConfig["Service"]);

  const baseDeps = Layer.mergeAll(
    configLayer,
    Layer.succeed(PavraAssistant, assistant),
    Layer.succeed(PavraTaskEngine, engine),
  );

  const buildRoutines = () => PavraRoutines.make.pipe(Effect.provide(baseDeps));

  const buildRoutinesWithManualScheduler = () => {
    const registered: Array<{ readonly name: string; readonly run: Effect.Effect<void> }> = [];
    const schedulerLayer = Layer.succeed(Scheduler.Scheduler, {
      register: <E, R>(name: string, runDueWork: Effect.Effect<void, E, R>) =>
        Effect.gen(function* () {
          const context = yield* Effect.context<R>();
          registered.push({
            name,
            run: runDueWork.pipe(Effect.provideContext(context), Effect.ignore),
          });
        }),
    });
    return PavraRoutines.make.pipe(
      Effect.provide(Layer.merge(baseDeps, schedulerLayer)),
      Effect.map((service) => ({ service, registered })),
    );
  };

  return {
    conversations,
    runCalls,
    detailsCalls,
    tasksById,
    setNetwork(network: PavraNetwork | null) {
      currentNetwork = network;
    },
    setBinding(binding: Binding | null) {
      currentBinding = binding;
    },
    failNextRun(error: OrchestratorMcpFailure) {
      nextRunFailure = error;
    },
    failNextDetails(error: OrchestratorMcpFailure) {
      nextDetailsFailure = error;
    },
    setLookupUnavailable(value: boolean) {
      lookupUnavailable = value;
    },
    setOnNotifyHook(hook: (() => Effect.Effect<void>) | null) {
      onNotifyHook = hook;
    },
    setTaskStatus(taskId: string, status: PavraTaskStatus) {
      const task = tasksById.get(taskId);
      if (!task) throw new Error(`Missing task ${taskId}`);
      task.status = status;
    },
    buildRoutines,
    buildRoutinesWithManualScheduler,
    baseDeps,
  };
}

const firstSnapshot = (service: PavraRoutines.PavraRoutines["Service"], threadId: ThreadId) =>
  Stream.runHead(service.subscribe(threadId));

const collectStream = Effect.fnUntraced(function* (
  service: PavraRoutines.PavraRoutines["Service"],
  threadId: ThreadId,
) {
  const queue =
    yield* Queue.unbounded<
      Result.Result<PavraRoutinesSnapshot, OrchestrationDispatchCommandError>
    >();
  const subscribed = yield* Deferred.make<void>();
  const fiber = yield* service.subscribe(threadId).pipe(
    Stream.tap(() => Deferred.succeed(subscribed, undefined)),
    Stream.runForEach((snapshot) => Queue.offer(queue, Result.succeed(snapshot))),
    Effect.catch((error) =>
      Deferred.succeed(subscribed, undefined).pipe(
        Effect.andThen(Queue.offer(queue, Result.fail(error))),
      ),
    ),
    Effect.forkScoped,
  );
  yield* Deferred.await(subscribed);
  return {
    take: Queue.take(queue),
    takeOption: Queue.poll(queue),
    stop: Fiber.interrupt(fiber),
  };
});

describe("PavraRoutines service", () => {
  it.effect(
    "restricts access to coordinator personal conversations, enforces confirmation on create/edit, and never cancels tasks on pause/remove",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
        const schedule: PavraRoutineSchedule = {
          startAt: "2026-12-02T01:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        };

        // Member and unbound hosts reject every method and never register with Scheduler.
        for (const role of ["member", null] as const) {
          const dir = yield* Effect.promise(makeTempStateDir);
          const h = makeHarness({ stateDir: dir, role });
          const { service, registered } = yield* h.buildRoutinesWithManualScheduler();
          expect(registered).toEqual([]);
          expect(yield* Effect.isFailure(firstSnapshot(service, MAIN_THREAD))).toBe(true);
          expect(
            yield* Effect.isFailure(
              service.propose(MAIN_THREAD, {
                machineId: MAC_ID,
                text: "Check build",
                schedule,
                requestId: "r-1",
              }),
            ),
          ).toBe(true);
          expect(
            yield* Effect.isFailure(
              service.update({
                threadId: MAIN_THREAD,
                revision: 0,
                change: {
                  action: "save",
                  id: ROUTINE_1,
                  machineId: MAC_ID,
                  text: "Check build",
                  schedule,
                  confirmed: true,
                },
              }),
            ),
          ).toBe(true);
        }

        // Coordinator rejects supervisor, ordinary project and unknown threads without falling back,
        // while allowing coordinator self-target routines in the 2-tier architecture.
        const selfStateDir = yield* Effect.promise(makeTempStateDir);
        const selfH = makeHarness({ stateDir: selfStateDir });
        const { service: selfService } = yield* selfH.buildRoutinesWithManualScheduler();
        const selfProposal = yield* selfService.propose(MAIN_THREAD, {
          machineId: SPARK_ID,
          text: "Local Spark check",
          schedule,
          requestId: "self-propose-1",
        });
        expect(selfProposal.machineId).toBe(SPARK_ID);
        expect(selfProposal.machineName).toBe("Spark");
        yield* selfService.update({
          threadId: MAIN_THREAD,
          revision: 1,
          change: { action: "decide", id: selfProposal.id, decision: "dismiss" },
        });
        const selfSaved = yield* selfService.update({
          threadId: MAIN_THREAD,
          revision: 2,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: SPARK_ID,
            text: "Local Spark routine",
            schedule,
            confirmed: true,
          },
        });
        expect(selfSaved.items).toHaveLength(1);
        expect(selfSaved.items[0]!.machineId).toBe(SPARK_ID);
        yield* selfService.update({
          threadId: MAIN_THREAD,
          revision: selfSaved.revision,
          change: { action: "remove", id: ROUTINE_1 },
        });

        const stateDir = yield* Effect.promise(makeTempStateDir);
        const h = makeHarness({ stateDir });
        const { service, registered } = yield* h.buildRoutinesWithManualScheduler();
        expect(registered.map((entry) => entry.name)).toEqual(["pavra.routines"]);

        for (const badThread of [SUPERVISOR_THREAD, ORDINARY_THREAD]) {
          expect(yield* Effect.isFailure(firstSnapshot(service, badThread))).toBe(true);
          expect(
            yield* Effect.isFailure(
              service.propose(badThread, {
                machineId: MAC_ID,
                text: "Check",
                schedule,
                requestId: "bad-thread",
              }),
            ),
          ).toBe(true);
          expect(
            yield* Effect.isFailure(
              service.update({
                threadId: badThread,
                revision: 0,
                change: {
                  action: "save",
                  id: ROUTINE_1,
                  machineId: MAC_ID,
                  text: "Check",
                  schedule,
                  confirmed: true,
                },
              }),
            ),
          ).toBe(true);
        }

        // Create and modify both require confirmed: true.
        expect(
          yield* Effect.isFailure(
            service.update({
              threadId: MAIN_THREAD,
              revision: 0,
              change: {
                action: "save",
                id: ROUTINE_1,
                machineId: MAC_ID,
                text: "Check Android APK",
                schedule,
                confirmed: false as unknown as true,
              },
            }),
          ),
        ).toBe(true);

        const created = yield* service.update({
          threadId: MAIN_THREAD,
          revision: 0,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: MAC_ID,
            text: "Check Android APK",
            schedule,
            confirmed: true,
          },
        });
        expect(created.revision).toBe(1);
        expect(created.items).toHaveLength(1);
        expect(created.items[0]).toMatchObject({
          id: ROUTINE_1,
          machineId: MAC_ID,
          machineName: "Mac",
          text: "Check Android APK",
          paused: false,
          nextAt: schedule.startAt,
          runs: [],
        });

        // Modifying existing routine without confirmed: true is rejected.
        expect(
          yield* Effect.isFailure(
            service.update({
              threadId: MAIN_THREAD,
              revision: 1,
              change: {
                action: "save",
                id: ROUTINE_1,
                machineId: MAC_ID,
                text: "Modified text",
                schedule,
                confirmed: false as unknown as true,
              },
            }),
          ),
        ).toBe(true);

        // Pausing and resuming reject extra text and preserve the original task text verbatim.
        expect(
          yield* Effect.isFailure(
            service.update({
              threadId: MAIN_THREAD,
              revision: 1,
              change: {
                action: "pause",
                id: ROUTINE_1,
                text: "Mutated via pause",
              } as unknown as PavraRoutineUpdate["change"],
            }),
          ),
        ).toBe(true);

        // Dispatch one real run first, then pause and remove -> never cancels already-dispatched task.
        yield* TestClock.setTime(Date.parse(schedule.startAt));
        yield* registered[0]!.run;
        expect(h.runCalls).toHaveLength(1);
        const afterRun = Option.getOrThrow(yield* firstSnapshot(service, MAIN_THREAD));
        expect(afterRun.items[0]?.runs).toHaveLength(1);
        const submittedTaskId = afterRun.items[0]!.runs[0]!.taskId!;

        const paused = yield* service.update({
          threadId: MAIN_THREAD,
          revision: afterRun.revision,
          change: { action: "pause", id: ROUTINE_1 },
        });
        expect(paused.items[0]?.paused).toBe(true);
        expect(paused.items[0]?.text).toBe("Check Android APK");

        expect(
          yield* Effect.isFailure(
            service.update({
              threadId: MAIN_THREAD,
              revision: paused.revision,
              change: {
                action: "resume",
                id: ROUTINE_1,
                text: "Mutated via resume",
              } as unknown as PavraRoutineUpdate["change"],
            }),
          ),
        ).toBe(true);

        const resumed = yield* service.update({
          threadId: MAIN_THREAD,
          revision: paused.revision,
          change: { action: "resume", id: ROUTINE_1 },
        });
        expect(resumed.items[0]?.paused).toBe(false);
        expect(resumed.items[0]?.text).toBe("Check Android APK");

        const removed = yield* service.update({
          threadId: MAIN_THREAD,
          revision: resumed.revision,
          change: { action: "remove", id: ROUTINE_1 },
        });
        expect(removed.items).toEqual([]);
        // Only the original notify occurred; pause and remove issued zero cancel calls.
        expect(h.runCalls).toHaveLength(1);
        expect(h.tasksById.get(submittedTaskId)?.status).toBe("pending");
      }),
  );

  it.effect(
    "enforces MCP proposal-only flow, chat+requestId idempotency, receipts and confirmation re-checks",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
        const stateDir = yield* Effect.promise(makeTempStateDir);
        const h = makeHarness({ stateDir });
        const { service, registered } = yield* h.buildRoutinesWithManualScheduler();
        const schedule: PavraRoutineSchedule = {
          startAt: "2026-12-02T01:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        };

        // Unknown/unbound machines are rejected at proposal time.
        expect(
          yield* Effect.isFailure(
            service.propose(MAIN_THREAD, {
              machineId: UNKNOWN_MACHINE_ID,
              text: "Check logs",
              schedule,
              requestId: `req-bad-${UNKNOWN_MACHINE_ID.slice(0, 6)}`,
            }),
          ),
        ).toBe(true);

        // Propose creates pending review only (never self-confirms or arms Scheduler).
        const p1 = yield* service.propose(MAIN_THREAD, {
          machineId: MAC_ID,
          text: "Verify release checksums",
          schedule,
          requestId: "req-1",
        });
        expect(p1).toMatchObject({
          machineId: MAC_ID,
          machineName: "Mac",
          text: "Verify release checksums",
          schedule,
        });
        const snap1 = Option.getOrThrow(yield* firstSnapshot(service, MAIN_THREAD));
        expect(snap1.items).toEqual([]);
        expect(snap1.proposals).toEqual([p1]);

        // Idempotent retry with exact same (chat, requestId, spec) returns same proposal without bumping revision.
        const p1Retry = yield* service.propose(MAIN_THREAD, {
          machineId: MAC_ID,
          text: "Verify release checksums",
          schedule,
          requestId: "req-1",
        });
        expect(p1Retry).toEqual(p1);
        const snapAfterRetry = Option.getOrThrow(yield* firstSnapshot(service, MAIN_THREAD));
        expect(snapAfterRetry.revision).toBe(snap1.revision);

        // Same requestId with different spec in the same chat is rejected.
        expect(
          yield* Effect.isFailure(
            service.propose(MAIN_THREAD, {
              machineId: MAC_ID,
              text: "Different task",
              schedule,
              requestId: "req-1",
            }),
          ),
        ).toBe(true);

        // Same requestId in a different chat produces an independent proposal.
        const pSide = yield* service.propose(SIDE_THREAD, {
          machineId: MAC_ID,
          text: "Side task",
          schedule,
          requestId: "req-1",
        });
        expect(pSide.id).not.toBe(p1.id);

        // Unconfirmed proposal NEVER dispatches when startAt arrives.
        yield* TestClock.setTime(Date.parse(schedule.startAt));
        yield* registered[0]!.run;
        expect(h.runCalls).toEqual([]);

        // Stale proposal whose startAt has now passed cannot be accepted, only dismissed.
        expect(
          yield* Effect.isFailure(
            service.update({
              threadId: MAIN_THREAD,
              revision: snapAfterRetry.revision,
              change: { action: "decide", id: p1.id, decision: "accept" },
            }),
          ),
        ).toBe(true);
        const dismissed = yield* service.update({
          threadId: MAIN_THREAD,
          revision: snapAfterRetry.revision,
          change: { action: "decide", id: p1.id, decision: "dismiss" },
        });
        expect(dismissed.proposals).toEqual([]);
        expect(dismissed.items).toEqual([]);

        // Once dismissed, re-proposing with the same requestId cannot regenerate the proposal.
        expect(
          yield* Effect.isFailure(
            service.propose(MAIN_THREAD, {
              machineId: MAC_ID,
              text: "Verify release checksums",
              schedule,
              requestId: "req-1",
            }),
          ),
        ).toBe(true);

        // New future proposal -> accept confirms it and arms scheduled dispatch.
        const futureSchedule: PavraRoutineSchedule = {
          startAt: "2026-12-03T01:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        };
        const p2 = yield* service.propose(MAIN_THREAD, {
          machineId: MAC_ID,
          text: "Run smoke build",
          schedule: futureSchedule,
          requestId: "req-2",
        });
        const beforeAccept = Option.getOrThrow(yield* firstSnapshot(service, MAIN_THREAD));
        const accepted = yield* service.update({
          threadId: MAIN_THREAD,
          revision: beforeAccept.revision,
          change: { action: "decide", id: p2.id, decision: "accept" },
        });
        expect(accepted.proposals).toEqual([]);
        expect(accepted.items).toHaveLength(1);
        expect(accepted.items[0]).toMatchObject({
          machineId: MAC_ID,
          text: "Run smoke build",
          nextAt: futureSchedule.startAt,
          paused: false,
        });

        // Once accepted, re-proposing with req-2 cannot regenerate the proposal.
        expect(
          yield* Effect.isFailure(
            service.propose(MAIN_THREAD, {
              machineId: MAC_ID,
              text: "Run smoke build",
              schedule: futureSchedule,
              requestId: "req-2",
            }),
          ),
        ).toBe(true);

        // At futureSchedule.startAt, confirmed routine dispatches via engine.run with routine: true.
        yield* TestClock.setTime(Date.parse(futureSchedule.startAt));
        yield* registered[0]!.run;
        expect(h.runCalls).toHaveLength(1);
        expect(h.runCalls[0]).toMatchObject({
          threadId: MAIN_THREAD,
          input: {
            action: "notify",
            machineId: MAC_ID,
            text: "Run smoke build",
            routine: true,
          },
        });
      }),
  );

  it.effect(
    "enforces cross-device optimistic revisions, subscribe-before-read, and strict cross-chat isolation",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
        const stateDir = yield* Effect.promise(makeTempStateDir);
        const h = makeHarness({ stateDir });
        const service = yield* h.buildRoutines();
        const schedule: PavraRoutineSchedule = {
          startAt: "2026-12-02T01:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        };

        const mainStream = yield* collectStream(service, MAIN_THREAD);
        const sideStream = yield* collectStream(service, SIDE_THREAD);
        const spaceStream = yield* collectStream(service, SPACE_THREAD);

        const mainInitial = Result.getOrThrow(yield* mainStream.take);
        const sideInitial = Result.getOrThrow(yield* sideStream.take);
        const spaceInitial = Result.getOrThrow(yield* spaceStream.take);
        expect(mainInitial).toEqual({
          threadId: MAIN_THREAD,
          revision: 0,
          items: [],
          proposals: [],
        });
        expect(sideInitial.revision).toBe(0);
        expect(spaceInitial.revision).toBe(0);

        // Device 1 saves in MAIN (rev 0 -> 1); Device 2 holding stale rev 0 gets conflict.
        const savedMain = yield* service.update({
          threadId: MAIN_THREAD,
          revision: 0,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: WORKSTATION_ID,
            text: "PRIVATE-MAIN-SECRET",
            schedule,
            confirmed: true,
          },
        });
        expect(savedMain.revision).toBe(1);
        expect(Result.getOrThrow(yield* mainStream.take)).toEqual(savedMain);

        const conflictResult = yield* service
          .update({
            threadId: MAIN_THREAD,
            revision: 0,
            change: {
              action: "save",
              id: ROUTINE_2,
              machineId: WORKSTATION_ID,
              text: "Stale device write",
              schedule,
              confirmed: true,
            },
          })
          .pipe(Effect.result);
        expect(Result.isFailure(conflictResult)).toBe(true);
        if (Result.isFailure(conflictResult)) {
          expect(isDispatchError(conflictResult.failure)).toBe(true);
        }

        // True concurrent updates at the same revision serialize cleanly: exactly one wins.
        const [raceA, raceB] = yield* Effect.all(
          [
            service
              .update({
                threadId: MAIN_THREAD,
                revision: 1,
                change: {
                  action: "save",
                  id: ROUTINE_2,
                  machineId: WORKSTATION_ID,
                  text: "Concurrent writer A",
                  schedule,
                  confirmed: true,
                },
              })
              .pipe(Effect.result),
            service
              .update({
                threadId: MAIN_THREAD,
                revision: 1,
                change: {
                  action: "save",
                  id: ROUTINE_2,
                  machineId: WORKSTATION_ID,
                  text: "Concurrent writer B",
                  schedule,
                  confirmed: true,
                },
              })
              .pipe(Effect.result),
          ],
          { concurrency: "unbounded" },
        );
        expect(Number(Result.isSuccess(raceA)) + Number(Result.isSuccess(raceB))).toBe(1);
        const afterRace = Result.getOrThrow(yield* mainStream.take);
        expect(afterRace.revision).toBe(2);

        // Proposal in MAIN also stays invisible to SIDE and SPACE.
        const mainProposal = yield* service.propose(MAIN_THREAD, {
          machineId: MAC_ID,
          text: "PRIVATE-PROPOSAL-SECRET",
          schedule,
          requestId: "main-secret-req",
        });
        const afterProposal = Result.getOrThrow(yield* mainStream.take);
        expect(afterProposal.proposals).toEqual([mainProposal]);

        // Cross-chat queries leak neither text nor revision jumps; cross-chat mutations fail cleanly.
        const sideRead = Option.getOrThrow(yield* firstSnapshot(service, SIDE_THREAD));
        const spaceRead = Option.getOrThrow(yield* firstSnapshot(service, SPACE_THREAD));
        expect(sideRead).toEqual({ threadId: SIDE_THREAD, revision: 0, items: [], proposals: [] });
        expect(spaceRead).toEqual({
          threadId: SPACE_THREAD,
          revision: 0,
          items: [],
          proposals: [],
        });
        expect(JSON.stringify(sideRead)).not.toContain("PRIVATE-MAIN-SECRET");
        expect(JSON.stringify(sideRead)).not.toContain("PRIVATE-PROPOSAL-SECRET");
        expect(Option.isNone(yield* sideStream.takeOption)).toBe(true);
        expect(Option.isNone(yield* spaceStream.takeOption)).toBe(true);

        for (const crossChange of [
          { action: "pause", id: ROUTINE_1 } as const,
          { action: "resume", id: ROUTINE_1 } as const,
          { action: "remove", id: ROUTINE_1 } as const,
          { action: "decide", id: mainProposal.id, decision: "accept" } as const,
          { action: "decide", id: mainProposal.id, decision: "dismiss" } as const,
        ]) {
          const failure = yield* service
            .update({ threadId: SIDE_THREAD, revision: 0, change: crossChange })
            .pipe(Effect.flip);
          expect(failure.message).not.toContain("PRIVATE-MAIN-SECRET");
          expect(failure.message).not.toContain("PRIVATE-PROPOSAL-SECRET");
        }

        // Space chat can save its own routine independently without interfering with MAIN.
        const savedSpace = yield* service.update({
          threadId: SPACE_THREAD,
          revision: 0,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: MAC_ID,
            text: "Space routine text",
            schedule,
            confirmed: true,
          },
        });
        expect(savedSpace.revision).toBe(1);
        expect(Result.getOrThrow(yield* spaceStream.take)).toEqual(savedSpace);
        expect(Option.isNone(yield* mainStream.takeOption)).toBe(true);

        // Deleting a subscribed side chat terminates its stream on the next broadcast without leaking data.
        h.conversations.get(SIDE_THREAD)!.deleted = true;
        yield* service.update({
          threadId: MAIN_THREAD,
          revision: afterProposal.revision,
          change: { action: "pause", id: ROUTINE_1 },
        });
        const terminated = yield* sideStream.take;
        expect(Result.isFailure(terminated)).toBe(true);
        if (Result.isFailure(terminated)) {
          expect(isDispatchError(terminated.failure)).toBe(true);
        }

        yield* mainStream.stop;
        yield* sideStream.stop;
        yield* spaceStream.stop;
      }),
  );

  it.effect(
    "prevents overlapping unfinished tasks across >12 skipped cycles, preserves unreachable engine semantics, and bounds history to 12",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
        const stateDir = yield* Effect.promise(makeTempStateDir);
        const h = makeHarness({ stateDir });
        const { service, registered } = yield* h.buildRoutinesWithManualScheduler();
        const schedule: PavraRoutineSchedule = {
          startAt: "2026-12-02T01:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        };

        yield* service.update({
          threadId: MAIN_THREAD,
          revision: 0,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: MAC_ID,
            text: "Check remote build",
            schedule,
            confirmed: true,
          },
        });

        // Day 1: dispatches once. Remote machine stays pending/unreachable in engine -> submitted with taskId.
        yield* TestClock.setTime(Date.parse("2026-12-02T01:00:00.000Z"));
        yield* registered[0]!.run;
        expect(h.runCalls).toHaveLength(1);
        const day1 = Option.getOrThrow(yield* firstSnapshot(service, MAIN_THREAD));
        const firstTaskId = day1.items[0]!.runs[0]!.taskId!;
        expect(day1.items[0]!.runs[0]).toEqual({
          at: "2026-12-02T01:00:00.000Z",
          taskId: firstTaskId,
          outcome: "submitted",
        });

        // Days 2..15: first task remains unfinished ("working"/"waiting") -> 14 consecutive skips, ZERO overlap.
        const startDay2 = DateTime.makeUnsafe("2026-12-03T01:00:00.000Z");
        for (let i = 0; i < 14; i += 1) {
          h.setTaskStatus(firstTaskId, i % 2 === 0 ? "working" : "waiting");
          yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.add(startDay2, { days: i })));
          yield* registered[0]!.run;
        }
        expect(h.runCalls).toHaveLength(1);
        const afterSkips = Option.getOrThrow(yield* firstSnapshot(service, MAIN_THREAD));
        expect(afterSkips.items[0]!.runs).toHaveLength(PAVRA_ROUTINE_LIMITS.runs);
        expect(afterSkips.items[0]!.runs.every((run) => run.outcome === "skipped")).toBe(true);
        expect(afterSkips.items[0]!.runs.every((run) => run.taskId === null)).toBe(true);

        // Day 16: editing with confirmed: true preserves runs and activeTaskId overlap protection.
        const editedSchedule: PavraRoutineSchedule = {
          startAt: "2026-12-17T01:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        };
        const edited = yield* service.update({
          threadId: MAIN_THREAD,
          revision: afterSkips.revision,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: WORKSTATION_ID,
            text: "Updated check after edit",
            schedule: editedSchedule,
            confirmed: true,
          },
        });
        expect(edited.items[0]?.runs).toHaveLength(PAVRA_ROUTINE_LIMITS.runs);
        expect(edited.items[0]?.machineName).toBe("Workstation");

        // Mark first task completed -> routine dispatches the updated text to Workstation with a new slot requestId.
        h.setTaskStatus(firstTaskId, "completed");
        yield* TestClock.setTime(Date.parse("2026-12-17T01:00:00.000Z"));
        yield* registered[0]!.run;
        expect(h.runCalls).toHaveLength(2);
        expect(h.runCalls[1]).toMatchObject({
          threadId: MAIN_THREAD,
          input: {
            action: "notify",
            machineId: WORKSTATION_ID,
            text: "Updated check after edit",
            routine: true,
          },
        });
        expect(h.runCalls[1]!.input.requestId).not.toBe(h.runCalls[0]!.input.requestId);
        const day16 = Option.getOrThrow(yield* firstSnapshot(service, MAIN_THREAD));
        expect(day16.items[0]!.runs).toHaveLength(PAVRA_ROUTINE_LIMITS.runs);
        expect(day16.items[0]!.runs[0]).toMatchObject({
          at: "2026-12-17T01:00:00.000Z",
          outcome: "submitted",
        });
        expect(day16.items[0]!.runs[0]!.taskId).not.toBe(firstTaskId);
      }),
  );

  it.effect(
    "coalesces multi-day offline restarts without catch-up storms, recovers crash-interrupted dispatches without duplicates, skips archived chats, and retires deleted chats without fallback",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
        const stateDir = yield* Effect.promise(makeTempStateDir);
        const h = makeHarness({ stateDir });
        const schedule: PavraRoutineSchedule = {
          startAt: "2026-12-02T01:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        };

        // Seed routines in MAIN, archived SIDE, and soon-to-be-deleted SPACE without Scheduler active.
        const initial = yield* h.buildRoutines();
        yield* initial.update({
          threadId: MAIN_THREAD,
          revision: 0,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: MAC_ID,
            text: "Main daily check",
            schedule,
            confirmed: true,
          },
        });
        yield* initial.update({
          threadId: SIDE_THREAD,
          revision: 0,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: MAC_ID,
            text: "Side daily check",
            schedule,
            confirmed: true,
          },
        });
        yield* initial.update({
          threadId: SPACE_THREAD,
          revision: 0,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: MAC_ID,
            text: "Space daily check",
            schedule,
            confirmed: true,
          },
        });

        // Archive SIDE and delete SPACE while offline.
        h.conversations.get(SIDE_THREAD)!.archived = true;
        h.conversations.get(SPACE_THREAD)!.deleted = true;

        // Archived chat rejects new save, propose and resume, while allowing pause.
        expect(
          yield* Effect.isFailure(
            initial.propose(SIDE_THREAD, {
              machineId: MAC_ID,
              text: "Blocked in archive",
              schedule,
              requestId: "arch-1",
            }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            initial.update({
              threadId: SIDE_THREAD,
              revision: 1,
              change: {
                action: "save",
                id: ROUTINE_2,
                machineId: MAC_ID,
                text: "Blocked in archive",
                schedule,
                confirmed: true,
              },
            }),
          ),
        ).toBe(true);

        // Jump 5 days offline, then restart with real Scheduler.layer:
        // MAIN catches up ONCE (no 5-day storm), SIDE skips without dispatching, SPACE is pruned (no fallback to MAIN).
        yield* TestClock.setTime(Date.parse("2026-12-06T12:00:00.000Z"));
        yield* Effect.gen(function* () {
          const restarted = yield* h.buildRoutines();
          const stream = yield* collectStream(restarted, MAIN_THREAD);
          const first = Result.getOrThrow(yield* stream.take);
          const settled =
            first.items[0]?.runs.length === 1 ? first : Result.getOrThrow(yield* stream.take);

          expect(settled.items[0]?.runs).toHaveLength(1);
          expect(settled.items[0]?.runs[0]?.outcome).toBe("submitted");
          expect(settled.items[0]?.nextAt).toBe("2026-12-07T01:00:00.000Z");
          expect(h.runCalls).toHaveLength(1);
          expect(h.runCalls[0]?.threadId).toBe(MAIN_THREAD);

          const sideView = Option.getOrThrow(yield* firstSnapshot(restarted, SIDE_THREAD));
          expect(sideView.items[0]?.runs).toEqual([
            { at: "2026-12-06T12:00:00.000Z", taskId: null, outcome: "skipped" },
          ]);
          expect(sideView.items[0]?.nextAt).toBe("2026-12-07T01:00:00.000Z");

          // Advance 2 minutes: zero extra dispatches and zero unarchive storm when SIDE reopens.
          yield* TestClock.adjust("1 minute");
          h.conversations.get(SIDE_THREAD)!.archived = false;
          yield* TestClock.adjust("1 minute");
          expect(h.runCalls).toHaveLength(1);

          // Deleted SPACE chat was pruned from disk and never fell back to MAIN.
          const onDisk = yield* Effect.promise(() =>
            routinesStore(stateDir).read({ id: BINDING_ID }),
          );
          expect(onDisk.routines.some((row) => row.threadId === SPACE_THREAD)).toBe(false);

          // Rotate MAIN thread: old MAIN routines do not appear on the replacement MAIN thread.
          h.conversations.get(MAIN_THREAD)!.deleted = true;
          h.conversations.set(MAIN_REPLACED, {
            archived: false,
            deleted: false,
            projectId: ProjectId.make(PAVRA_ASSISTANT_PROJECT_PREFIX + BINDING_ID),
          });
          h.setBinding({
            version: 1,
            launched: true,
            id: BINDING_ID,
            projectId: ProjectId.make(PAVRA_ASSISTANT_PROJECT_PREFIX + BINDING_ID),
            threadId: MAIN_REPLACED,
          });
          expect(Option.getOrThrow(yield* firstSnapshot(restarted, MAIN_REPLACED)).items).toEqual(
            [],
          );
          yield* stream.stop;
        }).pipe(Effect.provide(Scheduler.layer));

        // Crash recovery test: simulate process crash AFTER Phase 1 (intent persisted) AND engine.run succeeded,
        // BEFORE Phase 2 wrote the run outcome. Restart must replay the exact requestId with ZERO duplicate task.
        const crashDir = yield* Effect.promise(makeTempStateDir);
        const crashHarness = makeHarness({ stateDir: crashDir });
        yield* TestClock.setTime(Date.parse("2026-12-10T12:00:00.000Z"));
        const crashSchedule: PavraRoutineSchedule = {
          startAt: "2026-12-11T01:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        };
        const { service: beforeCrash, registered: beforeReg } =
          yield* crashHarness.buildRoutinesWithManualScheduler();
        yield* beforeCrash.update({
          threadId: MAIN_THREAD,
          revision: 0,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: MAC_ID,
            text: "Idempotent crash check",
            schedule: crashSchedule,
            confirmed: true,
          },
        });
        const crashFile = routinesPaths(crashDir, BINDING_ID).file;
        const crashParent = routinesPaths(crashDir, BINDING_ID).directory;
        // Make directory read-only right after engine.run creates the task so Phase 2 rename fails.
        crashHarness.setOnNotifyHook(() => Effect.promise(() => NodeFSP.chmod(crashParent, 0o500)));
        yield* TestClock.setTime(Date.parse(crashSchedule.startAt));
        yield* beforeReg[0]!.run;
        yield* Effect.promise(() => NodeFSP.chmod(crashParent, 0o700));

        // Intent is durably persisted on disk; engine has exactly 1 task created.
        const persisted = yield* Effect.promise(() =>
          routinesStore(crashDir).read({ id: BINDING_ID }),
        );
        const expectedRequestId = routineDispatchRequestId(
          BINDING_ID,
          MAIN_THREAD,
          ROUTINE_1,
          crashSchedule.startAt,
        );
        expect(persisted.routines[0]?.pendingDispatch?.requestId).toBe(expectedRequestId);
        expect(crashHarness.tasksById.size).toBe(1);
        const originalTaskId = [...crashHarness.tasksById.keys()][0]!;

        // Restart service: recovery replays expectedRequestId, deduplicates to originalTaskId, creates 0 duplicates.
        yield* TestClock.setTime(Date.parse("2026-12-11T01:05:00.000Z"));
        const { service: afterCrash, registered: afterReg } =
          yield* crashHarness.buildRoutinesWithManualScheduler();
        yield* afterReg[0]!.run;
        expect(crashHarness.tasksById.size).toBe(1);
        const recoveredSnap = Option.getOrThrow(yield* firstSnapshot(afterCrash, MAIN_THREAD));
        expect(recoveredSnap.items[0]?.runs).toEqual([
          { at: "2026-12-11T01:05:00.000Z", taskId: originalTaskId, outcome: "submitted" },
        ]);
        expect(recoveredSnap.items[0]?.nextAt).toBe("2026-12-12T01:00:00.000Z");
        const cleaned = yield* Effect.promise(() =>
          routinesStore(crashDir).read({ id: BINDING_ID }),
        );
        expect(cleaned.routines[0]?.pendingDispatch).toBeUndefined();
        expect(crashFile.endsWith(`${BINDING_ID}.json`)).toBe(true);
      }),
  );

  it.effect(
    "handles machine revocation, bounded engine/details failures, DST via Scheduler, and zero idle ledger polling",
    () =>
      Effect.gen(function* () {
        // 1. Zero idle ledger polling when no routines or only paused/future routines exist.
        const idleDir = yield* Effect.promise(makeTempStateDir);
        const idleHarness = makeHarness({ stateDir: idleDir });
        yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
        yield* Effect.gen(function* () {
          const service = yield* idleHarness.buildRoutines();
          yield* TestClock.adjust("15 minutes");
          expect(idleHarness.runCalls).toEqual([]);
          expect(idleHarness.detailsCalls).toEqual([]);

          const saved = yield* service.update({
            threadId: MAIN_THREAD,
            revision: 0,
            change: {
              action: "save",
              id: ROUTINE_1,
              machineId: MAC_ID,
              text: "Future check",
              schedule: {
                startAt: "2026-12-05T01:00:00.000Z",
                timeZone: "Asia/Shanghai",
                repeat: "daily",
              },
              confirmed: true,
            },
          });
          yield* TestClock.adjust("15 minutes");
          expect(idleHarness.runCalls).toEqual([]);
          expect(idleHarness.detailsCalls).toEqual([]);

          yield* service.update({
            threadId: MAIN_THREAD,
            revision: saved.revision,
            change: { action: "pause", id: ROUTINE_1 },
          });
          yield* TestClock.adjust("15 minutes");
          expect(idleHarness.runCalls).toEqual([]);
          expect(idleHarness.detailsCalls).toEqual([]);
        }).pipe(Effect.provide(Scheduler.layer));

        // 2. Machine revocation blocks proposals/acceptance/resume and auto-pauses due routines without busy-looping.
        const revDir = yield* Effect.promise(makeTempStateDir);
        const revHarness = makeHarness({ stateDir: revDir, includeMac: true });
        yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
        const { service: revService, registered: revReg } =
          yield* revHarness.buildRoutinesWithManualScheduler();
        const revSchedule: PavraRoutineSchedule = {
          startAt: "2026-12-02T01:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        };
        const pendingProposal = yield* revService.propose(MAIN_THREAD, {
          machineId: MAC_ID,
          text: "Mac proposal",
          schedule: revSchedule,
          requestId: "mac-prop-1",
        });
        const afterProp = Option.getOrThrow(yield* firstSnapshot(revService, MAIN_THREAD));
        yield* revService.update({
          threadId: MAIN_THREAD,
          revision: afterProp.revision,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: MAC_ID,
            text: "Mac active routine",
            schedule: revSchedule,
            confirmed: true,
          },
        });
        // Revoke Mac from coordinator network.
        revHarness.setNetwork(
          makeFakeNetwork({ role: "coordinator", includeMac: false, includeWorkstation: false }),
        );
        const beforeAccept = Option.getOrThrow(yield* firstSnapshot(revService, MAIN_THREAD));
        expect(
          yield* Effect.isFailure(
            revService.update({
              threadId: MAIN_THREAD,
              revision: beforeAccept.revision,
              change: { action: "decide", id: pendingProposal.id, decision: "accept" },
            }),
          ),
        ).toBe(true);
        // Retrying propose for a revoked member also fails instead of reporting awaiting approval.
        expect(
          yield* Effect.isFailure(
            revService.propose(MAIN_THREAD, {
              machineId: MAC_ID,
              text: "Mac proposal",
              schedule: revSchedule,
              requestId: "mac-prop-1",
            }),
          ),
        ).toBe(true);
        // When due, routine records failed, auto-pauses, advances nextAt, and makes 0 engine calls across repeated ticks.
        yield* TestClock.setTime(Date.parse(revSchedule.startAt));
        yield* revReg[0]!.run;
        yield* revReg[0]!.run;
        yield* revReg[0]!.run;
        expect(revHarness.runCalls).toEqual([]);
        const afterRevokedTick = Option.getOrThrow(yield* firstSnapshot(revService, MAIN_THREAD));
        expect(afterRevokedTick.items[0]).toMatchObject({
          id: ROUTINE_1,
          machineName: "Mac",
          paused: true,
          nextAt: "2026-12-03T01:00:00.000Z",
          runs: [{ at: revSchedule.startAt, taskId: null, outcome: "failed" }],
        });
        // Acknowledging the revoked member failure succeeds while resume stays blocked.
        const ackedRevoked = yield* revService.update({
          threadId: MAIN_THREAD,
          revision: afterRevokedTick.revision,
          change: { action: "acknowledge", id: ROUTINE_1, at: revSchedule.startAt },
        });
        expect(ackedRevoked.items[0]?.runs[0]).toEqual({
          at: revSchedule.startAt,
          taskId: null,
          outcome: "failed",
          acknowledged: true,
        });
        // Cannot resume while machine remains revoked.
        expect(
          yield* Effect.isFailure(
            revService.update({
              threadId: MAIN_THREAD,
              revision: ackedRevoked.revision,
              change: { action: "resume", id: ROUTINE_1 },
            }),
          ),
        ).toBe(true);

        // 3. Transient engine.run and engine.details failures are bounded and never busy-loop.
        const failDir = yield* Effect.promise(makeTempStateDir);
        const failHarness = makeHarness({ stateDir: failDir });
        yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
        const { service: failService, registered: failReg } =
          yield* failHarness.buildRoutinesWithManualScheduler();
        yield* failService.update({
          threadId: MAIN_THREAD,
          revision: 0,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: MAC_ID,
            text: "Resilient routine",
            schedule: revSchedule,
            confirmed: true,
          },
        });
        failHarness.failNextRun(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Too many open tasks.",
          }),
        );
        yield* TestClock.setTime(Date.parse("2026-12-02T01:00:00.000Z"));
        yield* failReg[0]!.run;
        yield* failReg[0]!.run;
        expect(failHarness.runCalls).toHaveLength(1);
        const afterRunFail = Option.getOrThrow(yield* firstSnapshot(failService, MAIN_THREAD));
        expect(afterRunFail.items[0]?.paused).toBe(false);
        expect(afterRunFail.items[0]?.nextAt).toBe("2026-12-03T01:00:00.000Z");
        expect(afterRunFail.items[0]?.runs).toEqual([
          { at: "2026-12-02T01:00:00.000Z", taskId: null, outcome: "failed" },
        ]);
        // Next day succeeds cleanly, then day after with failing details fails closed without overlapping.
        yield* TestClock.setTime(Date.parse("2026-12-03T01:00:00.000Z"));
        yield* failReg[0]!.run;
        expect(failHarness.runCalls).toHaveLength(2);
        failHarness.failNextDetails(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Ledger unreadable.",
          }),
        );
        yield* TestClock.setTime(Date.parse("2026-12-04T01:00:00.000Z"));
        yield* failReg[0]!.run;
        expect(failHarness.runCalls).toHaveLength(2);
        const afterDetailsFail = Option.getOrThrow(yield* firstSnapshot(failService, MAIN_THREAD));
        expect(afterDetailsFail.items[0]?.runs[0]).toEqual({
          at: "2026-12-04T01:00:00.000Z",
          taskId: null,
          outcome: "failed",
        });
        expect(afterDetailsFail.items[0]?.nextAt).toBe("2026-12-05T01:00:00.000Z");

        // 4. DST fall-back repeated hour executes once via Scheduler.layer + TestClock.
        const dstDir = yield* Effect.promise(makeTempStateDir);
        const dstHarness = makeHarness({ stateDir: dstDir });
        yield* TestClock.setTime(Date.parse("2026-11-01T05:29:55.000Z"));
        yield* Effect.gen(function* () {
          const dstService = yield* dstHarness.buildRoutines();
          yield* dstService.update({
            threadId: MAIN_THREAD,
            revision: 0,
            change: {
              action: "save",
              id: ROUTINE_1,
              machineId: MAC_ID,
              text: "DST fall-back check",
              schedule: {
                startAt: "2026-11-01T05:30:00.000Z",
                timeZone: "America/New_York",
                repeat: "daily",
              },
              confirmed: true,
            },
          });
          const stream = yield* collectStream(dstService, MAIN_THREAD);
          const before = Result.getOrThrow(yield* stream.take);
          expect(before.items[0]?.runs).toEqual([]);

          // Step across 05:30Z (first 01:30 EDT) -> fires once and advances to Nov 2 01:30 EST (06:30Z).
          yield* TestClock.adjust("10 seconds");
          const afterFirst = Result.getOrThrow(yield* stream.take);
          expect(afterFirst.items[0]?.runs).toHaveLength(1);
          expect(afterFirst.items[0]?.nextAt).toBe("2026-11-02T06:30:00.000Z");
          expect(dstHarness.runCalls).toHaveLength(1);

          // Step past 06:30Z (second 01:30 EST on Nov 1) -> must NOT fire a second time on Nov 1.
          yield* TestClock.adjust("65 minutes");
          expect(dstHarness.runCalls).toHaveLength(1);
          expect(Option.isNone(yield* stream.takeOption)).toBe(true);
          yield* stream.stop;
        }).pipe(Effect.provide(Scheduler.layer));

        // 5. Fault isolation across two due routines, PavraRoutines.layer with/without Scheduler, and corrupt store backoff.
        const layerDir = yield* Effect.promise(makeTempStateDir);
        const layerHarness = makeHarness({
          stateDir: layerDir,
          includeMac: true,
          includeWorkstation: true,
        });
        yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
        yield* Effect.gen(function* () {
          const svc = yield* PavraRoutines.PavraRoutines;
          const snap1 = yield* svc.update({
            threadId: MAIN_THREAD,
            revision: 0,
            change: {
              action: "save",
              id: ROUTINE_1,
              machineId: MAC_ID,
              text: "Soon-revoked routine",
              schedule: revSchedule,
              confirmed: true,
            },
          });
          yield* svc.update({
            threadId: MAIN_THREAD,
            revision: snap1.revision,
            change: {
              action: "save",
              id: ROUTINE_2,
              machineId: WORKSTATION_ID,
              text: "Healthy routine",
              schedule: revSchedule,
              confirmed: true,
            },
          });
        }).pipe(Effect.provide(PavraRoutines.layer.pipe(Layer.provide(layerHarness.baseDeps))));

        // Revoke Mac while keeping Workstation bound, then boot PavraRoutines.layer WITH Scheduler.layer:
        // ROUTINE_1 fails + auto-pauses while ROUTINE_2 still dispatches cleanly to Workstation.
        layerHarness.setNetwork(
          makeFakeNetwork({ role: "coordinator", includeMac: false, includeWorkstation: true }),
        );
        yield* TestClock.setTime(Date.parse(revSchedule.startAt));
        yield* Effect.gen(function* () {
          const svc = yield* PavraRoutines.PavraRoutines;
          const stream = yield* collectStream(svc, MAIN_THREAD);
          let snap = Result.getOrThrow(yield* stream.take);
          while (snap.items.some((item) => item.runs.length === 0)) {
            snap = Result.getOrThrow(yield* stream.take);
          }
          const revoked = snap.items.find((item) => item.id === ROUTINE_1)!;
          const healthy = snap.items.find((item) => item.id === ROUTINE_2)!;
          expect(revoked.paused).toBe(true);
          expect(revoked.runs[0]).toEqual({
            at: revSchedule.startAt,
            taskId: null,
            outcome: "failed",
          });
          expect(healthy.paused).toBe(false);
          expect(healthy.runs[0]?.outcome).toBe("submitted");
          expect(layerHarness.runCalls).toHaveLength(1);
          expect(layerHarness.runCalls[0]?.input.machineId).toBe(WORKSTATION_ID);
          yield* stream.stop;
        }).pipe(
          Effect.provide(
            PavraRoutines.layer.pipe(
              Layer.provide(Layer.merge(layerHarness.baseDeps, Scheduler.layer)),
            ),
          ),
        );

        // Corrupt store fails closed on reads/writes and does not dispatch during scheduler ticks.
        const corruptPath = routinesPaths(layerDir, BINDING_ID).file;
        yield* Effect.promise(() => NodeFSP.writeFile(corruptPath, "{corrupt", { mode: 0o600 }));
        const { service: corruptService, registered: corruptReg } =
          yield* layerHarness.buildRoutinesWithManualScheduler();
        expect(yield* Effect.isFailure(firstSnapshot(corruptService, MAIN_THREAD))).toBe(true);
        yield* corruptReg[0]!.run;
        yield* corruptReg[0]!.run;
        expect(layerHarness.runCalls).toHaveLength(1);
      }),
  );

  it.effect(
    "cleans legacy coordinator-self routines, proposals and pending intents on load without dispatching or confusing revoked members",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-02T01:00:00.000Z"));
        const dueSchedule: PavraRoutineSchedule = {
          startAt: "2026-12-02T01:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        };
        const futureSchedule: PavraRoutineSchedule = {
          startAt: "2026-12-05T01:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        };
        const makeLegacyFile = (): StoredRoutines => ({
          version: 1,
          bindingId: BINDING_ID,
          revisions: { [MAIN_THREAD]: 3, [SIDE_THREAD]: 2, [SPACE_THREAD]: 1 },
          routines: [
            {
              threadId: MAIN_THREAD,
              id: ROUTINE_1,
              machineId: SPARK_ID,
              machineName: "Spark",
              text: "Legacy overdue self routine",
              schedule: dueSchedule,
              nextAt: dueSchedule.startAt,
              paused: false,
              runs: [],
              pendingDispatch: {
                slotAt: dueSchedule.startAt,
                requestId: routineDispatchRequestId(
                  BINDING_ID,
                  MAIN_THREAD,
                  ROUTINE_1,
                  dueSchedule.startAt,
                ),
                machineId: SPARK_ID,
                text: "Legacy overdue self routine",
                startedAt: dueSchedule.startAt,
              },
            },
            {
              threadId: MAIN_THREAD,
              id: ROUTINE_2,
              machineId: SPARK_ID,
              machineName: "Spark",
              text: "Legacy paused self routine",
              schedule: futureSchedule,
              nextAt: futureSchedule.startAt,
              paused: true,
              runs: [],
            },
            {
              threadId: MAIN_THREAD,
              id: ROUTINE_3,
              machineId: MAC_ID,
              machineName: "Mac",
              text: "Due bound member routine",
              schedule: dueSchedule,
              nextAt: dueSchedule.startAt,
              paused: false,
              runs: [],
            },
            {
              threadId: MAIN_THREAD,
              id: ROUTINE_4,
              machineId: MAC_ID,
              machineName: "Mac",
              text: "Future member routine with stale self pending",
              schedule: futureSchedule,
              nextAt: futureSchedule.startAt,
              paused: false,
              runs: [],
              pendingDispatch: {
                slotAt: dueSchedule.startAt,
                requestId: routineDispatchRequestId(
                  BINDING_ID,
                  MAIN_THREAD,
                  ROUTINE_4,
                  dueSchedule.startAt,
                ),
                machineId: SPARK_ID,
                text: "Stale self pending",
                startedAt: dueSchedule.startAt,
              },
            },
            {
              threadId: SIDE_THREAD,
              id: ROUTINE_1,
              machineId: REVOKED_MEMBER_ID,
              machineName: "OldMac",
              text: "Revoked member routine",
              schedule: dueSchedule,
              nextAt: dueSchedule.startAt,
              paused: false,
              runs: [],
            },
            {
              threadId: SPACE_THREAD,
              id: ROUTINE_1,
              machineId: WORKSTATION_ID,
              machineName: "Workstation",
              text: "Unaffected space member routine",
              schedule: futureSchedule,
              nextAt: futureSchedule.startAt,
              paused: false,
              runs: [],
            },
          ],
          proposals: [
            {
              threadId: MAIN_THREAD,
              fingerprint: "1".repeat(64),
              proposal: {
                id: "2".repeat(64),
                machineId: SPARK_ID,
                machineName: "Spark",
                text: "Legacy self proposal",
                schedule: futureSchedule,
                createdAt: "2026-12-01T12:00:00.000Z",
              },
            },
            {
              threadId: MAIN_THREAD,
              fingerprint: "3".repeat(64),
              proposal: {
                id: "4".repeat(64),
                machineId: MAC_ID,
                machineName: "Mac",
                text: "Bound member proposal",
                schedule: futureSchedule,
                createdAt: "2026-12-01T12:00:00.000Z",
              },
            },
            {
              threadId: SIDE_THREAD,
              fingerprint: "5".repeat(64),
              proposal: {
                id: "6".repeat(64),
                machineId: REVOKED_MEMBER_ID,
                machineName: "OldMac",
                text: "Revoked member proposal",
                schedule: futureSchedule,
                createdAt: "2026-12-01T12:00:00.000Z",
              },
            },
          ],
          receipts: [],
        });

        // Path A: scheduler tick runs on restart -> dispatches both coordinator-local and bound member routines,
        // auto-pauses the revoked member, leaves SPACE untouched.
        const tickDir = yield* Effect.promise(makeTempStateDir);
        yield* Effect.promise(() =>
          routinesStore(tickDir).write({ id: BINDING_ID }, makeLegacyFile()),
        );
        const tickHarness = makeHarness({ stateDir: tickDir });
        const { service: tickService, registered: tickReg } =
          yield* tickHarness.buildRoutinesWithManualScheduler();
        yield* tickReg[0]!.run;

        expect(tickHarness.runCalls.map((call) => call.input.machineId).sort()).toEqual(
          [SPARK_ID, SPARK_ID, MAC_ID].sort(),
        );

        const mainAfterTick = Option.getOrThrow(yield* firstSnapshot(tickService, MAIN_THREAD));
        expect(mainAfterTick.items.map((item) => item.id).sort()).toEqual([
          ROUTINE_1,
          ROUTINE_2,
          ROUTINE_3,
          ROUTINE_4,
        ]);
        expect(mainAfterTick.proposals.map((p) => p.machineId)).toEqual([SPARK_ID, MAC_ID]);

        const sideAfterTick = Option.getOrThrow(yield* firstSnapshot(tickService, SIDE_THREAD));
        expect(sideAfterTick.items).toHaveLength(1);
        expect(sideAfterTick.items[0]).toMatchObject({
          id: ROUTINE_1,
          machineId: REVOKED_MEMBER_ID,
          machineName: "OldMac",
          paused: true,
          runs: [{ at: dueSchedule.startAt, taskId: null, outcome: "failed" }],
        });
        expect(sideAfterTick.proposals.map((p) => p.machineId)).toEqual([REVOKED_MEMBER_ID]);

        const spaceAfterTick = Option.getOrThrow(yield* firstSnapshot(tickService, SPACE_THREAD));
        expect(spaceAfterTick.revision).toBe(1);
        expect(spaceAfterTick.items).toHaveLength(1);

        // Restarting again is strictly idempotent: no revision jumps, no extra dispatches.
        const { service: secondBoot, registered: secondReg } =
          yield* tickHarness.buildRoutinesWithManualScheduler();
        yield* secondReg[0]!.run;
        expect(tickHarness.runCalls).toHaveLength(3);
        expect(Option.getOrThrow(yield* firstSnapshot(secondBoot, MAIN_THREAD))).toEqual(
          mainAfterTick,
        );
        expect(Option.getOrThrow(yield* firstSnapshot(secondBoot, SPACE_THREAD)).revision).toBe(1);

        // Path B: coordinator with zero remote members still allows coordinator-local routines,
        // keeps revoked member proposals dismissible, and blocks accepting revoked member proposals.
        const zeroDir = yield* Effect.promise(makeTempStateDir);
        yield* Effect.promise(() =>
          routinesStore(zeroDir).write({ id: BINDING_ID }, makeLegacyFile()),
        );
        const zeroHarness = makeHarness({
          stateDir: zeroDir,
          includeMac: false,
          includeWorkstation: false,
        });
        const zeroService = yield* zeroHarness.buildRoutines();
        const zeroMain = Option.getOrThrow(yield* firstSnapshot(zeroService, MAIN_THREAD));
        expect(zeroMain.items.some((item) => item.machineId === SPARK_ID)).toBe(true);
        const zeroSide = Option.getOrThrow(yield* firstSnapshot(zeroService, SIDE_THREAD));
        expect(zeroSide.proposals).toHaveLength(1);
        expect(
          yield* Effect.isFailure(
            zeroService.update({
              threadId: SIDE_THREAD,
              revision: zeroSide.revision,
              change: { action: "decide", id: zeroSide.proposals[0]!.id, decision: "accept" },
            }),
          ),
        ).toBe(true);
        const dismissedRevoked = yield* zeroService.update({
          threadId: SIDE_THREAD,
          revision: zeroSide.revision,
          change: { action: "decide", id: zeroSide.proposals[0]!.id, decision: "dismiss" },
        });
        expect(dismissedRevoked.proposals).toEqual([]);
      }),
  );

  it.effect.each(["pause", "save", "pause with unreadable ledger"] as const)(
    "preserves a submitted task when %s wins the restart race before the scheduler recovers",
    (action) =>
      Effect.scoped(
        Effect.gen(function* () {
          const stateDir = yield* Effect.promise(makeTempStateDir);
          const h = makeHarness({ stateDir });
          const threadId = SIDE_THREAD;
          const schedule = {
            startAt: "2026-12-11T01:00:00.000Z",
            repeat: "daily" as const,
            timeZone: "UTC",
          };
          yield* TestClock.setTime(Date.parse("2026-12-11T00:55:00.000Z"));
          const start = yield* h.buildRoutinesWithManualScheduler();
          const change = {
            action: "save" as const,
            id: ROUTINE_1,
            machineId: MAC_ID,
            text: "Original checks",
            schedule,
            confirmed: true as const,
          };
          const saved = yield* start.service.update({ threadId, revision: 0, change });
          // Crash after the engine committed the task but before the scheduler
          // could replace its intent with the task ID.
          const directory = routinesPaths(stateDir, BINDING_ID).directory;
          h.setOnNotifyHook(() => Effect.promise(() => NodeFSP.chmod(directory, 0o500)));
          yield* TestClock.setTime(Date.parse(schedule.startAt));
          yield* start.registered[0]!.run.pipe(
            Effect.ensuring(Effect.promise(() => NodeFSP.chmod(directory, 0o700))),
          );
          const firstId = [...h.tasksById.keys()][0]!;
          expect(h.runCalls).toHaveLength(1);
          expect(
            (yield* Effect.promise(() => routinesStore(stateDir).read({ id: BINDING_ID })))
              .routines[0]?.pendingDispatch,
          ).toBeDefined();
          const { service, registered } = yield* h.buildRoutinesWithManualScheduler();
          yield* TestClock.adjust("1 minute");
          const interruptedLookup = action === "pause with unreadable ledger";
          h.setLookupUnavailable(interruptedLookup);
          const edited = yield* service.update({
            threadId,
            revision: saved.revision,
            change:
              action !== "save"
                ? { action: "pause", id: ROUTINE_1 }
                : {
                    ...change,
                    text: "Updated checks",
                    schedule: { ...schedule, startAt: "2026-12-12T02:00:00.000Z" },
                  },
          });
          expect(edited.revision).toBe(saved.revision + 1);
          expect(edited.items[0]!.paused).toBe(action !== "save");
          const enabled =
            action !== "save"
              ? yield* service.update({
                  threadId,
                  revision: edited.revision,
                  change: { action: "resume", id: ROUTINE_1 },
                })
              : edited;
          expect(h.runCalls).toHaveLength(1);
          yield* TestClock.setTime(Date.parse(enabled.items[0]!.nextAt));
          yield* registered[0]!.run;
          expect(h.runCalls).toHaveLength(1);
          expect(h.tasksById.size).toBe(1);
          if (interruptedLookup) {
            const blocked = Option.getOrThrow(yield* firstSnapshot(service, threadId)).items[0]!;
            expect(blocked.runs.map((run) => run.outcome)).toEqual(["failed"]);
            h.setLookupUnavailable(false);
            yield* TestClock.setTime(Date.parse(blocked.nextAt));
            yield* registered[0]!.run;
            expect(h.runCalls).toHaveLength(1);
          } else {
            expect(edited.items[0]!.runs).toEqual([
              { at: schedule.startAt, outcome: "submitted", taskId: firstId },
            ]);
          }
          const skipped = Option.getOrThrow(yield* firstSnapshot(service, threadId)).items[0]!;
          expect(skipped.runs.map((run) => run.outcome)).toEqual([
            "skipped",
            interruptedLookup ? "failed" : "submitted",
          ]);
          h.setTaskStatus(firstId, "completed");
          yield* TestClock.setTime(Date.parse(skipped.nextAt));
          yield* registered[0]!.run;
          expect(h.runCalls).toHaveLength(2);
          expect(h.runCalls[1]?.input.text).toBe(
            action === "save" ? "Updated checks" : change.text,
          );
          expect(h.runCalls[1]?.threadId).toBe(threadId);
        }),
      ),
  );

  it.effect(
    "handles restart reschedule concurrency, post-recovery pause/stop/idempotency, and pre-recovery pause/stop/revocation/clock-skew",
    () =>
      Effect.gen(function* () {
        const schedule: PavraRoutineSchedule = {
          startAt: "2026-12-11T01:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        };
        const rescheduled: PavraRoutineSchedule = {
          startAt: "2026-12-12T05:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        };

        // 1. Restart concurrency: reschedule vs startup scheduler tick serialize cleanly (either
        // reschedule wins with 0 dispatches, or tick wins with 1 dispatch and reschedule conflicts).
        const raceDir = yield* Effect.promise(makeTempStateDir);
        const raceHarness = makeHarness({ stateDir: raceDir });
        yield* TestClock.setTime(Date.parse("2026-12-10T12:00:00.000Z"));
        const seedSvc = yield* raceHarness.buildRoutines();
        yield* seedSvc.update({
          threadId: MAIN_THREAD,
          revision: 0,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: MAC_ID,
            text: "Due on restart",
            schedule,
            confirmed: true,
          },
        });
        yield* TestClock.setTime(Date.parse("2026-12-11T01:05:00.000Z"));
        const { service: restartedRace, registered: raceReg } =
          yield* raceHarness.buildRoutinesWithManualScheduler();
        const [rescheduleResult] = yield* Effect.all(
          [
            restartedRace
              .update({
                threadId: MAIN_THREAD,
                revision: 1,
                change: {
                  action: "save",
                  id: ROUTINE_1,
                  machineId: MAC_ID,
                  text: "Rescheduled before run",
                  schedule: rescheduled,
                  confirmed: true,
                },
              })
              .pipe(Effect.result),
            raceReg[0]!.run,
          ],
          { concurrency: "unbounded" },
        );
        const postRace = Option.getOrThrow(yield* firstSnapshot(restartedRace, MAIN_THREAD));
        if (Result.isSuccess(rescheduleResult)) {
          expect(raceHarness.runCalls).toHaveLength(0);
          expect(postRace.items[0]?.nextAt).toBe(rescheduled.startAt);
          expect(postRace.items[0]?.runs).toEqual([]);
          // Extra ticks stay idle until the rescheduled slot, then dispatch once.
          yield* raceReg[0]!.run;
          expect(raceHarness.runCalls).toHaveLength(0);
          yield* TestClock.setTime(Date.parse(rescheduled.startAt));
          yield* raceReg[0]!.run;
          expect(raceHarness.runCalls).toHaveLength(1);
          expect(raceHarness.runCalls[0]?.input.text).toBe("Rescheduled before run");
        } else {
          expect(raceHarness.runCalls).toHaveLength(1);
          expect(postRace.items[0]?.runs).toHaveLength(1);
          expect(postRace.items[0]?.runs[0]?.outcome).toBe("submitted");
        }

        // 2. Crash recovery under backward clock skew -> pause (idempotent) -> resume (keeps
        // activeTaskId overlap protection) -> stop (remove), all with 0 duplicates and 0 cancels.
        const postCrashDir = yield* Effect.promise(makeTempStateDir);
        const postCrashHarness = makeHarness({ stateDir: postCrashDir });
        yield* TestClock.setTime(Date.parse("2026-12-10T12:00:00.000Z"));
        const { service: preCrashSvc, registered: preCrashReg } =
          yield* postCrashHarness.buildRoutinesWithManualScheduler();
        yield* preCrashSvc.update({
          threadId: MAIN_THREAD,
          revision: 0,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: MAC_ID,
            text: "Crash recovery lifecycle",
            schedule,
            confirmed: true,
          },
        });
        const crashParent = routinesPaths(postCrashDir, BINDING_ID).directory;
        postCrashHarness.setOnNotifyHook(() =>
          Effect.promise(() => NodeFSP.chmod(crashParent, 0o500)),
        );
        yield* TestClock.setTime(Date.parse(schedule.startAt));
        yield* preCrashReg[0]!.run;
        yield* Effect.promise(() => NodeFSP.chmod(crashParent, 0o700));
        expect(postCrashHarness.tasksById.size).toBe(1);
        const recoveredTaskId = [...postCrashHarness.tasksById.keys()][0]!;

        // Simulate restart with clock 2 seconds BEFORE slotAt -> recovery must advance nextAt to Dec 12.
        yield* TestClock.setTime(Date.parse("2026-12-11T00:59:58.000Z"));
        const { service: recoveredSvc, registered: recoveredReg } =
          yield* postCrashHarness.buildRoutinesWithManualScheduler();
        yield* recoveredReg[0]!.run;
        expect(postCrashHarness.tasksById.size).toBe(1);
        const afterRecovery = Option.getOrThrow(yield* firstSnapshot(recoveredSvc, MAIN_THREAD));
        expect(afterRecovery.items[0]?.runs).toEqual([
          { at: "2026-12-11T00:59:58.000Z", taskId: recoveredTaskId, outcome: "submitted" },
        ]);
        expect(afterRecovery.items[0]?.nextAt).toBe("2026-12-12T01:00:00.000Z");

        // Clock crosses original slotAt: 0 extra dispatches and 0 spurious skipped runs.
        yield* TestClock.setTime(Date.parse(schedule.startAt));
        yield* recoveredReg[0]!.run;
        expect(postCrashHarness.runCalls).toHaveLength(2);
        expect(Option.getOrThrow(yield* firstSnapshot(recoveredSvc, MAIN_THREAD)).revision).toBe(
          afterRecovery.revision,
        );

        // Pause after recovery (twice -> idempotent), never cancels recoveredTaskId, 0 dispatches across days.
        const pausedAfter = yield* recoveredSvc.update({
          threadId: MAIN_THREAD,
          revision: afterRecovery.revision,
          change: { action: "pause", id: ROUTINE_1 },
        });
        expect(pausedAfter.items[0]?.paused).toBe(true);
        const pausedAgain = yield* recoveredSvc.update({
          threadId: MAIN_THREAD,
          revision: pausedAfter.revision,
          change: { action: "pause", id: ROUTINE_1 },
        });
        expect(pausedAgain.revision).toBe(pausedAfter.revision);
        expect(postCrashHarness.tasksById.get(recoveredTaskId)?.status).toBe("pending");
        yield* TestClock.setTime(Date.parse("2026-12-13T01:00:00.000Z"));
        yield* recoveredReg[0]!.run;
        expect(postCrashHarness.runCalls).toHaveLength(2);

        // Resume while recoveredTaskId is still working -> next due slot skips without overlapping.
        postCrashHarness.setTaskStatus(recoveredTaskId, "working");
        const resumedAfter = yield* recoveredSvc.update({
          threadId: MAIN_THREAD,
          revision: pausedAfter.revision,
          change: { action: "resume", id: ROUTINE_1 },
        });
        expect(resumedAfter.items[0]?.nextAt).toBe("2026-12-14T01:00:00.000Z");
        yield* TestClock.setTime(Date.parse("2026-12-14T01:00:00.000Z"));
        yield* recoveredReg[0]!.run;
        expect(postCrashHarness.runCalls).toHaveLength(2);
        const afterOverlapSkip = Option.getOrThrow(yield* firstSnapshot(recoveredSvc, MAIN_THREAD));
        expect(afterOverlapSkip.items[0]?.runs[0]).toEqual({
          at: "2026-12-14T01:00:00.000Z",
          taskId: null,
          outcome: "skipped",
        });

        // Remove (stop) after recovery -> deleted cleanly, recoveredTaskId untouched, 0 future dispatches.
        const removedAfter = yield* recoveredSvc.update({
          threadId: MAIN_THREAD,
          revision: afterOverlapSkip.revision,
          change: { action: "remove", id: ROUTINE_1 },
        });
        expect(removedAfter.items).toEqual([]);
        expect(postCrashHarness.tasksById.get(recoveredTaskId)?.status).toBe("working");
        yield* TestClock.setTime(Date.parse("2026-12-15T01:00:00.000Z"));
        yield* recoveredReg[0]!.run;
        expect(postCrashHarness.runCalls).toHaveLength(2);

        // 3. Pre-recovery pause, stop (remove), reschedule, member revocation and chat archive
        // while pendingDispatch is on disk -> ZERO dispatches and idempotent slot tracking.
        const makePendingStore = (threadId: typeof MAIN_THREAD): StoredRoutines => ({
          version: 1,
          bindingId: BINDING_ID,
          revisions: { [threadId]: 1 },
          routines: [
            {
              threadId,
              id: ROUTINE_1,
              machineId: MAC_ID,
              machineName: "Mac",
              text: "Interrupted intent",
              schedule,
              nextAt: schedule.startAt,
              paused: false,
              runs: [],
              pendingDispatch: {
                slotAt: schedule.startAt,
                requestId: routineDispatchRequestId(
                  BINDING_ID,
                  threadId,
                  ROUTINE_1,
                  schedule.startAt,
                ),
                machineId: MAC_ID,
                text: "Interrupted intent",
                startedAt: schedule.startAt,
              },
            },
          ],
          proposals: [],
          receipts: [],
        });

        // 3a: Pause before recovery -> clears pendingDispatch, 0 dispatches; resume under backward
        // clock skew advances past slotAt instead of replaying it.
        const prePauseDir = yield* Effect.promise(makeTempStateDir);
        yield* Effect.promise(() =>
          routinesStore(prePauseDir).write({ id: BINDING_ID }, makePendingStore(MAIN_THREAD)),
        );
        const prePauseHarness = makeHarness({ stateDir: prePauseDir });
        yield* TestClock.setTime(Date.parse("2026-12-11T00:59:55.000Z"));
        const { service: prePauseSvc, registered: prePauseReg } =
          yield* prePauseHarness.buildRoutinesWithManualScheduler();
        const pausedPre = yield* prePauseSvc.update({
          threadId: MAIN_THREAD,
          revision: 1,
          change: { action: "pause", id: ROUTINE_1 },
        });
        yield* prePauseReg[0]!.run;
        expect(prePauseHarness.runCalls).toEqual([]);
        const resumedPre = yield* prePauseSvc.update({
          threadId: MAIN_THREAD,
          revision: pausedPre.revision,
          change: { action: "resume", id: ROUTINE_1 },
        });
        expect(resumedPre.items[0]?.nextAt).toBe("2026-12-12T01:00:00.000Z");
        yield* TestClock.setTime(Date.parse(schedule.startAt));
        yield* prePauseReg[0]!.run;
        expect(prePauseHarness.runCalls).toEqual([]);

        // 3b: Remove before recovery -> clears routine, 0 dispatches.
        const preRemoveDir = yield* Effect.promise(makeTempStateDir);
        yield* Effect.promise(() =>
          routinesStore(preRemoveDir).write({ id: BINDING_ID }, makePendingStore(MAIN_THREAD)),
        );
        const preRemoveHarness = makeHarness({ stateDir: preRemoveDir });
        yield* TestClock.setTime(Date.parse("2026-12-11T01:05:00.000Z"));
        const { service: preRemoveSvc, registered: preRemoveReg } =
          yield* preRemoveHarness.buildRoutinesWithManualScheduler();
        yield* preRemoveSvc.update({
          threadId: MAIN_THREAD,
          revision: 1,
          change: { action: "remove", id: ROUTINE_1 },
        });
        yield* preRemoveReg[0]!.run;
        expect(preRemoveHarness.runCalls).toEqual([]);

        // 3c: Reschedule before recovery -> clears pendingDispatch, 0 dispatches until new slot.
        const preReschedDir = yield* Effect.promise(makeTempStateDir);
        yield* Effect.promise(() =>
          routinesStore(preReschedDir).write({ id: BINDING_ID }, makePendingStore(MAIN_THREAD)),
        );
        const preReschedHarness = makeHarness({ stateDir: preReschedDir });
        yield* TestClock.setTime(Date.parse("2026-12-11T01:05:00.000Z"));
        const { service: preReschedSvc, registered: preReschedReg } =
          yield* preReschedHarness.buildRoutinesWithManualScheduler();
        yield* preReschedSvc.update({
          threadId: MAIN_THREAD,
          revision: 1,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: MAC_ID,
            text: "Rescheduled over pending",
            schedule: rescheduled,
            confirmed: true,
          },
        });
        yield* preReschedReg[0]!.run;
        expect(preReschedHarness.runCalls).toEqual([]);
        yield* TestClock.setTime(Date.parse(rescheduled.startAt));
        yield* preReschedReg[0]!.run;
        expect(preReschedHarness.runCalls).toHaveLength(1);
        expect(preReschedHarness.runCalls[0]?.input.text).toBe("Rescheduled over pending");

        // 3d: Member revoked before recovery -> 0 dispatches, auto-pauses with failed run, clears pendingDispatch.
        const preRevokedDir = yield* Effect.promise(makeTempStateDir);
        yield* Effect.promise(() =>
          routinesStore(preRevokedDir).write({ id: BINDING_ID }, makePendingStore(MAIN_THREAD)),
        );
        const preRevokedHarness = makeHarness({ stateDir: preRevokedDir, includeMac: false });
        yield* TestClock.setTime(Date.parse("2026-12-11T01:05:00.000Z"));
        const { service: preRevokedSvc, registered: preRevokedReg } =
          yield* preRevokedHarness.buildRoutinesWithManualScheduler();
        yield* preRevokedReg[0]!.run;
        expect(preRevokedHarness.runCalls).toEqual([]);
        const preRevokedSnap = Option.getOrThrow(yield* firstSnapshot(preRevokedSvc, MAIN_THREAD));
        expect(preRevokedSnap.items[0]).toMatchObject({
          paused: true,
          nextAt: "2026-12-12T01:00:00.000Z",
          runs: [{ at: "2026-12-11T01:05:00.000Z", taskId: null, outcome: "failed" }],
        });
        const preRevokedDisk = yield* Effect.promise(() =>
          routinesStore(preRevokedDir).read({ id: BINDING_ID }),
        );
        expect(preRevokedDisk.routines[0]?.pendingDispatch).toBeUndefined();

        // 3e: Chat archived before recovery -> 0 dispatches, records skipped, clears pendingDispatch.
        const preArchDir = yield* Effect.promise(makeTempStateDir);
        yield* Effect.promise(() =>
          routinesStore(preArchDir).write({ id: BINDING_ID }, makePendingStore(SIDE_THREAD)),
        );
        const preArchHarness = makeHarness({ stateDir: preArchDir });
        preArchHarness.conversations.get(SIDE_THREAD)!.archived = true;
        yield* TestClock.setTime(Date.parse("2026-12-11T01:05:00.000Z"));
        const { service: preArchSvc, registered: preArchReg } =
          yield* preArchHarness.buildRoutinesWithManualScheduler();
        yield* preArchReg[0]!.run;
        expect(preArchHarness.runCalls).toEqual([]);
        const preArchSnap = Option.getOrThrow(yield* firstSnapshot(preArchSvc, SIDE_THREAD));
        expect(preArchSnap.items[0]).toMatchObject({
          paused: false,
          nextAt: "2026-12-12T01:00:00.000Z",
          runs: [{ at: "2026-12-11T01:05:00.000Z", taskId: null, outcome: "skipped" }],
        });
        const preArchDisk = yield* Effect.promise(() =>
          routinesStore(preArchDir).read({ id: BINDING_ID }),
        );
        expect(preArchDisk.routines[0]?.pendingDispatch).toBeUndefined();
      }),
  );

  it.effect(
    "preserves optional projectId and workerName through routine proposal, confirmation, persistence, and scheduled notify dispatch",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* Effect.promise(makeTempStateDir);
        const h = makeHarness({ stateDir });
        yield* TestClock.setTime(Date.parse("2026-12-10T00:00:00.000Z"));
        const { service, registered } = yield* h.buildRoutinesWithManualScheduler();
        const schedule: PavraRoutineSchedule = {
          repeat: "daily",
          timeZone: "UTC",
          startAt: "2026-12-10T01:00:00.000Z",
        };
        const projectId = ProjectId.make("proj-nightly-repo");

        const proposed = yield* service.propose(MAIN_THREAD, {
          machineId: MAC_ID,
          projectId,
          workerName: "nightly-builder",
          text: "Run nightly checks in the repository",
          schedule,
          requestId: "routine-with-project-1",
        });
        expect(proposed.projectId).toBe(projectId);
        expect(proposed.workerName).toBe("nightly-builder");

        const snapBefore = Option.getOrThrow(yield* firstSnapshot(service, MAIN_THREAD));
        expect(snapBefore.proposals[0]).toMatchObject({
          id: proposed.id,
          projectId,
          workerName: "nightly-builder",
        });

        const confirmed = yield* service.update({
          threadId: MAIN_THREAD,
          revision: snapBefore.revision,
          change: { action: "decide", id: proposed.id, decision: "accept" },
        });
        expect(confirmed.items).toHaveLength(1);
        expect(confirmed.items[0]).toMatchObject({
          machineId: MAC_ID,
          projectId,
          workerName: "nightly-builder",
          text: "Run nightly checks in the repository",
        });

        yield* TestClock.setTime(Date.parse("2026-12-10T01:00:00.000Z"));
        yield* registered[0]!.run;

        expect(h.runCalls).toHaveLength(1);
        expect(h.runCalls[0]?.input).toMatchObject({
          action: "notify",
          machineId: MAC_ID,
          projectId,
          workerName: "nightly-builder",
          text: "Run nightly checks in the repository",
        });
      }),
  );

  it.effect(
    "persists optional routine autonomy in a rollback-safe sidecar without adding excess keys to routines/<bindingId>.json and forwards it to notify",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* Effect.promise(makeTempStateDir);
        const h = makeHarness({ stateDir });
        yield* TestClock.setTime(Date.parse("2026-12-10T00:00:00.000Z"));
        const { service, registered } = yield* h.buildRoutinesWithManualScheduler();
        const schedule: PavraRoutineSchedule = {
          repeat: "daily",
          timeZone: "UTC",
          startAt: "2026-12-10T01:00:00.000Z",
        };

        const proposed = yield* service.propose(MAIN_THREAD, {
          machineId: MAC_ID,
          text: "Run auto-edit lint fix",
          autonomy: "auto-accept-edits",
          schedule,
          requestId: "routine-with-autonomy-1",
        });
        expect(proposed.autonomy).toBe("auto-accept-edits");

        const snapBefore = Option.getOrThrow(yield* firstSnapshot(service, MAIN_THREAD));
        expect(snapBefore.proposals[0]?.autonomy).toBe("auto-accept-edits");

        const confirmed = yield* service.update({
          threadId: MAIN_THREAD,
          revision: snapBefore.revision,
          change: { action: "decide", id: proposed.id, decision: "accept" },
        });
        expect(confirmed.items[0]?.autonomy).toBe("auto-accept-edits");

        // Primary routines/<bindingId>.json stays strictly backward-compatible with v2.18.1 (no `autonomy` key).
        const rawPrimary = yield* Effect.promise(() =>
          NodeFSP.readFile(routinesPaths(stateDir, BINDING_ID).file, "utf8"),
        );
        expect(rawPrimary).not.toContain("autonomy");

        // Scheduled run forwards autonomy into engine.run notify.
        yield* TestClock.setTime(Date.parse("2026-12-10T01:00:00.000Z"));
        yield* registered[0]!.run;
        expect(h.runCalls).toHaveLength(1);
        expect(h.runCalls[0]?.input).toMatchObject({
          action: "notify",
          machineId: MAC_ID,
          text: "Run auto-edit lint fix",
          autonomy: "auto-accept-edits",
        });
      }),
  );

  it.effect(
    "recovers interrupted autonomy downgrade via two-phase pending file, prunes retired thread autonomy, and preserves autonomy on reconciled runNow early return",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* Effect.promise(makeTempStateDir);
        const h = makeHarness({ stateDir });
        yield* TestClock.setTime(Date.parse("2026-12-10T00:00:00.000Z"));
        const { service, registered } = yield* h.buildRoutinesWithManualScheduler();
        const schedule: PavraRoutineSchedule = {
          repeat: "daily",
          timeZone: "UTC",
          startAt: "2026-12-10T01:00:00.000Z",
        };

        // 1. Create a full-access routine on MAIN_THREAD and a full-access routine on SIDE_THREAD.
        const mainProp = yield* service.propose(MAIN_THREAD, {
          machineId: MAC_ID,
          text: "Main elevated routine",
          autonomy: "full-access",
          schedule,
          requestId: "routine-main-elevated",
        });
        const mainSnap0 = Option.getOrThrow(yield* firstSnapshot(service, MAIN_THREAD));
        const mainConfirmed = yield* service.update({
          threadId: MAIN_THREAD,
          revision: mainSnap0.revision,
          change: { action: "decide", id: mainProp.id, decision: "accept" },
        });
        const mainRoutineId = mainConfirmed.items[0]!.id;
        expect(mainConfirmed.items[0]?.autonomy).toBe("full-access");

        const sideProp = yield* service.propose(SIDE_THREAD, {
          machineId: MAC_ID,
          text: "Side elevated routine",
          autonomy: "auto",
          schedule,
          requestId: "routine-side-elevated",
        });
        const sideSnap0 = Option.getOrThrow(yield* firstSnapshot(service, SIDE_THREAD));
        yield* service.update({
          threadId: SIDE_THREAD,
          revision: sideSnap0.revision,
          change: { action: "decide", id: sideProp.id, decision: "accept" },
        });

        // 2. Simulate crash mid-downgrade: routines.json committed the downgraded revision, live
        //    autonomy.json STILL has full-access, while autonomy.pending.json has the downgraded state!
        const aStore = routineAutonomyStore(stateDir);
        const primaryBefore = yield* Effect.promise(() =>
          routinesStore(stateDir).read({ id: BINDING_ID }),
        );
        const bumpedRevs = {
          ...primaryBefore.revisions,
          [MAIN_THREAD]: (primaryBefore.revisions[MAIN_THREAD] ?? 0) + 1,
        };
        const currentAutonomy = yield* Effect.promise(() => aStore.read({ id: BINDING_ID }));
        yield* Effect.promise(() =>
          aStore.stagePending(
            { id: BINDING_ID },
            {
              expectedRevisions: bumpedRevs,
              autonomy: {
                ...currentAutonomy,
                routines: currentAutonomy.routines.filter(
                  (entry) => !(entry.threadId === MAIN_THREAD && entry.id === mainRoutineId),
                ),
              },
            },
          ),
        );
        yield* Effect.promise(() =>
          routinesStore(stateDir).write(
            { id: BINDING_ID },
            { ...primaryBefore, revisions: bumpedRevs },
          ),
        );
        // Next read MUST atomically promote the pending downgrade and clear stale full-access!
        const recoveredSnap = Option.getOrThrow(yield* firstSnapshot(service, MAIN_THREAD));
        expect(recoveredSnap.items[0]?.autonomy).toBeUndefined();
        const diskAutonomyAfterRecover = yield* Effect.promise(() =>
          aStore.read({ id: BINDING_ID }),
        );
        expect(
          diskAutonomyAfterRecover.routines.some(
            (r) => r.threadId === MAIN_THREAD && r.id === mainRoutineId,
          ),
        ).toBe(false);

        // 3. Re-upgrade MAIN_THREAD routine to "auto", simulate pending manual run that already
        //    landed in engine, and verify reconciled runNow early return preserves autonomy!
        const upgradedSnap = yield* service.update({
          threadId: MAIN_THREAD,
          revision: recoveredSnap.revision,
          change: {
            action: "save",
            id: mainRoutineId,
            machineId: MAC_ID,
            text: "Main elevated routine",
            autonomy: "auto",
            schedule,
            confirmed: true,
          },
        });
        expect(upgradedSnap.items[0]?.autonomy).toBe("auto");
        const manualReqId =
          "routine-manual-" +
          taskKey(
            "routine-manual",
            BINDING_ID,
            MAIN_THREAD,
            mainRoutineId,
            String(upgradedSnap.revision),
          );
        const manualTaskId = "9".repeat(64);
        h.tasksById.set(manualTaskId, {
          id: manualTaskId,
          threadId: MAIN_THREAD,
          machineId: MAC_ID,
          requestId: manualReqId,
          text: "Main elevated routine",
          status: "completed",
        });
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            routinesPaths(stateDir, BINDING_ID).manualRunsFile,
            JSON.stringify({
              version: 1,
              bindingId: BINDING_ID,
              pending: [
                {
                  threadId: MAIN_THREAD,
                  routineId: mainRoutineId,
                  revision: upgradedSnap.revision,
                  requestId: manualReqId,
                  machineId: MAC_ID,
                  startedAt: "2026-12-10T00:05:00.000Z",
                },
              ],
            }),
            { mode: 0o600 },
          ),
        );
        const reconciledSnap = yield* service.update({
          threadId: MAIN_THREAD,
          revision: upgradedSnap.revision,
          change: { action: "runNow", id: mainRoutineId },
        });
        expect(reconciledSnap.items[0]?.autonomy).toBe("auto");

        // 4. Retire SIDE_THREAD and run due routines -> SIDE_THREAD must be pruned from autonomy.json!
        h.conversations.get(SIDE_THREAD)!.deleted = true;
        yield* TestClock.setTime(Date.parse("2026-12-10T01:00:00.000Z"));
        yield* registered[0]!.run;
        const diskAutonomyAfterPrune = yield* Effect.promise(() => aStore.read({ id: BINDING_ID }));
        expect(diskAutonomyAfterPrune.routines.some((r) => r.threadId === SIDE_THREAD)).toBe(false);
        expect(diskAutonomyAfterPrune.proposals.some((p) => p.threadId === SIDE_THREAD)).toBe(
          false,
        );
      }),
  );

  it.effect(
    "P1-7: PavraRoutines.commitStore merges live taskBindings and digest fields inside shared mutex instead of overwriting with stale snapshot",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* Effect.promise(makeTempStateDir);
        const h = makeHarness({ stateDir });
        yield* TestClock.setTime(Date.parse("2026-12-10T00:00:00.000Z"));
        const service = yield* h.buildRoutines();
        const schedule: PavraRoutineSchedule = {
          repeat: "daily",
          timeZone: "UTC",
          startAt: "2026-12-10T01:00:00.000Z",
        };
        const snap1 = yield* service.update({
          threadId: MAIN_THREAD,
          revision: 0,
          change: {
            action: "save",
            id: ROUTINE_1,
            machineId: MAC_ID,
            text: "Routine 1 health check",
            schedule,
            reportMode: "notify_changes",
            confirmed: true,
          },
        });
        const snap2 = yield* service.update({
          threadId: MAIN_THREAD,
          revision: snap1.revision,
          change: {
            action: "save",
            id: ROUTINE_2,
            machineId: MAC_ID,
            text: "Routine 2 backup check",
            schedule,
            reportMode: "always",
            confirmed: true,
          },
        });

        // Simulate PavraTaskEngine recording a taskBinding + completed digest for ROUTINE_1 and
        // ROUTINE_2 concurrently before PavraRoutines commits a reportMode edit on ROUTINE_2.
        const rmStore = routineReportModeStore(stateDir);
        const digest1 = "1".repeat(64);
        const digest2 = "2".repeat(64);
        const task1 = "a".repeat(64);
        const task2 = "b".repeat(64);
        yield* Effect.promise(() =>
          Promise.all([
            rmStore.recordTaskBinding(
              { id: BINDING_ID },
              {
                taskId: task1,
                threadId: MAIN_THREAD,
                routineId: ROUTINE_1,
                routineName: "Routine 1 health check",
                reportMode: "notify_changes",
                recordedAt: "2026-12-10T00:10:00.000Z",
              },
            ),
            rmStore.recordTaskBinding(
              { id: BINDING_ID },
              {
                taskId: task2,
                threadId: MAIN_THREAD,
                routineId: ROUTINE_2,
                routineName: "Routine 2 backup check",
                reportMode: "always",
                recordedAt: "2026-12-10T00:11:00.000Z",
              },
            ),
            rmStore.recordCompletedDigest(
              { id: BINDING_ID },
              {
                threadId: MAIN_THREAD,
                routineId: ROUTINE_1,
                reportMode: "notify_changes",
                digest: digest1,
                completedAt: "2026-12-10T00:12:00.000Z",
                reportedTaskId: task1,
              },
            ),
            rmStore.recordCompletedDigest(
              { id: BINDING_ID },
              {
                threadId: MAIN_THREAD,
                routineId: ROUTINE_2,
                reportMode: "always",
                digest: digest2,
                completedAt: "2026-12-10T00:13:00.000Z",
                reportedTaskId: task2,
              },
            ),
          ]),
        );

        // Now PavraRoutines updates ROUTINE_2's reportMode -> commitStore MUST preserve BOTH
        // live taskBindings AND live digest fields for ROUTINE_1 and ROUTINE_2!
        const snap3 = yield* service.update({
          threadId: MAIN_THREAD,
          revision: snap2.revision,
          change: {
            action: "save",
            id: ROUTINE_2,
            machineId: MAC_ID,
            text: "Routine 2 backup check updated",
            schedule,
            reportMode: "failures_only",
            confirmed: true,
          },
        });
        expect(snap3.items.find((r) => r.id === ROUTINE_2)?.reportMode).toBe("failures_only");

        const liveOnDisk = yield* Effect.promise(() => rmStore.read({ id: BINDING_ID }));
        expect(liveOnDisk.taskBindings?.map((b) => b.taskId).sort()).toEqual([task1, task2]);
        expect(liveOnDisk.routines.find((r) => r.id === ROUTINE_1)).toMatchObject({
          reportMode: "notify_changes",
          lastCompletedDigest: digest1,
          lastReportedTaskId: task1,
        });
        expect(liveOnDisk.routines.find((r) => r.id === ROUTINE_2)).toMatchObject({
          reportMode: "failures_only",
          lastCompletedDigest: digest2,
          lastReportedTaskId: task2,
        });
      }),
  );
});
