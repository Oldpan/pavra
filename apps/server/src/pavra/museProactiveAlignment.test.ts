// oxlint-disable effecttsgo/node-builtin-import -- Slice 2 Muse strict alignment tests: Feed reactions/delete/reorder, 5-reason Ideas feedback/activate/reset, Proactive cadence & PROACTIVE_PREFERENCES.md, side-chat pin/delete & real unread counts, goal metadata, and routine runNow + goalId.
import * as NodeCrypto from "node:crypto";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { assistantHome } from "./assistantHome.ts";
import { assistantWorkspaceStore, sideChatThreadId } from "./assistantWorkspace.ts";
import { chatPinStore } from "./chatPinStore.ts";
import { buildFeedGuidanceBlock, buildNewsBriefGuidance } from "./feedBriefStore.ts";
import { applyFeedTasteUpdate, defaultFeedTaste, feedTasteFile } from "./feedTasteStore.ts";
import { goalMetaStore } from "./goalMetaStore.ts";
import { conversationFile } from "./journalStore.ts";
import * as JournalWriter from "./JournalWriter.ts";
import { saveStandingIdentityFile } from "./memoryStandingFiles.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraJournalService from "./PavraJournalService.ts";
import { PavraTaskEngine } from "./PavraTaskEngine.ts";
import {
  editionKindForDate,
  parseProactivePreferencesMarkdown,
  proactiveEditionsStore,
} from "./proactiveEditions.ts";
import { applyRoutineChange, projectSnapshot } from "./routinesLogic.ts";
import { taskKey } from "./taskLedger.ts";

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
          const parsed = parseProactivePreferencesMarkdown("Max editions per day: 2\nQuiet hours: 22:00-08:00");
          expect(parsed.dailyEditionsMax).toBe(2);
          expect(parsed.quietFromMinute).toBe(22 * 60);
          expect(parsed.quietUntilMinute).toBe(8 * 60);

          // Edition 1 allowed at midday local time; after recording 1, normal edition 2 is blocked (max=1) while urgent edition (cap=2) & manual still allowed!
          const midday1 = new Date(2026, 11, 26, 12, 0, 0).toISOString();
          const midday2 = new Date(2026, 11, 26, 14, 0, 0).toISOString();
          const quietNight = new Date(2026, 11, 26, 23, 30, 0).toISOString();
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
              kind: editionKindForDate(new Date(midday1)),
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
            const snap = projectSnapshot(savedRoutine.next, binding.threadId, machines);
            expect(snap.items[0]?.goalId).toBe(gId);
          }
          void ThreadId;
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
