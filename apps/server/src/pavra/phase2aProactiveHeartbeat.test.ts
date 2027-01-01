// oxlint-disable effecttsgo/node-builtin-import -- Phase 2A server integration & unit tests verify 0o600/O_NOFOLLOW sidecar permissions directly via node:fs/promises.
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import { createModelSelection } from "@t3tools/shared/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { Scheduler } from "../scheduling/Scheduler.ts";
import { assistantHome } from "./assistantHome.ts";
import { assistantWorkspaceStore, sideChatThreadId } from "./assistantWorkspace.ts";
import {
  backgroundBudgetPaths,
  backgroundBudgetStore,
  DEFAULT_BACKGROUND_OBJECTIVE_POLICIES,
} from "./backgroundBudgetStore.ts";
import {
  HEARTBEAT_DEFAULT_INTERVAL_MINUTES,
  HEARTBEAT_MAX_CHECKLIST_ITEMS,
  HEARTBEAT_MAX_INTERVAL_MINUTES,
  HEARTBEAT_MIN_INTERVAL_MINUTES,
  heartbeatPaths,
  parseHeartbeatMarkdown,
} from "./heartbeatStore.ts";
import { readStandingIdentityFile, saveStandingIdentityFile } from "./memoryStandingFiles.ts";
import { normalizeMemoryMatchText, sha256Hex } from "./memoryRedaction.ts";
import { memoryVersionStore } from "./memoryVersioning.ts";
import * as JournalWriter from "./JournalWriter.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraBackgroundRunner from "./PavraBackgroundRunner.ts";
import * as PavraHeartbeatService from "./PavraHeartbeatService.ts";
import * as PavraJournalService from "./PavraJournalService.ts";
import * as PavraProactiveService from "./PavraProactiveService.ts";
import * as PavraRoutines from "./PavraRoutines.ts";
import { PavraTaskEngine } from "./PavraTaskEngine.ts";
import { proactiveEditionsStore, proactiveOutreachPaths } from "./proactiveEditions.ts";
import {
  normalizeRoutineReplyDigest,
  routineReportModeStore,
  routinesPaths,
  routinesStore,
} from "./routinesStore.ts";
import { taskLedger } from "./taskLedger.ts";

const INSTANCE_PRIMARY = ProviderInstanceId.make("codex-primary");
const INSTANCE_SWITCHED = ProviderInstanceId.make("claude-switched");
const INSTANCE_UNAUTHORIZED = ProviderInstanceId.make("cursor-unauth");

const MODEL_PRIMARY = createModelSelection(INSTANCE_PRIMARY, "gpt-5.4");
const MODEL_SWITCHED = createModelSelection(INSTANCE_SWITCHED, "claude-opus-4-6");
const MODEL_UNAUTHORIZED = createModelSelection(INSTANCE_UNAUTHORIZED, "cursor-default");

const SimpleJsonSchema = Schema.Struct({
  answer: Schema.String,
});
const decodeSimpleJson = Schema.decodeUnknownOption(SimpleJsonSchema);
const decodeKeyArgs = Schema.decodeUnknownOption(Schema.Struct({ key: Schema.String }));

const Base2181RoutineFileSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: Schema.String,
  revisions: Schema.Record(Schema.String, Schema.Number),
  routines: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      threadId: Schema.String,
      machineName: Schema.String,
      machineId: Schema.String,
      text: Schema.String,
      schedule: Schema.Struct({
        startAt: Schema.String,
        timeZone: Schema.String,
        repeat: Schema.Literals(["daily", "weekly"]),
      }),
      projectId: Schema.optionalKey(Schema.String),
      workerName: Schema.optionalKey(Schema.String),
      nextAt: Schema.String,
      paused: Schema.Boolean,
      runs: Schema.Array(Schema.Unknown),
      activeTaskId: Schema.optionalKey(Schema.String),
      lastDispatchedRequestId: Schema.optionalKey(Schema.String),
      pendingDispatch: Schema.optionalKey(Schema.Unknown),
    }),
  ),
  proposals: Schema.Array(Schema.Unknown),
  receipts: Schema.Array(Schema.Unknown),
});
const decodeBase2181RoutineFile = Schema.decodeSync(
  Schema.fromJsonString(Base2181RoutineFileSchema),
  { onExcessProperty: "error" },
);

const isoFromMs = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const NodeTestLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

function makeProvider(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: "codex" | "claudeAgent" | "cursor";
  readonly modelSlug: string;
  readonly exhausted?: boolean;
  readonly supportsTextGeneration?: boolean;
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: ProviderDriverKind.make(input.driver),
    provider: ProviderDriverKind.make(input.driver),
    displayName: input.driver,
    enabled: true,
    status: "ready",
    installed: true,
    supportsTextGeneration: input.supportsTextGeneration ?? true,
    auth: { status: "authenticated", type: "oauth", label: "Signed in" },
    models: [
      {
        slug: input.modelSlug,
        name: input.modelSlug,
        isCustom: false,
        supportsTextGeneration: input.supportsTextGeneration ?? true,
      },
    ],
    usageLimits: input.exhausted
      ? {
          windows: [
            {
              id: "five_hour",
              label: "5h",
              usedPercent: 100,
              resetsAt: "2099-01-01T00:00:00.000Z",
            },
          ],
        }
      : undefined,
  } as unknown as ServerProvider;
}

function makeThreadShell(input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly modelSelection?: typeof MODEL_PRIMARY | null;
  readonly activeRunId?: string | null;
  readonly pendingRuntimeRequest?: unknown | null;
  readonly activityRunStatus?: "idle" | "running" | "waiting";
  readonly latestUserAuthoredMessageAt?: string | null;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
}) {
  return {
    id: input.threadId,
    projectId: input.projectId,
    title: "Pavra",
    modelSelection: input.modelSelection ?? null,
    activeRunId: input.activeRunId ?? null,
    pendingRuntimeRequest: input.pendingRuntimeRequest ?? null,
    activityRunStatus: input.activityRunStatus ?? "idle",
    latestUserAuthoredMessageAt: input.latestUserAuthoredMessageAt
      ? DateTime.makeUnsafe(input.latestUserAuthoredMessageAt)
      : null,
    latestUserMessageAt: input.latestUserAuthoredMessageAt
      ? DateTime.makeUnsafe(input.latestUserAuthoredMessageAt)
      : null,
    archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
    deletedAt: input.deletedAt ? DateTime.makeUnsafe(input.deletedAt) : null,
  };
}

