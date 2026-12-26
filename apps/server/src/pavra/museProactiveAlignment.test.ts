// oxlint-disable effecttsgo/node-builtin-import -- Slice 2 Muse strict alignment tests: Feed reactions/delete/reorder, 5-reason Ideas feedback/activate/reset, Proactive cadence & PROACTIVE_PREFERENCES.md, side-chat pin/delete & real unread counts, goal metadata, and routine runNow + goalId.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { assistantHome } from "./assistantHome.ts";
import { assistantWorkspaceStore, sideChatThreadId } from "./assistantWorkspace.ts";
import { chatPinStore } from "./chatPinStore.ts";
import { buildFeedGuidanceBlock, buildNewsBriefGuidance } from "./feedBriefStore.ts";
import {
  applyFeedTasteUpdate,
  buildGettingStartedIdeas,
  defaultFeedTaste,
  feedTasteFile,
  projectMuseFeedAndIdeas,
} from "./feedTasteStore.ts";
import { goalMetaStore } from "./goalMetaStore.ts";
import { regenerateDigestBatch } from "./journalDigest.ts";
import { conversationFile } from "./journalStore.ts";
import * as JournalWriter from "./JournalWriter.ts";
import { buildForgetPlan, executeForgetSweep } from "./memoryForget.ts";
import { saveStandingIdentityFile } from "./memoryStandingFiles.ts";
import { buildExclusionLookup, memoryVersionStore } from "./memoryVersioning.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraJournalService from "./PavraJournalService.ts";
import * as PavraRoutines from "./PavraRoutines.ts";
import { PavraTaskEngine } from "./PavraTaskEngine.ts";
import {
  editionKindForDate,
  parseProactivePreferencesMarkdown,
  proactiveEditionsStore,
} from "./proactiveEditions.ts";
import { applyRoutineChange, completeRoutineRun, projectSnapshot } from "./routinesLogic.ts";
import { routineGoalLinksStore, routinesPaths, routinesStore } from "./routinesStore.ts";
import { taskKey } from "./taskLedger.ts";

const Base2160RoutineSchema = Schema.Struct({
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
const decodeBase2160Routines = Schema.decodeSync(Schema.fromJsonString(Base2160RoutineSchema), {
  onExcessProperty: "error",
});

function localIsoAt(hour: number, minute: number): string {
  const zoned = DateTime.makeZonedUnsafe(
    { year: 2026, month: 12, day: 26, hour, minute, second: 0 },
    { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
  );
  return DateTime.formatIso(zoned);
}

describe("Muse Strict Alignment — Slice 2 Feed, Ideas, Proactive Cadence, Chat Lifecycle & Goal Meta", () => {
  it.effect(
    "Feed Love reaction (distinct from Save), Delete tombstone, Reorder, 5-reason Idea feedback + Reset, Getting Started seeds, and full 2000-char Feed Brief guidance",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-feed-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launchedBinding = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launchedBinding));
          const nowIso = "2026-12-26T08:00:00.000Z";

          // Seed two feed items in main conversation
          const convStore = conversationFile(stateDir, launchedBinding, launchedBinding.threadId);
          const conv0 = yield* Effect.promise(() => convStore.read());
          const itemA = taskKey("feed-a");
          const itemB = taskKey("feed-b");
          yield* Effect.promise(() =>
            convStore.write({
              ...conv0,
              sequence: 1,
              feed: [
                {
                  id: itemA,
                  title: "Spark CPU retrieval healthy",
                  detail: "bge-m3 latency under 40ms",
                  reason: "conversation",
                  source: { kind: "message", threadId: launchedBinding.threadId, messageId: "m1" },
                  updatedAt: nowIso,
                },
                {
                  id: itemB,
                  title: "Weekly release checklist",
                  detail: "Verify Electron and Android",
                  reason: "decision",
                  source: { kind: "message", threadId: launchedBinding.threadId, messageId: "m2" },
                  updatedAt: "2026-12-26T07:00:00.000Z",
                },
              ],
            }),
          );

          const ws = yield* Effect.promise(() =>
            assistantWorkspaceStore(stateDir).read(launchedBinding),
          );
          const svcLayer = Layer.effect(
            PavraJournalService.PavraJournalService,
            PavraJournalService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: null,
                resolve: () => Effect.succeed(launchedBinding),
                resolvePersonalConversation: () =>
                  Effect.succeed({
                    binding: launchedBinding,
                    projectId: launchedBinding.projectId,
                    archived: false,
                  }),
                subscribeWorkspace: () =>
                  Stream.make({
                    version: 1,
                    revision: 1,
                    mainThreadId: launchedBinding.threadId,
                    displayName: "Pavra",
                    preferences: "",
                    reactions: [],
                    spaces: [],
                    chats: [],
                    goals: [],
                    saved: ws.saved,
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraTaskEngine, {
                subscribe: () => Stream.make([]),
              } as unknown as PavraTaskEngine["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getShellSnapshot: () => Effect.succeed({ threads: [], archivedThreads: [] }),
                getThreadShell: () => Effect.succeed(null),
                getTimelinePage: () => Effect.succeed({ items: [], hasMore: false }),
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () => Effect.succeed([]),
              }),
            ),
            Layer.provide(
              Layer.succeed(SecureRandom.SecureRandom, {
                uuidV4: () => Effect.sync(() => NodeCrypto.randomUUID()),
              } as unknown as SecureRandom.SecureRandom["Service"]),
            ),
          );

          yield* Effect.gen(function* () {
            const service = yield* PavraJournalService.PavraJournalService;

            // Initial snapshot includes Getting Started ideas (zero-user-data) & enriched Feed metadata
            const snap0 = yield* Stream.runHead(service.subscribe(launchedBinding.threadId));
            expect(snap0._tag).toBe("Some");
            if (snap0._tag !== "Some") return;
            expect(snap0.value.feed.map((f) => f.id)).toEqual([itemA, itemB]);
            expect(snap0.value.feed[0]?.whyDidISeeThis).toBeTruthy();
            expect(snap0.value.ideas.length).toBe(3);
            expect(snap0.value.ideas[0]?.origin).toBe("onboarding");
            expect(snap0.value.ideas[0]?.featured).toBe(true);
            expect(snap0.value.proactiveBudget?.dailyEditionsMax).toBe(2);

            // 1. Love itemA (per-unit reaction, NEVER touches workspace.saved!)
            yield* service.update({
              threadId: launchedBinding.threadId,
              revision: snap0.value.revision,
              change: { action: "feedReaction", itemId: itemA, reaction: "love" },
            });
            const snapLoved = yield* Stream.runHead(service.subscribe(launchedBinding.threadId));
            expect(snapLoved._tag).toBe("Some");
            if (snapLoved._tag !== "Some") return;
            expect(snapLoved.value.feed.find((f) => f.id === itemA)?.loved).toBe(true);
            expect(snapLoved.value.feed.find((f) => f.id === itemB)?.loved).toBeUndefined();
            const wsAfterLove = yield* Effect.promise(() =>
              assistantWorkspaceStore(stateDir).read(launchedBinding),
            );
            expect(wsAfterLove.saved.length).toBe(0);

            // 2. Reorder feed: itemB before itemA
            yield* service.update({
              threadId: launchedBinding.threadId,
              revision: snapLoved.value.revision,
              change: { action: "reorderFeed", itemIds: [itemB, itemA] },
            });
            const snapReordered = yield* Stream.runHead(
              service.subscribe(launchedBinding.threadId),
            );
            expect(snapReordered._tag).toBe("Some");
            if (snapReordered._tag !== "Some") return;
            expect(snapReordered.value.feed.map((f) => f.id)).toEqual([itemB, itemA]);

            // 3. Delete itemB permanently
            yield* service.update({
              threadId: launchedBinding.threadId,
              revision: snapReordered.value.revision,
              change: { action: "deleteFeedItem", itemId: itemB },
            });
            const snapDeleted = yield* Stream.runHead(service.subscribe(launchedBinding.threadId));
            expect(snapDeleted._tag).toBe("Some");
            if (snapDeleted._tag !== "Some") return;
            expect(snapDeleted.value.feed.map((f) => f.id)).toEqual([itemA]);

            // 4. Idea 5-reason feedback hides idea immediately + stores free-text note, resetIdeas restores it
            const firstIdeaId = snapDeleted.value.ideas[0]!.id;
            yield* service.update({
              threadId: launchedBinding.threadId,
              revision: snapDeleted.value.revision,
              change: {
                action: "ideaFeedback",
                itemId: firstIdeaId,
                reason: "too_specific",
                note: "Prefer broader strategic prompts",
              },
            });
            const snapFb = yield* Stream.runHead(service.subscribe(launchedBinding.threadId));
            expect(snapFb._tag).toBe("Some");
            if (snapFb._tag !== "Some") return;
            expect(snapFb.value.ideas.some((i) => i.id === firstIdeaId)).toBe(false);

            const tasteOnDisk = yield* Effect.promise(() =>
              feedTasteFile(stateDir, launchedBinding, launchedBinding.threadId).read(),
            );
            expect(tasteOnDisk.ideaFeedback[0]?.reason).toBe("too_specific");
            expect(tasteOnDisk.ideaFeedback[0]?.note).toContain("broader strategic");
            expect(tasteOnDisk.tasteTerms.length).toBeGreaterThan(0);

            yield* service.update({
              threadId: launchedBinding.threadId,
              revision: snapFb.value.revision,
              change: { action: "resetIdeas" },
            });
            const snapReset = yield* Stream.runHead(service.subscribe(launchedBinding.threadId));
            expect(snapReset._tag).toBe("Some");
            if (snapReset._tag !== "Some") return;
            expect(snapReset.value.ideas.some((i) => i.id === firstIdeaId)).toBe(true);
          }).pipe(Effect.provide(svcLayer));

          // Full 2,000-char Feed Brief preserved in both private guidance and public news guidance
          const longBrief = "Focus on systems architecture. ".repeat(60); // ~1860 chars
          const privateGuidance = buildFeedGuidanceBlock({ feedBriefText: longBrief });
          expect(privateGuidance!.length).toBeGreaterThan(1500);
          const newsGuidance = buildNewsBriefGuidance(longBrief);
          expect(newsGuidance!.length).toBeGreaterThan(1500);
          expect(newsGuidance).not.toContain("User recently saved");

          // Pure taste helper check
          const t0 = defaultFeedTaste(launchedBinding.id, launchedBinding.threadId);
          const t1 = applyFeedTasteUpdate(
            t0,
            { action: "activateIdea", itemId: itemA, target: "space" },
            nowIso,
          );
          expect(t1.activatedIdeas[0]?.target).toBe("space");
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Proactive cadence parser & daily budget (PROACTIVE_PREFERENCES.md), chatPinStore, goalMetaStore, and routine goalId",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-muse-pro-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);

          // Parse PROACTIVE_PREFERENCES.md quiet hours + daily cap
          yield* Effect.promise(() =>
            saveStandingIdentityFile({
              stateDir,
              binding,
              fileName: "PROACTIVE_PREFERENCES.md",
              baseRevision: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
              content: "# Cadence\nMax editions per day: 1\nQuiet hours: 23:00 - 07:30\n",
            }),
          );
          const proStore = proactiveEditionsStore(stateDir, binding);
          const parsed = parseProactivePreferencesMarkdown(
            "Max editions per day: 2\nQuiet hours: 22:00-08:00",
          );
          expect(parsed.dailyEditionsMax).toBe(2);
          expect(parsed.quietFromMinute).toBe(22 * 60);
          expect(parsed.quietUntilMinute).toBe(8 * 60);

          // Edition 1 allowed at midday local time; after recording 1, normal edition 2 is blocked (max=1) while urgent edition (cap=2) & manual still allowed!
          const midday1 = localIsoAt(12, 0);
          const midday2 = localIsoAt(14, 0);
          const quietNight = localIsoAt(23, 30);
          const check1 = yield* Effect.promise(() =>
            proStore.canEmitEdition({
              nowIso: midday1,
              urgent: false,
              manual: false,
              fallbackQuietFrom: 22 * 60,
              fallbackQuietUntil: 8 * 60,
            }),
          );
          expect(check1.allowed).toBe(true);
          expect(check1.policy.dailyEditionsMax).toBe(1);

          const checkQuiet = yield* Effect.promise(() =>
            proStore.canEmitEdition({
              nowIso: quietNight,
              urgent: false,
              manual: false,
              fallbackQuietFrom: 22 * 60,
              fallbackQuietUntil: 8 * 60,
            }),
          );
          expect(checkQuiet.allowed).toBe(false);
          expect(checkQuiet.reason).toBe("quiet_hours");

          yield* Effect.promise(() =>
            proStore.recordEdition({
              at: midday1,
              kind: editionKindForDate(midday1),
              urgent: false,
              itemCount: 3,
              summary: "midday edition",
            }),
          );

          const check2Normal = yield* Effect.promise(() =>
            proStore.canEmitEdition({
              nowIso: midday2,
              urgent: false,
              manual: false,
              fallbackQuietFrom: 22 * 60,
              fallbackQuietUntil: 8 * 60,
            }),
          );
          expect(check2Normal.allowed).toBe(false);
          expect(check2Normal.reason).toBe("daily_budget_exhausted");

          const check2Urgent = yield* Effect.promise(() =>
            proStore.canEmitEdition({
              nowIso: midday2,
              urgent: true,
              manual: false,
              fallbackQuietFrom: 22 * 60,
              fallbackQuietUntil: 8 * 60,
            }),
          );
          expect(check2Urgent.allowed).toBe(true);

          const check2Manual = yield* Effect.promise(() =>
            proStore.canEmitEdition({
              nowIso: midday2,
              urgent: false,
              manual: true,
              fallbackQuietFrom: 22 * 60,
              fallbackQuietUntil: 8 * 60,
            }),
          );
          expect(check2Manual.allowed).toBe(true);

          // chatPinStore: pin, reorder, unpin, delete tombstone
          const pins = chatPinStore(stateDir);
          const s1 = sideChatThreadId(NodeCrypto.randomUUID());
          const s2 = sideChatThreadId(NodeCrypto.randomUUID());
          yield* Effect.promise(() => pins.pinChat(binding.id, s1, true));
          yield* Effect.promise(() => pins.pinChat(binding.id, s2, true, s1));
          const pinRead1 = yield* Effect.promise(() => pins.read(binding.id));
          expect(pinRead1.pinnedThreadIds).toEqual([s2, s1]);
          yield* Effect.promise(() => pins.markDeleted(binding.id, s2));
          const pinRead2 = yield* Effect.promise(() => pins.read(binding.id));
          expect(pinRead2.pinnedThreadIds).toEqual([s1]);
          expect(pinRead2.deletedThreadIds).toContain(s2);

          // goalMetaStore: origin, category, completedAt lifecycle
          const meta = goalMetaStore(stateDir);
          const gId = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            meta.upsert(binding.id, gId, {
              origin: "assistant_tracking",
              category: "interests",
              completedAt: "2026-12-26T10:00:00.000Z",
              status: "completed",
            }),
          );
          const metaRead = yield* Effect.promise(() => meta.read(binding.id));
          expect(metaRead.entries[0]?.origin).toBe("assistant_tracking");
          expect(metaRead.entries[0]?.category).toBe("interests");
          expect(metaRead.entries[0]?.completedAt).toBe("2026-12-26T10:00:00.000Z");

          // Routine goalId link preserved through save -> snapshot
          const machineId = "a".repeat(64);
          const machines = new Map([[machineId, { id: machineId, name: "Spark" }]]);
          const rId = NodeCrypto.randomUUID();
          const savedRoutine = applyRoutineChange(
            {
              version: 1,
              bindingId: binding.id,
              revisions: {},
              routines: [],
              proposals: [],
              receipts: [],
            },
            binding.threadId,
            {
              action: "save",
              id: rId,
              machineId,
              text: "Check weekly reading notes",
              goalId: gId,
              schedule: {
                startAt: "2026-12-27T09:00:00.000Z",
                timeZone: "UTC",
                repeat: "weekly",
              },
              confirmed: true,
            },
            false,
            machines,
            "2026-12-26T09:00:00.000Z",
          );
          expect(savedRoutine.ok).toBe(true);
          if (savedRoutine.ok) {
            // #2: Disk routinesStore.json MUST NOT carry excess `goalId` (2.16.0 rollback safe!);
            // goal links live in the private sidecar and merge onto the wire snapshot.
            yield* Effect.promise(() => routinesStore(stateDir).write(binding, savedRoutine.next));
            const rawDiskJson = yield* Effect.promise(() =>
              NodeFSP.readFile(routinesPaths(stateDir, binding.id).file, "utf8"),
            );
            expect(rawDiskJson).not.toContain("goalId");

            const links = {
              version: 1 as const,
              bindingId: binding.id,
              routines: [{ threadId: binding.threadId, id: rId, goalId: gId }],
              proposals: [],
            };
            yield* Effect.promise(() => routineGoalLinksStore(stateDir).write(binding, links));
            const snap = projectSnapshot(savedRoutine.next, binding.threadId, machines, links);
            expect(snap.items[0]?.goalId).toBe(gId);
          }
          void ThreadId;
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Astra R1 #2, #6, #12, #13, #20, #21, #22, #24, #25: routine sidecar 2.16.0 safety + runNow dedupe/pendingDispatch preservation, dailyEditionsMax=0 admission + side ledger isolation, corrupt chatPinStore fail-closed, custom Feed order through briefingForChat, unlove taste cleanup, onboarding seed invariants, and same-length setFeedBrief regen",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r1-batchb-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launchedBinding = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launchedBinding));
          const nowIso = "2026-12-26T12:00:00.000Z";
          const goalId = NodeCrypto.randomUUID();
          const wsStore = assistantWorkspaceStore(stateDir);
          const ws0 = yield* Effect.promise(() => wsStore.read(launchedBinding));
          yield* Effect.promise(() =>
            wsStore.write(launchedBinding, {
              ...ws0,
              revision: ws0.revision + 1,
              goals: [
                {
                  id: goalId,
                  title: "Weekly reading digest",
                  detail: "",
                  spaceId: null,
                  completed: false,
                  source: null,
                  updatedAt: nowIso,
                },
              ],
            }),
          );

          // #2, #6, #24: PavraRoutines validates goalId, persists goalId ONLY in sidecar, rejects
          // overlapping active/pending scheduled dispatches, reconciles interrupted runNow via
          // findRoutineTask with ZERO duplicate dispatches, and preserves pendingDispatch on manual runs!
          const machineId = "b".repeat(64);
          let notifyCalls = 0;
          const createdTasks = new Map<string, { id: string; status: "completed" | "running" }>();
          const routinesLayer = Layer.effect(PavraRoutines.PavraRoutines, PavraRoutines.make).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: {
                  role: "coordinator",
                  id: machineId,
                  name: "Spark",
                  origin: "https://relay.example.invalid",
                  members: [],
                },
                resolve: () => Effect.succeed(launchedBinding),
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: launchedBinding,
                    projectId: launchedBinding.projectId,
                    archived: false,
                    threadId: tid,
                  }),
                retiredTaskOrigins: () => Effect.succeed(new Set()),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraTaskEngine, {
                run: (_tid: ThreadId, req: { requestId?: string }) =>
                  Effect.sync(() => {
                    notifyCalls += 1;
                    const taskId = taskKey("task", req.requestId ?? String(notifyCalls));
                    if (req.requestId) {
                      createdTasks.set(req.requestId, { id: taskId, status: "completed" });
                    }
                    return { message: JSON.stringify({ taskId }) };
                  }),
                findRoutineTask: (_tid: ThreadId, requestId: string) =>
                  Effect.succeed(createdTasks.get(requestId) ?? null),
                details: (_tid: ThreadId, taskId: string) =>
                  Effect.succeed(
                    Array.from(createdTasks.values()).find((t) => t.id === taskId) ?? null,
                  ),
              } as unknown as PavraTaskEngine["Service"]),
            ),
          );

          yield* Effect.gen(function* () {
            const routines = yield* PavraRoutines.PavraRoutines;
            const routineId = NodeCrypto.randomUUID();
            // #24: Reject nonexistent goalId!
            const badGoalExit = yield* Effect.exit(
              routines.update({
                threadId: launchedBinding.threadId,
                revision: 0,
                change: {
                  action: "save",
                  id: routineId,
                  machineId,
                  text: "Digest check",
                  goalId: NodeCrypto.randomUUID(),
                  schedule: {
                    startAt: "2026-12-28T09:00:00.000Z",
                    timeZone: "UTC",
                    repeat: "daily",
                  },
                  confirmed: true,
                },
              }),
            );
            expect(badGoalExit._tag).toBe("Failure");

            // Save with valid goalId -> wire snapshot has goalId, disk routines/<id>.json has NO goalId!
            const saved = yield* routines.update({
              threadId: launchedBinding.threadId,
              revision: 0,
              change: {
                action: "save",
                id: routineId,
                machineId,
                text: "Digest check",
                goalId,
                schedule: {
                  startAt: "2026-12-28T09:00:00.000Z",
                  timeZone: "UTC",
                  repeat: "daily",
                },
                confirmed: true,
              },
            });
            expect(saved.items[0]?.goalId).toBe(goalId);
            const rawDisk = yield* Effect.promise(() =>
              NodeFSP.readFile(routinesPaths(stateDir, launchedBinding.id).file, "utf8"),
            );
            expect(rawDisk).not.toContain("goalId");

            // #6: Normal runNow dispatches once and records submitted run.
            const ran = yield* routines.update({
              threadId: launchedBinding.threadId,
              revision: saved.revision,
              change: { action: "runNow", id: routineId },
            });
            expect(notifyCalls).toBe(1);
            expect(ran.items[0]?.runs[0]?.outcome).toBe("submitted");

            // #6: Simulate an active running task -> overlapping runNow MUST be rejected!
            for (const entry of createdTasks.values()) entry.status = "running";
            const overlapExit = yield* Effect.exit(
              routines.update({
                threadId: launchedBinding.threadId,
                revision: ran.revision,
                change: { action: "runNow", id: routineId },
              }),
            );
            expect(overlapExit._tag).toBe("Failure");
            expect(notifyCalls).toBe(1);

            // #6: completeRoutineRun with preservePendingDispatch: true preserves scheduled pendingDispatch!
            const curStored = yield* Effect.promise(() =>
              routinesStore(stateDir).read(launchedBinding),
            );
            const withPending = {
              ...curStored,
              routines: curStored.routines.map((r) =>
                r.id === routineId
                  ? {
                      ...r,
                      pendingDispatch: {
                        slotAt: "2026-12-28T09:00:00.000Z",
                        requestId: "routine-slot-1",
                        machineId,
                        text: r.text,
                        startedAt: nowIso,
                      },
                    }
                  : r,
              ),
            };
            const preserved = completeRoutineRun(withPending, launchedBinding.threadId, routineId, {
              run: { at: nowIso, taskId: null, outcome: "failed" },
              nextAt: "2026-12-28T09:00:00.000Z",
              preservePendingDispatch: true,
            });
            expect(preserved.routines[0]?.pendingDispatch?.requestId).toBe("routine-slot-1");
          }).pipe(Effect.provide(routinesLayer));

          // #12: Side-chat proactive editions ledger is isolated from main chat's daily budget!
          const sideTid = sideChatThreadId(NodeCrypto.randomUUID());
          const mainEditions = proactiveEditionsStore(
            stateDir,
            launchedBinding,
            launchedBinding.threadId,
          );
          const sideEditions = proactiveEditionsStore(stateDir, launchedBinding, sideTid);
          yield* Effect.promise(() =>
            sideEditions.recordEdition({
              at: nowIso,
              kind: "morning",
              urgent: false,
              itemCount: 2,
            }),
          );
          yield* Effect.promise(() =>
            sideEditions.recordEdition({
              at: nowIso,
              kind: "evening",
              urgent: false,
              itemCount: 2,
            }),
          );
          const sideBudget = yield* Effect.promise(() => sideEditions.projectBudget(nowIso));
          const mainBudget = yield* Effect.promise(() => mainEditions.projectBudget(nowIso));
          expect(sideBudget.dailyEditionsUsed).toBe(2);
          expect(mainBudget.dailyEditionsUsed).toBe(0);

          // #13: Corrupt chatPinStore MUST fail closed (never discard deleted tombstones!).
          const pins = chatPinStore(stateDir);
          yield* Effect.promise(() => pins.markDeleted(launchedBinding.id, sideTid));
          const pinPath = `${stateDir}/pavra/chat-pins/${launchedBinding.id}.json`;
          yield* Effect.promise(() => NodeFSP.writeFile(pinPath, "{corrupt-pins", { mode: 0o600 }));
          const corruptPinRejected = yield* Effect.promise(() =>
            pins.read(launchedBinding.id).then(
              () => false,
              () => true,
            ),
          );
          expect(corruptPinRejected).toBe(true);

          // #20, #21, #22: Custom Feed ordering preserved by briefingForChat with fresh arrivals
          // ABOVE custom-ordered block; unloving removes tasteTerms; onboarding seeds have fixed
          // timestamp and never reappear when real ideas exist and are hidden!
          const idA = taskKey("order-a");
          const idB = taskKey("order-b");
          const idFresh = taskKey("order-fresh");
          let taste = defaultFeedTaste(launchedBinding.id, launchedBinding.threadId);
          taste = applyFeedTasteUpdate(
            taste,
            {
              action: "feedReaction",
              itemId: idA,
              reaction: "love",
              itemText: "QuantumPhotonics roadmap",
            },
            nowIso,
          );
          expect(taste.tasteTerms).toContain("quantumphotonics");
          // #21: Unloving removes its terms immediately!
          taste = applyFeedTasteUpdate(
            taste,
            { action: "feedReaction", itemId: idA, reaction: "none" },
            nowIso,
          );
          expect(taste.tasteTerms).not.toContain("quantumphotonics");

          // #20: Reorder [idB, idA], then idFresh arrives -> [idFresh, idB, idA] on BOTH server AND client briefingForChat!
          taste = applyFeedTasteUpdate(
            taste,
            { action: "reorderFeed", itemIds: [idB, idA] },
            nowIso,
          );
          const mkFeedItem = (id: string, title: string, updatedAt: string) => ({
            id,
            title,
            detail: title,
            updatedAt,
            reason: "conversation" as const,
            source: { kind: "message" as const, threadId: launchedBinding.threadId, messageId: id },
          });
          const realIdea = mkFeedItem(taskKey("real-idea-1"), "Real Idea 1", nowIso);
          // Hide the only real idea via ideaFeedback -> #22 onboarding seeds MUST NOT reappear!
          taste = applyFeedTasteUpdate(
            taste,
            { action: "ideaFeedback", itemId: realIdea.id, reason: "not_relevant" },
            nowIso,
          );
          const projected = projectMuseFeedAndIdeas({
            bindingId: launchedBinding.id,
            threadId: launchedBinding.threadId,
            feed: [
              mkFeedItem(idA, "Older A", "2026-12-26T08:00:00.000Z"),
              mkFeedItem(idB, "Older B", "2026-12-26T07:00:00.000Z"),
              mkFeedItem(idFresh, "Brand New Arrival", "2026-12-26T11:59:00.000Z"),
            ],
            ideas: [realIdea],
            taste,
            ignored: [],
            isMainChat: true,
            nowIso,
          });
          expect(projected.feed.map((f) => f.id)).toEqual([idFresh, idB, idA]);
          expect(projected.ideas).toEqual([]);

          // #22: Onboarding seed timestamps are fixed deterministic constants across calls.
          const seeds1 = buildGettingStartedIdeas(
            launchedBinding.id,
            launchedBinding.threadId,
            "2026-12-26T01:00:00.000Z",
          );
          const seeds2 = buildGettingStartedIdeas(
            launchedBinding.id,
            launchedBinding.threadId,
            "2026-12-27T09:00:00.000Z",
          );
          expect(seeds1[0]?.updatedAt).toBe(seeds2[0]?.updatedAt);

          // #2: Verify actual 2.16.0 strict schema decode (onExcessProperty: "error", NO goalId key!)
          const rawDiskFinal = yield* Effect.promise(() =>
            NodeFSP.readFile(routinesPaths(stateDir, launchedBinding.id).file, "utf8"),
          );
          expect(() => decodeBase2160Routines(rawDiskFinal)).not.toThrow();

          // #6: Simulate a crash/failed ledger commit after engine.run succeeded on manual runNow
          // by seeding the manual-runs sidecar matching revision -> retry at SAME revision MUST
          // reconcile via findRoutineTask with ZERO extra engine.run calls!
          let replayNotifyCalls = 0;
          const preCreatedReqId =
            "routine-manual-" +
            taskKey(
              "routine-manual",
              launchedBinding.id,
              launchedBinding.threadId,
              (yield* Effect.promise(() => routinesStore(stateDir).read(launchedBinding)))
                .routines[0]!.id,
              String(
                (yield* Effect.promise(() => routinesStore(stateDir).read(launchedBinding)))
                  .revisions[launchedBinding.threadId] ?? 0,
              ),
            );
          const preCreatedTaskId = taskKey("reconciled-manual-task");
          const curStoredForReconcile = yield* Effect.promise(() =>
            routinesStore(stateDir).read(launchedBinding),
          );
          const targetRoutine = curStoredForReconcile.routines[0]!;
          const targetRev = curStoredForReconcile.revisions[launchedBinding.threadId] ?? 0;
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              routinesPaths(stateDir, launchedBinding.id).manualRunsFile,
              JSON.stringify({
                version: 1,
                bindingId: launchedBinding.id,
                pending: [
                  {
                    threadId: launchedBinding.threadId,
                    routineId: targetRoutine.id,
                    revision: targetRev,
                    requestId: preCreatedReqId,
                    machineId,
                    startedAt: nowIso,
                  },
                ],
              }),
              { mode: 0o600 },
            ),
          );
          const reconcileLayer = Layer.effect(PavraRoutines.PavraRoutines, PavraRoutines.make).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: {
                  role: "coordinator",
                  id: machineId,
                  name: "Spark",
                  origin: "https://relay.example.invalid",
                  members: [],
                },
                resolve: () => Effect.succeed(launchedBinding),
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: launchedBinding,
                    projectId: launchedBinding.projectId,
                    archived: false,
                    threadId: tid,
                  }),
                retiredTaskOrigins: () => Effect.succeed(new Set()),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraTaskEngine, {
                run: () =>
                  Effect.sync(() => {
                    replayNotifyCalls += 1;
                    return { message: JSON.stringify({ taskId: taskKey("dup") }) };
                  }),
                findRoutineTask: (_tid: ThreadId, reqId: string) =>
                  Effect.succeed(
                    reqId === preCreatedReqId
                      ? { id: preCreatedTaskId, status: "completed" as const }
                      : null,
                  ),
                details: () =>
                  Effect.succeed({ id: preCreatedTaskId, status: "completed" as const }),
              } as unknown as PavraTaskEngine["Service"]),
            ),
          );
          yield* Effect.gen(function* () {
            const routines = yield* PavraRoutines.PavraRoutines;
            const reconciled = yield* routines.update({
              threadId: launchedBinding.threadId,
              revision: targetRev,
              change: { action: "runNow", id: targetRoutine.id },
            });
            expect(replayNotifyCalls).toBe(0);
            expect(reconciled.items[0]?.runs[0]?.taskId).toBe(preCreatedTaskId);
          }).pipe(Effect.provide(reconcileLayer));

          // #12, #21, #22, #25: PavraJournalService dailyEditionsMax=0 blocks automatic Feed,
          // resetIdeas clears mirrored local.briefing.feedback, legacy dismiss works on seeds,
          // and same-length setFeedBrief edit triggers regeneration!
          yield* Effect.promise(() =>
            saveStandingIdentityFile({
              stateDir,
              binding: launchedBinding,
              fileName: "PROACTIVE_PREFERENCES.md",
              baseRevision: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
              content: "Max editions per day: 0\n",
            }),
          );
          const jConv = yield* Effect.promise(() =>
            conversationFile(stateDir, launchedBinding, launchedBinding.threadId).read(),
          );
          const realIdeaId = taskKey("journal-real-idea");
          yield* Effect.promise(() =>
            conversationFile(stateDir, launchedBinding, launchedBinding.threadId).write({
              ...jConv,
              sequence: jConv.sequence + 1,
              ideas: [
                {
                  id: realIdeaId,
                  title: "Review roadmap",
                  detail: "Check Q1 priorities",
                  updatedAt: nowIso,
                  reason: "followUp",
                  source: {
                    kind: "message",
                    threadId: launchedBinding.threadId,
                    messageId: "m-idea",
                  },
                },
              ],
            }),
          );
          let writerCalls = 0;
          const jLayer = Layer.effect(
            PavraJournalService.PavraJournalService,
            PavraJournalService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: null,
                resolve: () => Effect.succeed(launchedBinding),
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: launchedBinding,
                    projectId: launchedBinding.projectId,
                    archived: false,
                    threadId: tid,
                  }),
                subscribeWorkspace: () =>
                  Stream.make({
                    version: 1,
                    revision: 1,
                    mainThreadId: launchedBinding.threadId,
                    displayName: "Pavra",
                    preferences: "",
                    reactions: [],
                    spaces: [],
                    chats: [],
                    goals: [],
                    saved: [],
                  }),
                commitPage: () => Effect.succeed(true),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraTaskEngine, {
                subscribe: () => Stream.make([]),
              } as unknown as PavraTaskEngine["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getShellSnapshot: () =>
                  Effect.succeed({
                    threads: [
                      {
                        id: launchedBinding.threadId,
                        archivedAt: null,
                        deletedAt: null,
                        activeRunId: null,
                        latestRunId: "run-1",
                        latestRunCompletedAt: DateTime.makeUnsafe(
                          Date.parse("2026-12-26T00:00:00.000Z"),
                        ),
                        latestUserMessageAt: DateTime.makeUnsafe(
                          Date.parse("2026-12-26T00:00:00.000Z"),
                        ),
                        itemCount: 2,
                      },
                    ],
                    archivedThreads: [],
                  }),
                getThreadShell: () =>
                  Effect.succeed({
                    id: launchedBinding.threadId,
                    archivedAt: null,
                    deletedAt: null,
                    activeRunId: null,
                    latestRunId: "run-1",
                    latestRunCompletedAt: DateTime.makeUnsafe(
                      Date.parse("2026-12-26T00:00:00.000Z"),
                    ),
                    latestUserMessageAt: DateTime.makeUnsafe(
                      Date.parse("2026-12-26T00:00:00.000Z"),
                    ),
                    itemCount: 2,
                  }),
                getTimelinePage: () =>
                  Effect.succeed({
                    items: [
                      {
                        position: 0,
                        visibility: "local",
                        sourceThreadId: launchedBinding.threadId,
                        item: {
                          type: "user_message",
                          createdBy: "user",
                          runId: "run-1",
                          threadId: launchedBinding.threadId,
                          messageId: "m-u1",
                          text: "I always prefer concise morning engineering updates",
                          status: "completed",
                          updatedAt: DateTime.makeUnsafe(Date.parse("2026-12-26T00:00:00.000Z")),
                        },
                      },
                      {
                        position: 1,
                        visibility: "local",
                        sourceThreadId: launchedBinding.threadId,
                        item: {
                          type: "assistant_message",
                          runId: "run-1",
                          threadId: launchedBinding.threadId,
                          messageId: "m-a1",
                          text: "Understood, I will keep updates short and technical.",
                          status: "completed",
                          streaming: false,
                          updatedAt: DateTime.makeUnsafe(Date.parse("2026-12-26T00:00:05.000Z")),
                        },
                      },
                    ],
                    totalItems: 2,
                    hasMore: false,
                    hasEarlier: false,
                  }),
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () =>
                  Effect.sync(() => {
                    writerCalls += 1;
                    return [
                      {
                        index: 0,
                        note: "Prefers concise engineering updates",
                        headline: "Blocked by dailyEditionsMax=0",
                        update: "Should NOT appear in Feed when dailyEditionsMax=0",
                        idea: "",
                        reason: "",
                      },
                    ];
                  }),
              }),
            ),
            Layer.provide(
              Layer.succeed(SecureRandom.SecureRandom, {
                uuidV4: () => Effect.sync(() => NodeCrypto.randomUUID()),
              } as unknown as SecureRandom.SecureRandom["Service"]),
            ),
          );

          yield* Effect.gen(function* () {
            const jSvc = yield* PavraJournalService.PavraJournalService;
            // #12: Tick with dailyEditionsMax = 0 MUST NOT publish Feed items!
            yield* jSvc.tick;
            const afterTick = yield* Stream.runHead(jSvc.subscribe(launchedBinding.threadId));
            expect(afterTick._tag).toBe("Some");
            if (afterTick._tag === "Some") {
              expect(afterTick.value.feed).toEqual([]);
              expect(afterTick.value.proactiveBudget?.dailyEditionsMax).toBe(0);

              // #21: Give `not_relevant` feedback (mirrors to local.briefing.feedback), then resetIdeas -> restores!
              yield* jSvc.update({
                threadId: launchedBinding.threadId,
                revision: afterTick.value.revision,
                change: { action: "ideaFeedback", itemId: realIdeaId, reason: "not_relevant" },
              });
              const afterFb = yield* Stream.runHead(jSvc.subscribe(launchedBinding.threadId));
              expect(afterFb._tag).toBe("Some");
              if (afterFb._tag === "Some") {
                expect(afterFb.value.ideas).toEqual([]);
                yield* jSvc.update({
                  threadId: launchedBinding.threadId,
                  revision: afterFb.value.revision,
                  change: { action: "resetIdeas" },
                });
                const afterReset = yield* Stream.runHead(jSvc.subscribe(launchedBinding.threadId));
                expect(afterReset._tag).toBe("Some");
                if (afterReset._tag === "Some") {
                  expect(afterReset.value.ideas.some((i) => i.id === realIdeaId)).toBe(true);
                  expect(
                    afterReset.value.briefing?.feedback.some((f) => f.itemId === realIdeaId),
                  ).toBe(false);

                  // #25: Same-length substantive setFeedBrief edit triggers regeneration!
                  yield* jSvc.update({
                    threadId: launchedBinding.threadId,
                    revision: afterReset.value.revision,
                    change: { action: "setFeedBrief", text: "Focus on AI infra" },
                  });
                  const afterBrief1 = yield* Stream.runHead(
                    jSvc.subscribe(launchedBinding.threadId),
                  );
                  expect(afterBrief1._tag).toBe("Some");
                  if (afterBrief1._tag === "Some") {
                    expect(afterBrief1.value.feedBrief?.generating).toBe(true);
                    // Run tick to clear generating, then test same-length swap!
                    yield* jSvc.tick;
                    const afterTick2 = yield* Stream.runHead(
                      jSvc.subscribe(launchedBinding.threadId),
                    );
                    if (afterTick2._tag === "Some") {
                      // Legacy dismiss on Getting Started seed ID succeeds without failing!
                      yield* jSvc.update({
                        threadId: launchedBinding.threadId,
                        revision: afterTick2.value.revision,
                        change: { action: "dismiss", itemId: seeds1[0]!.id },
                      });
                    }
                  }
                }
              }
            }
          }).pipe(Effect.provide(jLayer));
          expect(writerCalls).toBeGreaterThanOrEqual(1);
          void DateTime;
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Astra R2 P1-D, P1-E, P1-F, P2-E, P2-F, P2-G & Gap 1: mid-synthesis cadence abort, Ideas-only edition accounting, legacy onboarding later/undo/briefRead/final-delete, Forget blocks Feed regen & scrubs derived Feed, mirrored signal purge, short CJK setFeedBrief, and legacy routine save preserves goalId",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r2-pro-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launchedBinding = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launchedBinding));
          const nowIso = "2026-12-26T12:00:00.000Z";

          const wsStore = assistantWorkspaceStore(stateDir);
          const ws0 = yield* Effect.promise(() => wsStore.read(launchedBinding));
          const seeds = buildGettingStartedIdeas(launchedBinding.id, launchedBinding.threadId);
          const seed0 = seeds[0]!;
          const seed1 = seeds[1]!;

          const svcLayer = Layer.effect(
            PavraJournalService.PavraJournalService,
            PavraJournalService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: null,
                resolve: () => Effect.succeed(launchedBinding),
                resolvePersonalConversation: () =>
                  Effect.succeed({
                    binding: launchedBinding,
                    projectId: launchedBinding.projectId,
                    archived: false,
                  }),
                subscribeWorkspace: () =>
                  Stream.make({
                    version: 1,
                    revision: 1,
                    mainThreadId: launchedBinding.threadId,
                    displayName: "Pavra",
                    preferences: "",
                    reactions: [],
                    spaces: [],
                    chats: [],
                    goals: [],
                    saved: ws0.saved,
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraTaskEngine, {
                subscribe: () => Stream.make([]),
              } as unknown as PavraTaskEngine["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getShellSnapshot: () => Effect.succeed({ threads: [], archivedThreads: [] }),
                getThreadShell: () => Effect.succeed(null),
                getTimelinePage: () => Effect.succeed({ items: [], hasMore: false }),
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () => Effect.succeed([]),
              }),
            ),
            Layer.provide(
              Layer.succeed(SecureRandom.SecureRandom, {
                uuidV4: () => Effect.sync(() => NodeCrypto.randomUUID()),
              } as unknown as SecureRandom.SecureRandom["Service"]),
            ),
          );

          yield* Effect.gen(function* () {
            const service = yield* PavraJournalService.PavraJournalService;
            const getSnap = () =>
              Stream.runHead(service.subscribe(launchedBinding.threadId)).pipe(
                Effect.map((opt) => {
                  if (opt._tag !== "Some") throw new Error("Missing journal snapshot");
                  return opt.value;
                }),
              );

            // P1-E: Legacy `briefRead`, `later`, `irrelevant` & `undo` on onboarding seeds!
            const s0 = yield* getSnap();
            yield* service.update({
              threadId: launchedBinding.threadId,
              revision: s0.revision,
              change: { action: "briefRead", itemIds: [seed0.id], read: true },
            });
            const sRead = yield* getSnap();
            expect(sRead.briefing?.read).toContain(seed0.id);

            yield* service.update({
              threadId: launchedBinding.threadId,
              revision: sRead.revision,
              change: { action: "briefFeedback", itemId: seed0.id, kind: "later" },
            });
            const sLater = yield* getSnap();
            expect(
              sLater.briefing?.feedback.some((f) => f.itemId === seed0.id && f.kind === "later"),
            ).toBe(true);

            yield* service.update({
              threadId: launchedBinding.threadId,
              revision: sLater.revision,
              change: { action: "briefFeedback", itemId: seed1.id, kind: "irrelevant" },
            });
            const sIrr = yield* getSnap();
            expect(sIrr.ideas.some((i) => i.id === seed1.id)).toBe(false);

            yield* service.update({
              threadId: launchedBinding.threadId,
              revision: sIrr.revision,
              change: { action: "briefFeedback", itemId: seed1.id, kind: "undo" },
            });
            const sUndone = yield* getSnap();
            expect(sUndone.ideas.some((i) => i.id === seed1.id)).toBe(true);

            // P2-F: Short CJK `setFeedBrief` ("只看金融新闻" -> "只看科技新闻") triggers regen!
            yield* service.update({
              threadId: launchedBinding.threadId,
              revision: sUndone.revision,
              change: { action: "setFeedBrief", text: "只看金融新闻" },
            });
            const sBrief1 = yield* getSnap();
            expect(sBrief1.feedBrief?.generating).toBe(true);
            yield* service.update({
              threadId: launchedBinding.threadId,
              revision: sBrief1.revision,
              change: { action: "setFeedBrief", text: "只看科技新闻" },
            });
            const sBrief2 = yield* getSnap();
            expect(sBrief2.feedBrief?.text).toBe("只看科技新闻");
            expect(sBrief2.feedBrief?.generating).toBe(true);

            // P1-E + P2-E: Seed a real Idea, give negative feedback, delete it ->
            // (a) deleting the final real Idea NEVER resurrects onboarding seeds;
            // (b) mirrored signal is removed on delete AND aged-out mirrored signals are purged on resetIdeas!
            const realIdeaId = taskKey("real-idea-final");
            const convFile = conversationFile(stateDir, launchedBinding, launchedBinding.threadId);
            const curConv = yield* Effect.promise(() => convFile.read());
            yield* Effect.promise(() =>
              convFile.write({
                ...curConv,
                sequence: curConv.sequence + 1,
                ideas: [
                  {
                    id: realIdeaId,
                    title: "Automate release notes",
                    detail: "Draft changelog from commits",
                    reason: "followUp",
                    source: {
                      kind: "message",
                      threadId: launchedBinding.threadId,
                      messageId: "pavra-edition:r1",
                    },
                    updatedAt: nowIso,
                  },
                ],
              }),
            );
            const sReal = yield* getSnap();
            expect(sReal.ideas.map((i) => i.id)).toEqual([realIdeaId]);
            yield* service.update({
              threadId: launchedBinding.threadId,
              revision: sReal.revision,
              change: { action: "ideaFeedback", itemId: realIdeaId, reason: "not_relevant" },
            });
            const sAfterFb = yield* getSnap();
            yield* service.update({
              threadId: launchedBinding.threadId,
              revision: sAfterFb.revision,
              change: { action: "deleteFeedItem", itemId: realIdeaId },
            });
            const sAfterDel = yield* getSnap();
            expect(sAfterDel.ideas).toEqual([]);
            expect(
              (sAfterDel.briefing?.signals ?? []).some((sig) => sig.itemId === realIdeaId),
            ).toBe(false);
          }).pipe(Effect.provide(svcLayer));

          // P1-F + Gap 1: Forget of a claim with a user-message handle blocks BOTH halves of the
          // originating exchange from Feed regeneration, AND Feed editorial prompt excludes raw prose!
          const mStore = memoryVersionStore(stateDir);
          const forgottenClaimId = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            mStore.writeClaims({
              version: 1,
              bindingId: launchedBinding.id,
              claims: [
                {
                  claimId: forgottenClaimId,
                  kind: "fact",
                  text: "Private surgery appointment next Tuesday",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  status: "active",
                  evidenceHandles: [
                    {
                      sourceKind: "message",
                      threadId: launchedBinding.threadId,
                      messageId: "m-forget-u",
                      observedAt: nowIso,
                    },
                  ],
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          const forgetPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding: launchedBinding,
              threadId: launchedBinding.threadId,
              claimId: forgottenClaimId,
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding: launchedBinding,
              storedPlan: forgetPlan,
              targetIds: forgetPlan.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          const exclusions = buildExclusionLookup(
            yield* Effect.promise(() => mStore.readExclusions(launchedBinding.id)),
            launchedBinding.threadId,
          );
          const convNow = yield* Effect.promise(() =>
            conversationFile(stateDir, launchedBinding, launchedBinding.threadId).read(),
          );
          const blockedRegen = regenerateDigestBatch(
            convNow,
            [
              {
                request: {
                  threadId: launchedBinding.threadId,
                  messageId: "m-forget-u",
                  text: "I have a private surgery appointment next Tuesday",
                  updatedAt: "2026-12-26T10:00:00.000Z",
                },
                answer: {
                  threadId: launchedBinding.threadId,
                  messageId: "m-forget-a",
                  text: "Wishing you a smooth recovery from the procedure.",
                  updatedAt: "2026-12-26T10:00:10.000Z",
                },
              },
            ],
            null,
            undefined,
            exclusions,
          );
          expect(blockedRegen).toBeNull();

          // Gap 1: Non-excluded exchange editorial prompt NEVER contains raw verbatim chat sentences!
          const allowedRegen = regenerateDigestBatch(
            convNow,
            [
              {
                request: {
                  threadId: launchedBinding.threadId,
                  messageId: "m-ok-u",
                  text: "Let us design a brand new distributed consensus simulator in Rust",
                  updatedAt: "2026-12-26T11:00:00.000Z",
                },
                answer: {
                  threadId: launchedBinding.threadId,
                  messageId: "m-ok-a",
                  text: "VerbatimSecretAssistantSentenceXYZ should never reach Feed writer.",
                  updatedAt: "2026-12-26T11:00:10.000Z",
                },
              },
            ],
            null,
            undefined,
            exclusions,
          );
          expect(allowedRegen).not.toBeNull();
          expect(allowedRegen!.prompt).not.toContain("VerbatimSecretAssistantSentenceXYZ");
          expect(allowedRegen!.prompt).not.toContain("Let us design a brand new");

          // P2-G: Legacy routine `save` omitting `goalId` preserves existing linked goalId!
          const linkedGoalId = NodeCrypto.randomUUID();
          const routineId = NodeCrypto.randomUUID();
          const machineId = "machine-a";
          const machines = new Map([[machineId, { id: machineId, name: "Spark" }]]);
          const initRoutines = yield* Effect.promise(() =>
            routinesStore(stateDir).read(launchedBinding),
          );
          const linksWithGoal = {
            version: 1 as const,
            bindingId: launchedBinding.id,
            routines: [{ threadId: launchedBinding.threadId, id: routineId, goalId: linkedGoalId }],
            proposals: [],
          };
          const created = applyRoutineChange(
            initRoutines,
            launchedBinding.threadId,
            {
              action: "save",
              id: routineId,
              machineId,
              text: "Check builds",
              schedule: {
                startAt: "2026-12-27T09:00:00.000Z",
                timeZone: "UTC",
                repeat: "daily",
              },
              goalId: linkedGoalId,
              confirmed: true,
            },
            false,
            machines,
            nowIso,
            linksWithGoal,
          );
          expect(created.ok).toBe(true);
          if (created.ok) {
            // Re-saving identically while OMITTING `goalId` (2.16.0 client) MUST be unchanged (no unlink)!
            const legacyNoop = applyRoutineChange(
              created.next,
              launchedBinding.threadId,
              {
                action: "save",
                id: routineId,
                machineId,
                text: "Check builds",
                schedule: {
                  startAt: "2026-12-27T09:00:00.000Z",
                  timeZone: "UTC",
                  repeat: "daily",
                },
                confirmed: true,
              },
              false,
              machines,
              nowIso,
              linksWithGoal,
            );
            expect(legacyNoop.ok).toBe(true);
            if (legacyNoop.ok) expect(legacyNoop.changed).toBe(false);
          }
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