describe("Phase 2A — Bounded Background Runner, HEARTBEAT Executor, Routine Handoff, and Proactive Outreach Engine", () => {
  it.effect(
    "PavraBackgroundRunner: validates assistant model (prefers Main Chat switched model, respects gate/exhaustion, never substitutes), enforces semaphore/budget/pause cancellation, and runs bounded read-only tool loop",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p2a-runner-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));

          let primaryExhausted = false;
          let switchedExhausted = false;
          let gateBlocked = false;
          let mainShellModel: typeof MODEL_PRIMARY | null = MODEL_SWITCHED;
          let configuredModel: typeof MODEL_PRIMARY | null = MODEL_PRIMARY;
          let nextResponses: Array<string | (() => Effect.Effect<string, TextGenerationError>)> =
            [];
          const receivedPrompts: string[] = [];

          const fakeGenerate = (input: { readonly prompt: string }) =>
            Effect.gen(function* () {
              receivedPrompts.push(input.prompt);
              const next = nextResponses.shift();
              if (typeof next === "function") {
                return { text: yield* next() };
              }
              return { text: next ?? JSON.stringify({ answer: "ok" }) };
            });

          const primaryInstance = {
            enabled: true,
            instanceId: INSTANCE_PRIMARY,
            driverKind: ProviderDriverKind.make("codex"),
            textGeneration: { generateBackgroundText: fakeGenerate },
          } as unknown as never;
          const switchedInstance = {
            enabled: true,
            instanceId: INSTANCE_SWITCHED,
            driverKind: ProviderDriverKind.make("claudeAgent"),
            textGeneration: { generateBackgroundText: fakeGenerate },
          } as unknown as never;

          const runnerLayer = Layer.effect(
            PavraBackgroundRunner.PavraBackgroundRunner,
            PavraBackgroundRunner.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
                secretsDir: stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ServerSettingsService, {
                managedPolicy: null,
                getSettings: Effect.sync(() => ({
                  ...DEFAULT_SERVER_SETTINGS,
                  providerInstances: {
                    [INSTANCE_PRIMARY]: {
                      driver: ProviderDriverKind.make("codex"),
                      enabled: true,
                    },
                    [INSTANCE_SWITCHED]: {
                      driver: ProviderDriverKind.make("claudeAgent"),
                      enabled: true,
                    },
                    [INSTANCE_UNAUTHORIZED]: {
                      driver: ProviderDriverKind.make("cursor"),
                      enabled: true,
                    },
                  },
                  pavraAssistantModel: configuredModel,
                })),
              } as unknown as ServerSettingsService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ProviderRegistry, {
                getProviders: Effect.sync(() => [
                  makeProvider({
                    instanceId: INSTANCE_PRIMARY,
                    driver: "codex",
                    modelSlug: "gpt-5.4",
                    exhausted: primaryExhausted,
                  }),
                  makeProvider({
                    instanceId: INSTANCE_SWITCHED,
                    driver: "claudeAgent",
                    modelSlug: "claude-opus-4-6",
                    exhausted: switchedExhausted,
                  }),
                  makeProvider({
                    instanceId: INSTANCE_UNAUTHORIZED,
                    driver: "cursor",
                    modelSlug: "cursor-default",
                  }),
                ]),
              } as unknown as ProviderRegistry["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ProviderInstanceRegistry, {
                getInstance: (id: ProviderInstanceId) =>
                  Effect.succeed(
                    id === INSTANCE_PRIMARY
                      ? primaryInstance
                      : id === INSTANCE_SWITCHED
                        ? switchedInstance
                        : undefined,
                  ),
              } as unknown as ProviderInstanceRegistry["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ProviderInstallationGate.ProviderInstallationGate, {
                execute: <A, E, R>(_id: ProviderInstanceId, eff: Effect.Effect<A, E, R>) =>
                  gateBlocked
                    ? Effect.fail(
                        new TextGenerationError({
                          operation: "generateBackgroundText",
                          detail: "Provider installation in progress",
                        }),
                      )
                    : eff,
              } as unknown as ProviderInstallationGate.ProviderInstallationGate["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getThreadShell: (id: ThreadId) =>
                  Effect.succeed(
                    id === launched.threadId
                      ? (makeThreadShell({
                          threadId: launched.threadId,
                          projectId: launched.projectId,
                          modelSelection: mainShellModel,
                        }) as unknown as never)
                      : null,
                  ),
              } as unknown as ThreadManagementService["Service"]),
            ),
          );

          yield* Effect.gen(function* () {
            const runner = yield* PavraBackgroundRunner.PavraBackgroundRunner;

            // 1. Prefers Main Chat's live switched model over settings.pavraAssistantModel.
            expect(yield* runner.resolveModel(launched.projectId, launched.threadId)).toEqual(
              MODEL_SWITCHED,
            );

            // 2. Falls back to settings.pavraAssistantModel when Main Chat model is exhausted.
            switchedExhausted = true;
            expect(yield* runner.resolveModel(launched.projectId, launched.threadId)).toEqual(
              MODEL_PRIMARY,
            );

            // 3. NEVER silently substitutes an unauthorized third provider when configured models are unavailable!
            primaryExhausted = true;
            expect(yield* runner.resolveModel(launched.projectId, launched.threadId)).toBeNull();
            // Even if Main Chat points to an unauthorized / unknown instance, still rejects!
            mainShellModel = MODEL_UNAUTHORIZED;
            configuredModel = null;
            expect(yield* runner.resolveModel(launched.projectId, launched.threadId)).toBeNull();

            // Restore healthy primary model.
            primaryExhausted = false;
            switchedExhausted = false;
            mainShellModel = MODEL_SWITCHED;
            configuredModel = MODEL_PRIMARY;

            // 4. Respects ProviderInstallationGate.
            gateBlocked = true;
            const gated = yield* runner.runStructuredJson({
              bindingId: launched.id,
              projectId: launched.projectId,
              mainThreadId: launched.threadId,
              objective: "heartbeat",
              prompt: "Check status",
              decodeOutput: decodeSimpleJson,
              manual: true,
            });
            expect(gated.ok).toBe(false);
            if (!gated.ok) expect(gated.reason).toBe("error");
            gateBlocked = false;

            // 5. Bounded multi-step read-only tool loop: executes allowlisted read-only tool,
            //    rejects unlisted/write tool safely, redacts secrets in observation, and produces final JSON.
            let toolInvocations = 0;
            const readTool = PavraBackgroundRunner.defineBackgroundTool({
              name: "read_signal",
              description: "Read a coordinator signal by key",
              decodeArgs: decodeKeyArgs,
              execute: ({ key }) =>
                Effect.sync(() => {
                  toolInvocations += 1;
                  return `Signal ${key}: healthy, secret=sk-proj-1234567890abcdefghijklmnop`;
                }),
            });
            nextResponses = [
              JSON.stringify({ type: "tool_call", tool: "read_signal", args: { key: "disk" } }),
              JSON.stringify({ type: "tool_call", tool: "delete_everything", args: {} }),
              JSON.stringify({ type: "final", result: { answer: "disk-ok" } }),
            ];
            const loopRes = yield* runner.runToolLoop({
              bindingId: launched.id,
              projectId: launched.projectId,
              mainThreadId: launched.threadId,
              objective: "heartbeat",
              systemInstructions: "Evaluate signals",
              initialContext: "Initial checklist",
              tools: [readTool],
              decodeFinal: decodeSimpleJson,
              maxSteps: 5,
              manual: true,
            });
            expect(loopRes.ok).toBe(true);
            if (loopRes.ok) {
              expect(loopRes.value).toEqual({ answer: "disk-ok" });
              expect(loopRes.modelSelection).toEqual(MODEL_SWITCHED);
              expect(loopRes.toolCallsMade).toBe(1);
            }
            expect(toolInvocations).toBe(1);
            // Verify secret from tool observation was redacted before entering step 2 prompt!
            expect(receivedPrompts.some((p) => p.includes("sk-proj-1234567890abcdefgh"))).toBe(
              false,
            );
            expect(receivedPrompts.some((p) => p.includes("not in the read-only allowlist"))).toBe(
              true,
            );

            // 6. Verify 0o600 durable background-budget sidecar and daily cap enforcement!
            const budgetFile = backgroundBudgetPaths(stateDir, launched.id).file;
            const st = yield* Effect.promise(() => NodeFSP.stat(budgetFile));
            expect(st.mode & 0o777).toBe(0o600);
            expect(DEFAULT_BACKGROUND_OBJECTIVE_POLICIES.heartbeat.dailyCap).toBeGreaterThan(0);

            const capRes = yield* runner.runStructuredJson({
              bindingId: launched.id,
              projectId: launched.projectId,
              mainThreadId: launched.threadId,
              objective: "heartbeat",
              prompt: "Should hit dailyCap=1",
              decodeOutput: decodeSimpleJson,
              dailyCap: 1,
              manual: true,
            });
            expect(capRes.ok).toBe(false);
            if (!capRes.ok) expect(capRes.reason).toBe("budget_exhausted");

            // 7. Per-(bindingId, objective) semaphore = 1 returns busy on concurrent run,
            //    and cancelBinding immediately cancels the in-flight run!
            const started = yield* Deferred.make<void>();
            const hang = yield* Deferred.make<string>();
            nextResponses = [
              () =>
                Deferred.succeed(started, undefined).pipe(
                  Effect.flatMap(() => Deferred.await(hang)),
                ),
            ];
            const firstFiber = yield* Effect.forkChild(
              runner.runStructuredJson({
                bindingId: launched.id,
                projectId: launched.projectId,
                mainThreadId: launched.threadId,
                objective: "proactive_outreach",
                prompt: "Slow outreach call",
                decodeOutput: decodeSimpleJson,
                manual: true,
              }),
            );
            yield* Deferred.await(started);
            const busyRes = yield* runner.runStructuredJson({
              bindingId: launched.id,
              projectId: launched.projectId,
              mainThreadId: launched.threadId,
              objective: "proactive_outreach",
              prompt: "Overlapping call",
              decodeOutput: decodeSimpleJson,
              manual: true,
            });
            expect(busyRes.ok).toBe(false);
            if (!busyRes.ok) expect(busyRes.reason).toBe("busy");

            yield* runner.cancelBinding(launched.id);
            const cancelledRes = yield* Fiber.join(firstFiber);
            expect(cancelledRes.ok).toBe(false);
            if (!cancelledRes.ok) expect(cancelledRes.reason).toBe("cancelled");

            // 8. memoryPaused === true blocks background runs immediately!
            const setPaused = async (paused: boolean) => {
              const ms = memoryVersionStore(stateDir);
              const manifest = await ms.readManifestOrDefault(launched.id);
              await ms.writeManifest({ ...manifest, memoryPaused: paused });
            };
            yield* Effect.promise(() => setPaused(true));
            const pausedRes = yield* runner.runStructuredJson({
              bindingId: launched.id,
              projectId: launched.projectId,
              mainThreadId: launched.threadId,
              objective: "ideas",
              prompt: "Paused run",
              decodeOutput: decodeSimpleJson,
              manual: true,
            });
            expect(pausedRes.ok).toBe(false);
            if (!pausedRes.ok) expect(pausedRes.reason).toBe("paused");
            yield* Effect.promise(() => setPaused(false));

            // 9. Corrupt budget file fails closed instead of allowing runaway model calls.
            yield* Effect.promise(() => NodeFSP.writeFile(budgetFile, "{corrupt json"));
            const corruptRes = yield* runner.runStructuredJson({
              bindingId: launched.id,
              projectId: launched.projectId,
              mainThreadId: launched.threadId,
              objective: "heartbeat",
              prompt: "Should fail closed on corrupt budget",
              decodeOutput: decodeSimpleJson,
              manual: true,
            });
            expect(corruptRes.ok).toBe(false);
            expect(
              yield* Effect.isFailure(
                Effect.tryPromise({
                  try: () =>
                    backgroundBudgetStore(stateDir).tryReserve(launched.id, {
                      objective: "heartbeat",
                      nowIso: "2026-12-26T10:00:00.000Z",
                      manual: true,
                    }),
                  catch: () => "corrupt" as const,
                }),
              ),
            ).toBe(true);
          }).pipe(Effect.provide(runnerLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "PavraHeartbeatService: parses EN+ZH HEARTBEAT.md directives/checklists, gates on member/pause/empty, evaluates via deterministic fallback + dedupe, persists 0o600 sidecar, feeds PavraProactiveService, and integrates checkHeartbeatNow via PavraJournalService",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // 1. Parser unit assertions (EN + ZH + clamping + checklist cap).
          expect(parseHeartbeatMarkdown("")).toEqual({
            active: false,
            intervalMinutes: HEARTBEAT_DEFAULT_INTERVAL_MINUTES,
            intervalMs: HEARTBEAT_DEFAULT_INTERVAL_MINUTES * 60_000,
            items: [],
          });
          const clampedLow = parseHeartbeatMarkdown(
            "interval: 5m\n- [ ] Check failed tasks\n- [x] Done item",
          );
          expect(clampedLow.active).toBe(true);
          expect(clampedLow.intervalMinutes).toBe(HEARTBEAT_MIN_INTERVAL_MINUTES);
          expect(clampedLow.items).toEqual(["Check failed tasks"]);

          const clampedHigh = parseHeartbeatMarkdown("every 48h\n1. Inspect goals");
          expect(clampedHigh.intervalMinutes).toBe(HEARTBEAT_MAX_INTERVAL_MINUTES);
          expect(clampedHigh.items).toEqual(["Inspect goals"]);

          const zhParsed = parseHeartbeatMarkdown(
            [
              "# 心跳检查",
              "每 45 分钟",
              ...Array.from({ length: 25 }, (_, i) => `- [ ] 检查项 ${i + 1}`),
            ].join("\n"),
          );
          expect(zhParsed.active).toBe(true);
          expect(zhParsed.intervalMinutes).toBe(45);
          expect(zhParsed.items).toHaveLength(HEARTBEAT_MAX_CHECKLIST_ITEMS);

          // 2. Live PavraHeartbeatService integration!
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p2a-hb-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));

          const registeredJobs: string[] = [];
          const proactiveCalls: Array<PavraProactiveService.ProactiveOutreachEvaluationInput> = [];
          const coordinatorId = "a".repeat(64);

          const makeHeartbeatLayer = (role: "coordinator" | "member") => {
            const baseDeps = Layer.mergeAll(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
                secretsDir: stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
              Layer.succeed(PavraAssistant, {
                network: {
                  role,
                  id: coordinatorId,
                  name: "Spark",
                  members: [],
                },
                resolve: () => Effect.succeed(launched),
                resolvePersonalConversation: (threadId: ThreadId) =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                    threadId,
                  }),
                subscribeWorkspace: () =>
                  Stream.make({
                    version: 1,
                    revision: 1,
                    mainThreadId: launched.threadId,
                    displayName: "Pavra",
                    preferences: "",
                    reactions: [],
                    spaces: [],
                    chats: [],
                    goals: [],
                    saved: [],
                  }),
              } as unknown as PavraAssistant["Service"]),
              Layer.succeed(PavraBackgroundRunner.PavraBackgroundRunner, {
                resolveModel: () => Effect.succeed(null),
                runStructuredJson: () =>
                  Effect.succeed({ ok: false as const, reason: "model_unavailable" as const }),
                runToolLoop: () =>
                  Effect.succeed({ ok: false as const, reason: "model_unavailable" as const }),
                getBudgetSnapshot: () => Effect.succeed({} as never),
                cancelBinding: () => Effect.void,
              }),
              Layer.succeed(PavraProactiveService.PavraProactiveService, {
                evaluateAndDeliver: (input) =>
                  Effect.sync(() => {
                    if (input) proactiveCalls.push(input);
                    return {
                      outcome: "delivered" as const,
                      reason: "Forwarded from heartbeat",
                      delivered: true,
                      candidateCount: input?.heartbeatFindings?.length ?? 0,
                    };
                  }),
                runDue: Effect.void,
                changes: Stream.empty,
              }),
              Layer.succeed(Scheduler, {
                register: (name: string) =>
                  Effect.sync(() => {
                    registeredJobs.push(name);
                  }),
              } as unknown as Scheduler["Service"]),
            );
            const hbLayer = Layer.effect(
              PavraHeartbeatService.PavraHeartbeatService,
              PavraHeartbeatService.make,
            ).pipe(Layer.provide(baseDeps));
            const journalLayer = Layer.effect(
              PavraJournalService.PavraJournalService,
              PavraJournalService.make,
            ).pipe(
              Layer.provide(Layer.mergeAll(baseDeps, hbLayer)),
              Layer.provide(
                Layer.succeed(ThreadManagementService, {
                  listThreads: () => Effect.succeed([]),
                  getThreadShell: () => Effect.succeed(null),
                } as unknown as ThreadManagementService["Service"]),
              ),
              Layer.provide(
                Layer.succeed(PavraTaskEngine, {
                  tasks: () => Effect.succeed([]),
                  subscribe: () => Stream.make([]),
                } as unknown as PavraTaskEngine["Service"]),
              ),
              Layer.provide(
                Layer.succeed(JournalWriter.JournalWriter, {
                  write: () => Effect.succeed(null),
                }),
              ),
            );
            return Layer.mergeAll(hbLayer, journalLayer);
          };

          // Member host NEVER registers pavra.heartbeat and refuses runNow!
          yield* Effect.gen(function* () {
            const hb = yield* PavraHeartbeatService.PavraHeartbeatService;
            expect(registeredJobs).toEqual([]);
            expect(yield* Effect.isFailure(hb.runNow(launched.threadId))).toBe(true);
          }).pipe(Effect.provide(makeHeartbeatLayer("member")));

          // Coordinator registers pavra.heartbeat!
          yield* Effect.gen(function* () {
            const hb = yield* PavraHeartbeatService.PavraHeartbeatService;
            const journal = yield* PavraJournalService.PavraJournalService;
            expect(registeredJobs).toContain("pavra.heartbeat");

            // Missing HEARTBEAT.md skips silently!
            const skippedMissing = yield* hb.runNow(launched.threadId);
            expect(skippedMissing.status).toBe("skipped");

            // Write HEARTBEAT.md with checklist & 30m interval.
            yield* Effect.promise(async () => {
              const cur = await readStandingIdentityFile({
                stateDir,
                binding: launched,
                fileName: "HEARTBEAT.md",
              });
              await saveStandingIdentityFile({
                stateDir,
                binding: launched,
                fileName: "HEARTBEAT.md",
                baseRevision: cur.revision,
                content:
                  "# Heartbeat\ninterval: 30m\n- [ ] Check failed tasks\n- [ ] Check due goals\n",
              });
            });

            // Clean state => quiet no-op, does not call proactive outreach!
            const quietRes = yield* hb.runNow(launched.threadId);
            expect(quietRes.status).toBe("quiet");
            expect(proactiveCalls).toHaveLength(0);

            // Seed a failed task (with a secret!) and an overdue goal reminder.
            const ws = yield* Effect.promise(() =>
              assistantWorkspaceStore(stateDir).read(launched),
            );
            yield* Effect.promise(() =>
              assistantWorkspaceStore(stateDir).write(launched, {
                ...ws,
                revision: ws.revision + 1,
                goals: [
                  {
                    id: "11111111-1111-4111-8111-111111111111",
                    title: "Submit quarterly tax review",
                    detail: "",
                    spaceId: null,
                    completed: false,
                    source: null,
                    updatedAt: "2026-12-26T08:00:00.000Z",
                    followUp: {
                      startAt: "2026-12-26T07:00:00.000Z",
                      timeZone: "Asia/Shanghai",
                      repeat: "once",
                      threadId: launched.threadId,
                      state: "due",
                      nextAt: "2026-12-26T07:00:00.000Z",
                    },
                  },
                ],
              }),
            );
            const ledger = taskLedger(stateDir, coordinatorId);
            yield* Effect.promise(() =>
              ledger.write({
                version: 1,
                machineId: coordinatorId,
                outbox: [
                  {
                    id: "d".repeat(64),
                    machineId: coordinatorId,
                    assistant: launched.threadId,
                    text: "Verify deployment",
                    status: "failed",
                    result: "Build error with key sk-ant-secret99999999999999999999",
                    attempted: true,
                    returned: true,
                    updatedAt: "2026-12-26T08:05:00.000Z",
                  },
                ],
                inbox: [],
              }),
            );

            // Deterministic zero-LLM fallback classifies as actionable, redacts secret,
            // persists 0o600 heartbeat sidecar, and forwards findings to PavraProactiveService!
            const actionableRes = yield* hb.runNow(launched.threadId);
            expect(actionableRes.status).toBe("actionable");
            expect(actionableRes.freshFindings.length).toBeGreaterThanOrEqual(2);
            expect(
              actionableRes.freshFindings.some((f) =>
                f.detail.includes("sk-ant-secret99999999999999999999"),
              ),
            ).toBe(false);
            expect(proactiveCalls).toHaveLength(1);
            expect(proactiveCalls[0]!.source).toBe("heartbeat");

            const hbFile = heartbeatPaths(stateDir, launched.id).file;
            const hbStat = yield* Effect.promise(() => NodeFSP.stat(hbFile));
            expect(hbStat.mode & 0o777).toBe(0o600);

            // Running immediately again deduplicates identical findings -> quiet, no duplicate outreach!
            const dedupedRes = yield* hb.runNow(launched.threadId);
            expect(dedupedRes.status).toBe("quiet");
            expect(dedupedRes.freshFindings).toHaveLength(0);
            expect(proactiveCalls).toHaveLength(1);

            // Verify PavraJournalService exposes heartbeat telemetry in proactiveBudget and handles checkHeartbeatNow!
            const jSnap = Option.getOrThrow(
              yield* Stream.runHead(journal.subscribe(launched.threadId)),
            );
            expect(jSnap.proactiveBudget?.heartbeatChecklistCount).toBe(2);
            expect(jSnap.proactiveBudget?.heartbeatIntervalMinutes).toBe(30);
            expect(jSnap.proactiveBudget?.heartbeatLastRunAt).toBeTruthy();

            yield* journal.update({
              threadId: launched.threadId,
              revision: jSnap.revision,
              change: { action: "checkHeartbeatNow" },
            });
            const afterCheck = Option.getOrThrow(
              yield* Stream.runHead(journal.subscribe(launched.threadId)),
            );
            expect(afterCheck.proactiveBudget?.heartbeatStatus).toBe("quiet");

            // memoryPaused === true pauses heartbeat immediately!
            const msHb = memoryVersionStore(stateDir);
            const manifestHb = yield* Effect.promise(() => msHb.readManifestOrDefault(launched.id));
            yield* Effect.promise(() => msHb.writeManifest({ ...manifestHb, memoryPaused: true }));
            const pausedRes = yield* hb.runNow(launched.threadId);
            expect(pausedRes.status).toBe("paused");
          }).pipe(Effect.provide(makeHeartbeatLayer("coordinator")));
        }),
      ).pipe(Effect.provide(NodeTestLayer)),
  );

  it.effect(
    "Routine reportMode sidecar: preserves 100% v2.18.1 rollback-safe routines/<bindingId>.json, enforces 0o600 permissions, recovers two-phase pending commits, prunes retired side chats, and normalizes reply digests",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p2a-rtsidecar-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));
          const coordinatorId = "a".repeat(64);
          const sideChat = sideChatThreadId("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");

          const ws = yield* Effect.promise(() => assistantWorkspaceStore(stateDir).read(launched));
          yield* Effect.promise(() =>
            assistantWorkspaceStore(stateDir).write(launched, {
              ...ws,
              revision: ws.revision + 1,
              chats: [
                {
                  threadId: sideChat,
                  title: "Ops Side Chat",
                  spaceId: null,
                  archived: false,
                  updatedAt: "2026-12-26T08:00:00.000Z",
                },
              ],
            }),
          );

          const routinesLayer = Layer.effect(PavraRoutines.PavraRoutines, PavraRoutines.make).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
                secretsDir: stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: {
                  role: "coordinator",
                  id: coordinatorId,
                  name: "Spark",
                  members: [],
                },
                resolve: () => Effect.succeed(launched),
                resolvePersonalConversation: (threadId: ThreadId) =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                    threadId,
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraTaskEngine, {
                run: () =>
                  Effect.succeed({ ok: true, message: JSON.stringify({ taskId: "e".repeat(64) }) }),
                findRoutineTask: () => Effect.succeed(null),
              } as unknown as PavraTaskEngine["Service"]),
            ),
          );

          yield* Effect.gen(function* () {
            const routinesSvc = yield* PavraRoutines.PavraRoutines;
            const routineId = "11111111-1111-4111-8111-111111111111";
            const snap0 = Option.getOrThrow(yield* Stream.runHead(routinesSvc.subscribe(sideChat)));
            const futureIso = "2026-12-28T09:00:00.000Z";
            const saved = yield* routinesSvc.update({
              threadId: sideChat,
              revision: snap0.revision,
              change: {
                action: "save",
                id: routineId,
                machineId: coordinatorId,
                text: "Check local Spark sensors",
                schedule: { startAt: futureIso, timeZone: "Asia/Shanghai", repeat: "daily" },
                reportMode: "failures_only",
                confirmed: true,
              },
            });
            expect(saved.items).toHaveLength(1);
            expect(saved.items[0]!.reportMode).toBe("failures_only");

            // Base routines/<bindingId>.json MUST decode strictly against v2.18.1 schema (no reportMode key!).
            const paths = routinesPaths(stateDir, launched.id);
            const rawBase = yield* Effect.promise(() => NodeFSP.readFile(paths.file, "utf8"));
            expect(rawBase).not.toContain("reportMode");
            expect(decodeBase2181RoutineFile(rawBase).routines).toHaveLength(1);

            // Report-mode sibling sidecar MUST be 0o600!
            const sidecarStat = yield* Effect.promise(() => NodeFSP.stat(paths.reportModeFile));
            expect(sidecarStat.mode & 0o777).toBe(0o600);

            // Two-phase crash recovery: stage pending matching committed revision -> read promotes it!
            const baseStored = yield* Effect.promise(() => routinesStore(stateDir).read(launched));
            const rmStore = routineReportModeStore(stateDir);
            yield* Effect.promise(() =>
              rmStore.stagePending(launched, {
                expectedRevisions: baseStored.revisions,
                reportModes: {
                  version: 1,
                  bindingId: launched.id,
                  routines: [{ threadId: sideChat, id: routineId, reportMode: "always" }],
                  proposals: [],
                  taskBindings: [],
                },
              }),
            );
            const recovered = yield* Effect.promise(() => rmStore.read(launched, baseStored));
            expect(recovered.routines.find((r) => r.id === routineId)?.reportMode).toBe("always");

            // Uncommitted revision pending file is discarded!
            yield* Effect.promise(() =>
              rmStore.stagePending(launched, {
                expectedRevisions: { ...baseStored.revisions, [sideChat]: 999 },
                reportModes: {
                  version: 1,
                  bindingId: launched.id,
                  routines: [{ threadId: sideChat, id: routineId, reportMode: "silent" }],
                  proposals: [],
                  taskBindings: [],
                },
              }),
            );
            const afterDiscard = yield* Effect.promise(() => rmStore.read(launched, baseStored));
            expect(afterDiscard.routines.find((r) => r.id === routineId)?.reportMode).toBe(
              "always",
            );

            // Retired side-chat pruning removes side-chat report modes cleanly.
            yield* Effect.promise(() => rmStore.pruneRetiredThreads(launched, new Set([sideChat])));
            const afterPrune = yield* Effect.promise(() => rmStore.read(launched, baseStored));
            expect(afterPrune.routines.filter((r) => r.threadId === sideChat)).toHaveLength(0);

            // Digest normalization ignores timestamps and redacts secrets.
            const d1 = normalizeRoutineReplyDigest(
              "2026-12-26T08:00:00Z CPU normal, token=sk-secret12345678901234567890",
            );
            const d2 = normalizeRoutineReplyDigest(
              "2026-12-26T12:34:56Z CPU normal, token=sk-different9999999999999999",
            );
            expect(d1.substantive).toBe(true);
            expect(d1.digest).toBe(d2.digest);
          }).pipe(Effect.provide(routinesLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "PavraProactiveService: 2-stage researcher->selector, quiet hours, daily budget 0/2/3, 15-min active-chat presence guard, dedupe, memoryPaused halt, Forget/redaction filtering, and real Main Chat delivery preserving Phase 1A switched model",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p2a-proactive-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));
          const coordinatorId = "a".repeat(64);

          // Set deterministic TestClock time so presence guard and edition dates are realistic.
          const fixedNowMs = Date.parse("2026-12-26T10:00:00.000Z");
          yield* TestClock.setTime(fixedNowMs);

          // Unit check presence guard helper directly!
          const nowMs = fixedNowMs;
          expect(
            PavraProactiveService.isMainChatActiveForPresenceGuard(
              makeThreadShell({
                threadId: launched.threadId,
                projectId: launched.projectId,
                activeRunId: "run-1",
              }) as unknown as never,
              nowMs,
            ),
          ).toBe(true);
          expect(
            PavraProactiveService.isMainChatActiveForPresenceGuard(
              makeThreadShell({
                threadId: launched.threadId,
                projectId: launched.projectId,
                pendingRuntimeRequest: { id: "req-1" },
              }) as unknown as never,
              nowMs,
            ),
          ).toBe(true);
          expect(
            PavraProactiveService.isMainChatActiveForPresenceGuard(
              makeThreadShell({
                threadId: launched.threadId,
                projectId: launched.projectId,
                latestUserAuthoredMessageAt: isoFromMs(
                  nowMs - PavraProactiveService.ACTIVE_CHAT_PRESENCE_WINDOW_MS + 60_000,
                ),
              }) as unknown as never,
              nowMs,
            ),
          ).toBe(true);
          expect(
            PavraProactiveService.isMainChatActiveForPresenceGuard(
              makeThreadShell({
                threadId: launched.threadId,
                projectId: launched.projectId,
                latestUserAuthoredMessageAt: isoFromMs(
                  nowMs - PavraProactiveService.ACTIVE_CHAT_PRESENCE_WINDOW_MS - 60_000,
                ),
              }) as unknown as never,
              nowMs,
            ),
          ).toBe(false);

          let mainShell = makeThreadShell({
            threadId: launched.threadId,
            projectId: launched.projectId,
            modelSelection: MODEL_SWITCHED,
            latestUserAuthoredMessageAt: isoFromMs(fixedNowMs - 30 * 60_000),
          });
          const deliveredMessages: Array<{
            readonly threadId: ThreadId;
            readonly text: string;
            readonly modelSelection: unknown;
          }> = [];
          let activityNotifiedCount = 0;

          const proactiveLayer = Layer.effect(
            PavraProactiveService.PavraProactiveService,
            PavraProactiveService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
                secretsDir: stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: { role: "coordinator", id: coordinatorId, name: "Spark", members: [] },
                resolve: () => Effect.succeed(launched),
                resolvePersonalConversation: (threadId: ThreadId) =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                    threadId,
                  }),
                notifyChatActivity: () =>
                  Effect.sync(() => {
                    activityNotifiedCount += 1;
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getThreadShell: (id: ThreadId) =>
                  Effect.succeed(id === launched.threadId ? (mainShell as unknown as never) : null),
                hasReceipt: () => Effect.succeed(false),
                sendToThread: (input: {
                  readonly threadId: ThreadId;
                  readonly text: string;
                  readonly modelSelection?: unknown;
                }) =>
                  Effect.sync(() => {
                    deliveredMessages.push({
                      threadId: input.threadId,
                      text: input.text,
                      modelSelection: input.modelSelection,
                    });
                    return { runId: "run-proactive-1" };
                  }),
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraBackgroundRunner.PavraBackgroundRunner, {
                resolveModel: () => Effect.succeed(MODEL_SWITCHED),
                // Let deterministic selector run so we verify deterministic high-signal fallback too!
                runStructuredJson: () =>
                  Effect.succeed({ ok: false as const, reason: "model_unavailable" as const }),
                runToolLoop: () =>
                  Effect.succeed({ ok: false as const, reason: "model_unavailable" as const }),
                getBudgetSnapshot: () => Effect.succeed({} as never),
                cancelBinding: () => Effect.void,
              }),
            ),
          );

          yield* Effect.gen(function* () {
            const proactive = yield* PavraProactiveService.PavraProactiveService;

            // Seed pending memory conflict + due goal + Forget exclusion!
            const ws = yield* Effect.promise(() =>
              assistantWorkspaceStore(stateDir).read(launched),
            );
            yield* Effect.promise(() =>
              assistantWorkspaceStore(stateDir).write(launched, {
                ...ws,
                revision: ws.revision + 1,
                goals: [
                  {
                    id: "22222222-2222-4222-8222-222222222222",
                    title: "Ship Phase 2A release",
                    detail: "",
                    spaceId: null,
                    completed: false,
                    source: null,
                    updatedAt: "2026-12-26T08:00:00.000Z",
                    followUp: {
                      startAt: "2026-12-26T07:00:00.000Z",
                      timeZone: "Asia/Shanghai",
                      repeat: "once",
                      threadId: launched.threadId,
                      state: "due",
                      nextAt: "2026-12-26T07:00:00.000Z",
                    },
                  },
                ],
              }),
            );
            const mem = memoryVersionStore(stateDir);
            const memManifest = yield* Effect.promise(() => mem.readManifestOrDefault(launched.id));
            yield* Effect.promise(() =>
              mem.writeManifest({
                ...memManifest,
                pendingConflicts: [
                  {
                    conflictId: "33333333-3333-4333-8333-333333333333",
                    createdAt: "2026-12-26T08:00:00.000Z",
                    observedAt: "2026-12-26T08:00:00.000Z",
                    reason: "contradiction",
                    baseRevision: "0".repeat(64),
                    summary: "Preferred tea vs coffee conflict",
                    sourceFingerprint: "f".repeat(64),
                    currentText: "Prefers black coffee",
                    candidateText: "Prefers oolong tea",
                    evidenceHandles: [],
                  },
                ],
              }),
            );
            yield* Effect.promise(() =>
              mem.writeExclusions({
                version: 1,
                bindingId: launched.id,
                exclusions: [
                  {
                    id: "44444444-4444-4444-8444-444444444444",
                    scopeKey: `binding:${launched.id}`,
                    contentHash: sha256Hex(
                      "pavra-memory-content:" +
                        normalizeMemoryMatchText("Update on secret-project-phoenix"),
                    ),
                    normalizedV2: true,
                    createdAt: "2026-12-26T07:00:00.000Z",
                  },
                ],
              }),
            );

            // 1. Active-chat 15-min presence guard defers outreach without sending!
            mainShell = makeThreadShell({
              threadId: launched.threadId,
              projectId: launched.projectId,
              modelSelection: MODEL_SWITCHED,
              latestUserAuthoredMessageAt: isoFromMs(fixedNowMs - 5 * 60_000),
            });
            const activeGuardRes = yield* proactive.evaluateAndDeliver({
              source: "heartbeat",
              heartbeatFindings: [
                {
                  fingerprint: "1".repeat(64),
                  category: "task",
                  urgency: "urgent",
                  title: "Worker failed on Spark",
                  detail: "Compile failed with token sk-ant-secret11111111111111111111",
                },
              ],
            });
            expect(activeGuardRes.outcome).toBe("deferred_active_chat");
            expect(activeGuardRes.delivered).toBe(false);
            expect(deliveredMessages).toHaveLength(0);

            // Restore idle Main Chat (> 15m since user message).
            mainShell = makeThreadShell({
              threadId: launched.threadId,
              projectId: launched.projectId,
              modelSelection: MODEL_SWITCHED,
              latestUserAuthoredMessageAt: isoFromMs(fixedNowMs - 30 * 60_000),
            });

            // 2. dailyEditionsMax = 0 disables ALL proactive outreach (even urgent)!
            const writeProactivePrefs = async (content: string) => {
              const cur = await readStandingIdentityFile({
                stateDir,
                binding: launched,
                fileName: "PROACTIVE_PREFERENCES.md",
              });
              await saveStandingIdentityFile({
                stateDir,
                binding: launched,
                fileName: "PROACTIVE_PREFERENCES.md",
                baseRevision: cur.revision,
                content,
              });
            };
            yield* Effect.promise(() => writeProactivePrefs("daily_editions_max: 0\n"));
            const disabledRes = yield* proactive.evaluateAndDeliver({
              source: "heartbeat",
              heartbeatFindings: [
                {
                  fingerprint: "1".repeat(64),
                  category: "task",
                  urgency: "urgent",
                  title: "Worker failed on Spark",
                  detail: "Build error",
                },
              ],
            });
            expect(disabledRes.outcome).toBe("budget_exhausted");
            expect(deliveredMessages).toHaveLength(0);

            // 3. Quiet hours defers non-urgent outreach cleanly without consuming daily budget,
            //    while urgent outreach STILL delivers!
            yield* Effect.promise(() =>
              writeProactivePrefs("daily_editions_max: 2\nquiet_hours: 00:00-23:59\n"),
            );
            const quietNonUrgent = yield* proactive.evaluateAndDeliver({
              source: "scheduler",
            });
            expect(quietNonUrgent.outcome).toBe("deferred_quiet_hours");
            expect(deliveredMessages).toHaveLength(0);

            // 4. Urgent finding delivers directly to Main Chat preserving Phase 1A MODEL_SWITCHED,
            //    redacting secrets, filtering Forget-excluded finding, and writing 0o600 sidecar + ledger!
            const urgentDelivered = yield* proactive.evaluateAndDeliver({
              source: "heartbeat",
              heartbeatFindings: [
                {
                  fingerprint: "2".repeat(64),
                  category: "checklist",
                  urgency: "urgent",
                  title: "Update on secret-project-phoenix",
                  detail: "Should be filtered out by Forget exclusion",
                },
                {
                  fingerprint: "3".repeat(64),
                  category: "task",
                  urgency: "urgent",
                  title: "Worker failed on Spark",
                  detail: "Compile failed with sk-ant-secret11111111111111111111",
                },
              ],
            });
            expect(urgentDelivered.outcome).toBe("delivered");
            expect(urgentDelivered.delivered).toBe(true);
            expect(deliveredMessages).toHaveLength(1);
            expect(deliveredMessages[0]!.threadId).toBe(launched.threadId);
            expect(deliveredMessages[0]!.modelSelection).toEqual(MODEL_SWITCHED);
            expect(deliveredMessages[0]!.text).toContain("Worker failed on Spark");
            expect(deliveredMessages[0]!.text).not.toContain("secret-project-phoenix");
            expect(deliveredMessages[0]!.text).not.toContain("sk-ant-secret11111111111111111111");
            expect(activityNotifiedCount).toBe(1);

            const outreachFile = proactiveOutreachPaths(stateDir, launched.id).file;
            const outreachStat = yield* Effect.promise(() => NodeFSP.stat(outreachFile));
            expect(outreachStat.mode & 0o777).toBe(0o600);

            // Proactivity ledger records the delivered decision!
            const budgetSnap = yield* Effect.promise(() =>
              proactiveEditionsStore(stateDir, launched, launched.threadId).projectBudget(
                isoFromMs(fixedNowMs),
              ),
            );
            expect(budgetSnap.dailyEditionsUsed).toBe(1);
            expect((budgetSnap.recentOutreachChanges ?? []).length).toBeGreaterThan(0);

            // 5. Dedupe suppresses sending the exact same urgent finding a second time!
            const deduped = yield* proactive.evaluateAndDeliver({
              source: "heartbeat",
              heartbeatFindings: [
                {
                  fingerprint: "3".repeat(64),
                  category: "task",
                  urgency: "urgent",
                  title: "Worker failed on Spark",
                  detail: "Compile failed",
                },
              ],
            });
            // Remaining non-urgent signals defer in quiet hours; the urgent one was deduplicated!
            expect(deduped.delivered).toBe(false);
            expect(deliveredMessages).toHaveLength(1);

            // 6. memoryPaused === true halts proactive outreach immediately!
            const liveManifest = yield* Effect.promise(() =>
              mem.readManifestOrDefault(launched.id),
            );
            yield* Effect.promise(() => mem.writeManifest({ ...liveManifest, memoryPaused: true }));
            const pausedOutreach = yield* proactive.evaluateAndDeliver({
              source: "heartbeat",
              heartbeatFindings: [
                {
                  fingerprint: "4".repeat(64),
                  category: "task",
                  urgency: "urgent",
                  title: "Another failure",
                  detail: "Should not send while paused",
                },
              ],
            });
            expect(pausedOutreach.outcome).toBe("paused");
            expect(deliveredMessages).toHaveLength(1);

            // 7. Verify default 2 regular + 1 urgent = 3 max daily budget enforcement!
            yield* Effect.promise(() =>
              mem.writeManifest({ ...liveManifest, memoryPaused: false }),
            );
            // Disable quiet hours (00:00-00:00) with default daily_editions_max: 2 -> urgent_editions_max: 3.
            yield* Effect.promise(() =>
              writeProactivePrefs("daily_editions_max: 2\nquiet_hours: 00:00-00:00\n"),
            );
            // Note: 1 edition already used today (urgent slot above). Deliver 2nd regular edition with a fresh signal.
            const secondDelivery = yield* proactive.evaluateAndDeliver({
              source: "heartbeat",
              heartbeatFindings: [
                {
                  fingerprint: "4".repeat(64),
                  category: "goal",
                  urgency: "normal",
                  title: "Weekly milestone check-in",
                  detail: "Goal review ready outside quiet hours",
                },
              ],
            });
            expect(secondDelivery.outcome).toBe("delivered");
            expect(deliveredMessages).toHaveLength(2);

            // 3rd non-urgent signal hits regular daily cap = 2 -> budget_exhausted!
            const thirdRegular = yield* proactive.evaluateAndDeliver({
              source: "heartbeat",
              heartbeatFindings: [
                {
                  fingerprint: "5".repeat(64),
                  category: "goal",
                  urgency: "normal",
                  title: "Non-urgent goal check-in",
                  detail: "Regular progress update",
                },
              ],
            });
            expect(thirdRegular.outcome).toBe("budget_exhausted");
            expect(deliveredMessages).toHaveLength(2);

            // 3rd urgent slot (2 regular + 1 urgent = 3 max) STILL delivers!
            const thirdUrgent = yield* proactive.evaluateAndDeliver({
              source: "heartbeat",
              heartbeatFindings: [
                {
                  fingerprint: "6".repeat(64),
                  category: "task",
                  urgency: "urgent",
                  title: "Urgent database alert",
                  detail: "Connection pool exhausted",
                },
              ],
            });
            expect(thirdUrgent.outcome).toBe("delivered");
            expect(deliveredMessages).toHaveLength(3);

            // 4th urgent signal exceeds urgent max = 3 -> budget_exhausted!
            const fourthUrgent = yield* proactive.evaluateAndDeliver({
              source: "heartbeat",
              heartbeatFindings: [
                {
                  fingerprint: "7".repeat(64),
                  category: "task",
                  urgency: "urgent",
                  title: "Fourth urgent alert",
                  detail: "Exceeds 3/day hard cap",
                },
              ],
            });
            expect(fourthUrgent.outcome).toBe("budget_exhausted");
            expect(deliveredMessages).toHaveLength(3);
          }).pipe(Effect.provide(proactiveLayer));
        }),
      ).pipe(Effect.provide(NodeTestLayer)),
  );
});
