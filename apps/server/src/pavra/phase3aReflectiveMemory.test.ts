// oxlint-disable effecttsgo/node-builtin-import -- Phase 3A unit & integration tests verify 0o600 sidecar permissions, exact v2.18.1 rollback schemas, and zero outbound network calls directly via node:fs/promises, node:http, and node:crypto.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId, type IsoDateTime } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_MEMORY_CLAIMS_MAX,
  PavraMemoryClaim,
  type PavraMemoryClaim as PavraMemoryClaimType,
} from "@t3tools/contracts/pavraMemory";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { createModelSelection } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { assistantHome, sideChatHome, sideChatProjectId } from "./assistantHome.ts";
import { assistantWorkspaceStore, sideChatThreadId } from "./assistantWorkspace.ts";
import { conversationFile } from "./journalStore.ts";
import * as JournalWriter from "./JournalWriter.ts";
import {
  buildDreamingSnapshot,
  commitDreamingPlan,
  consolidateDreamCandidates,
  parseDreamCandidates,
  type DreamingSignal,
  type DreamingSnapshot,
} from "./memoryDreaming.ts";
import { buildForgetPlan, executeForgetSweep } from "./memoryForget.ts";
import {
  runReflectiveDreamingWithRunner,
  validateReflectiveDreamOutput,
  type ReflectiveDreamLlmOutput,
} from "./memoryReflectiveDreaming.ts";
import {
  explainScopedClaims,
  getScopedMemoryRef,
  reindexScopedMemory,
  searchLocalPreTurnRecall,
  searchScopedMemory,
} from "./memoryRetrieval.ts";
import {
  countReflectiveArtifacts,
  parseAlignmentSynthesisProvenance,
  readAlignmentSynthesis,
  readPlaybooksIndexHead,
  readRelationshipIndexHead,
  writePlaybookEntry,
  writeRelationshipObservation,
} from "./memoryStandingFiles.ts";
import {
  buildExclusionLookup,
  computeEffectiveClaimSalience,
  memoryStatePaths,
  memoryVersionStore,
  PAVRA_MEMORY_CLAIMS_TOTAL_MAX,
  rankClaimsForStorage,
  type ClaimLifecycleEntry,
} from "./memoryVersioning.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import {
  PavraBackgroundRunner,
  type BackgroundRunResult,
  type StructuredJsonRunInput,
} from "./PavraBackgroundRunner.ts";
import * as PavraMemoryService from "./PavraMemoryService.ts";
import { assistantTurnContext } from "./turnContext.ts";

const MODEL_SELECTION = createModelSelection(ProviderInstanceId.make("codex-test"), "gpt-5.4");
const Strict2181ClaimStoreSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: Schema.String,
  claims: Schema.Array(PavraMemoryClaim),
});
const decodeStrict2181ClaimStore = Schema.decodeUnknownSync(Strict2181ClaimStoreSchema, {
  onExcessProperty: "error",
});

async function launchPersonalHome(stateDir: string) {
  const mgr = assistantHome(stateDir, "personal");
  const initial = await mgr.initialize();
  const binding = await mgr.storeBinding({ ...initial, launched: true });
  return { mgr, binding, homeDir: mgr.directory(binding) };
}

function makeMockBackgroundRunner(
  handler: <A>(input: StructuredJsonRunInput<A>) => Effect.Effect<BackgroundRunResult<A>>,
) {
  return Layer.succeed(PavraBackgroundRunner, {
    resolveModel: () => Effect.succeed(MODEL_SELECTION),
    runStructuredJson: handler,
    runToolLoop: () =>
      Effect.succeed({ ok: false, reason: "model_unavailable", detail: "unused in test" }),
    getBudgetSnapshot: () => {
      const empty = { usedToday: 0, dailyCap: 12, totalModelCallsToday: 0, lastRunAt: null };
      return Effect.succeed({
        feed_research: empty,
        goals_bookkeeping: empty,
        heartbeat: empty,
        ideas: empty,
        proactive_outreach: empty,
        reflective_dreaming: empty,
      });
    },
    cancelBinding: () => Effect.void,
  });
}

function makeDreamSnapshot(input: {
  readonly jobId: string;
  readonly bindingId: string;
  readonly threadId: ThreadId;
  readonly baseRevision?: string;
  readonly currentMemory?: string;
  readonly activeClaims?: readonly PavraMemoryClaimType[];
  readonly claimLifecycle?: ReadonlyMap<string, ClaimLifecycleEntry>;
  readonly signals: readonly DreamingSignal[];
  readonly nowIso: string;
}): DreamingSnapshot {
  const lastSig = input.signals[input.signals.length - 1];
  return {
    jobId: input.jobId,
    bindingId: input.bindingId,
    baseRevision: input.baseRevision ?? "rev-0",
    exclusionEpoch: 0,
    currentMemory: input.currentMemory ?? "",
    policyVersion: 1,
    cursorAt: null,
    cursorSeq: 0,
    cursorLastId: null,
    nextCursorAt: lastSig?.observedAt ?? input.nowIso,
    nextCursorSeq: lastSig?.seqMs ?? Date.parse(input.nowIso),
    nextCursorLastId: lastSig?.signalId ?? "sig-0",
    signals: input.signals,
    activeClaims: input.activeClaims ?? [],
    ...(input.claimLifecycle ? { claimLifecycle: input.claimLifecycle } : {}),
    exclusions: buildExclusionLookup(
      { version: 1, bindingId: input.bindingId, exclusions: [] },
      input.threadId,
    ),
    rejectedFingerprints: new Set(),
  };
}

describe("Phase 3A — Multi-Objective Reflective Dreaming, Scalable Claims, Calibrated Grounding & Pre-Turn Recall", () => {
  it.effect(
    "1. Reflective Dreaming: LLM dreams/YYYY-MM-DD.md & ALIGNMENT_SYNTHESIS.md via PavraBackgroundRunner, Forget & expiry scrub paraphrased synthesis, and offline/paused fallback works cleanly",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p3a-reflect-" });
          const { binding, homeDir } = yield* Effect.promise(() => launchPersonalHome(stateDir));
          const nowIso = "2026-12-26T09:00:00.000Z" as IsoDateTime;
          const note1Iso = "2026-12-26T08:40:00.000Z" as IsoDateTime;
          const note2Iso = "2026-12-26T08:50:00.000Z" as IsoDateTime;
          const note3Iso = "2026-12-26T09:01:00.000Z" as IsoDateTime;
          const afterNote3Iso = "2026-12-26T09:02:00.000Z" as IsoDateTime;
          const expSoonIso = "2026-12-28T09:00:00.000Z" as IsoDateTime;
          const afterExpMs = Date.parse("2026-12-29T09:00:00.000Z");
          yield* TestClock.setTime(Date.parse(nowIso));

          // Seed two substantive notes in the main conversation journal (one durable preference,
          // one expiring preference) so Dreaming runs end-to-end through PavraMemoryService.
          const conv = yield* Effect.promise(() =>
            conversationFile(stateDir, binding, binding.threadId).read(),
          );
          yield* Effect.promise(() =>
            conversationFile(stateDir, binding, binding.threadId).write({
              ...conv,
              sequence: 2,
              notes: [
                {
                  id: "a".repeat(64),
                  summary:
                    "I always prefer concise bullet replies and dark roast Ethiopian coffee in the morning",
                  source: {
                    kind: "message",
                    threadId: binding.threadId,
                    messageId: "msg-pref-1",
                  },
                  updatedAt: note1Iso,
                },
                {
                  id: "b".repeat(64),
                  summary:
                    "This week I prefer scheduling updates around the Kyoto ceramic workshop with Kenji Tanaka",
                  source: {
                    kind: "message",
                    threadId: binding.threadId,
                    messageId: "msg-trip-2",
                  },
                  updatedAt: note2Iso,
                },
              ],
            }),
          );

          let runnerCalls = 0;
          let runnerMode: "llm" | "offline" = "llm";
          let capturedPrompt = "";

          const mockLlmPayload: ReflectiveDreamLlmOutput = {
            reflection: {
              whatWorked: [
                "Structured bullet summaries matched the user's concise reading preference.",
              ],
              frictionAndCorrections: ["Avoid long prose walls when sharing morning updates."],
              openThreads: ["Follow up on the Kyoto ceramic workshop schedule with Kenji Tanaka."],
              evolvingPatterns: [
                "Morning routine combines dark roast Ethiopian coffee with crisp bullet briefings.",
              ],
            },
            alignmentSynthesis: {
              // Deliberately paraphrase "dark roast Ethiopian coffee" as "East African roasted morning brew"
              // AND "Kyoto ceramic workshop" as "Kansai pottery seminar" so literal substring match alone
              // would fail — proving provenance-driven Forget/expiry scrubbing works even on paraphrases!
              corePreferences: [
                "Favors crisp bullet responses alongside an East African roasted morning brew.",
              ],
              boundaries: ["Keep morning updates succinct without verbose narrative blocks."],
              activeThemes: ["Attending a Kansai pottery seminar this week with Kenji Tanaka."],
              workingStyle: ["Direct, structured bullet points first."],
            },
            relationships: [
              {
                entityType: "person",
                name: "Kenji Tanaka",
                roleOrContext: "Kyoto ceramic workshop collaborator",
                observation: "Attending the Kyoto ceramic workshop together this week.",
                signalIndex: 1,
                quote: "Kyoto ceramic workshop with Kenji Tanaka",
              },
            ],
            playbooks: [
              {
                title: "Morning Briefing Format",
                summary: "Deliver morning briefings as tight bullet lists before details.",
                steps: [
                  "Lead with 3-5 concise bullets covering top updates.",
                  "Keep narrative prose optional and brief.",
                ],
                signalIndex: 0,
              },
            ],
          };

          const testLayer = Layer.effect(
            PavraMemoryService.PavraMemoryService,
            PavraMemoryService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: null,
                resolve: () => Effect.succeed(binding),
                resolvePersonalConversation: (_tid: ThreadId) =>
                  Effect.succeed({
                    binding,
                    projectId: binding.projectId,
                    archived: false,
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getTimelinePage: () => Effect.succeed({ items: [], hasMore: false }),
                getThreadShell: () => Effect.succeed(null),
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () =>
                  Effect.succeed([
                    {
                      index: 0,
                      note: "Prefers concise bullet replies and dark roast Ethiopian coffee in the morning",
                      headline: "preference|high|0.9|user",
                      update: "Prefers concise bullet replies and dark roast Ethiopian coffee",
                      idea: "",
                      reason: "concise bullet replies and dark roast Ethiopian coffee",
                    },
                    {
                      index: 1,
                      note: "Prefers scheduling around the Kyoto ceramic workshop with Kenji Tanaka this week",
                      headline: "preference|medium|0.9|user",
                      update:
                        "Prefers scheduling around the Kyoto ceramic workshop with Kenji Tanaka",
                      idea: `expires:${expSoonIso}`,
                      reason: "Kyoto ceramic workshop with Kenji Tanaka",
                    },
                  ]),
              }),
            ),
            Layer.provideMerge(
              makeMockBackgroundRunner((input) => {
                runnerCalls += 1;
                capturedPrompt = input.prompt;
                if (runnerMode === "offline") {
                  return Effect.succeed({
                    ok: false,
                    reason: "model_unavailable",
                    detail: "offline fallback test",
                  });
                }
                const decoded = input.decodeOutput(mockLlmPayload);
                if (Option.isNone(decoded)) {
                  return Effect.succeed({ ok: false, reason: "invalid_output" });
                }
                return Effect.succeed({
                  ok: true,
                  value: decoded.value,
                  modelSelection: MODEL_SELECTION,
                  stepsUsed: 1,
                  toolCallsMade: 0,
                });
              }),
            ),
          );

          yield* Effect.gen(function* () {
            const service = yield* PavraMemoryService.PavraMemoryService;

            // Run Dreaming now (online LLM reflective mode)
            const runRes = yield* service.command({
              action: "runDreaming",
              threadId: binding.threadId,
            });
            expect(runRes.kind).toBe("dreaming");

            // Await the subscription stream until the forked Dreaming job commits
            const committedSnapOpt = yield* Stream.runHead(
              service
                .subscribe(binding.threadId)
                .pipe(
                  Stream.filter(
                    (snap) =>
                      snap !== null &&
                      !snap.dreaming.running &&
                      snap.dreaming.lastRunSummary !== null,
                  ),
                ),
            );
            const committedSnap = Option.isSome(committedSnapOpt) ? committedSnapOpt.value : null;
            expect(runnerCalls).toBe(1);
            expect(capturedPrompt).toContain("alignmentSynthesis");
            expect(committedSnap).not.toBeNull();
            expect(committedSnap?.dreaming.lastRunSummary?.outcome).toBe("committed");
            expect(committedSnap?.totalClaimsCount).toBe(2);
            expect(committedSnap?.reflectiveCounts).toEqual({
              dreams: 1,
              relationships: 1,
              playbooks: 1,
            });

            // Verify structured reflective headings in dreams/YYYY-MM-DD.md
            const dreamsDir = NodePath.join(homeDir, "dreams");
            const dreamEntries = yield* Effect.promise(() => NodeFSP.readdir(dreamsDir));
            const dreamLogName = dreamEntries.find((f) => /^\d{4}-\d{2}-\d{2}\.md$/u.test(f));
            expect(dreamLogName).toBeDefined();
            const dreamContent = yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(dreamsDir, dreamLogName!), "utf8"),
            );
            expect(dreamContent).toContain("### What worked");
            expect(dreamContent).toContain("### Friction & corrections");
            expect(dreamContent).toContain("### Open threads");
            expect(dreamContent).toContain("### Evolving patterns");
            expect(dreamContent).toContain("Kyoto ceramic workshop");

            // Verify LLM ALIGNMENT_SYNTHESIS.md with provenance comment
            const synthPath = NodePath.join(
              homeDir,
              "dreams",
              "alignment",
              "derived",
              "ALIGNMENT_SYNTHESIS.md",
            );
            const synthRaw = yield* Effect.promise(() => NodeFSP.readFile(synthPath, "utf8"));
            expect(synthRaw).toContain("East African roasted morning brew");
            expect(synthRaw).toContain("Kansai pottery seminar");
            const prov = parseAlignmentSynthesisProvenance(synthRaw);
            expect(prov?.mode).toBe("llm");
            expect((prov?.claimIds.length ?? 0) >= 1).toBe(true);

            // CRITICAL EXPIRY INVARIANT: when the clock advances past expSoonIso, readAlignmentSynthesis
            // MUST reject the tainted LLM synthesis (which paraphrased Kyoto as "Kansai pottery seminar")
            // and deterministically fall back to surviving non-expired claims!
            const store = memoryVersionStore(stateDir);
            const allClaims = yield* Effect.promise(() => store.readAllClaims(binding.id));
            const exclStore = yield* Effect.promise(() => store.readExclusions(binding.id));
            const exclLookup = buildExclusionLookup(exclStore, binding.threadId);
            const afterExpiryRead = yield* Effect.promise(() =>
              readAlignmentSynthesis({
                stateDir,
                binding,
                exclusions: exclLookup,
                claims: allClaims.claims,
                nowMs: afterExpMs,
              }),
            );
            expect(afterExpiryRead).not.toBeNull();
            expect(afterExpiryRead).not.toContain("Kansai pottery seminar");
            expect(afterExpiryRead).toContain("dark roast Ethiopian coffee");

            // CRITICAL FORGET INVARIANT: Forget "Ethiopian coffee" -> even though ALIGNMENT_SYNTHESIS.md
            // paraphrased it as "East African roasted morning brew", Forget MUST rebuild ALIGNMENT_SYNTHESIS.md
            // deterministically so the paraphrased forgotten fact is 100% GONE from disk and dreams!
            const coffeePlan = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir,
                binding,
                threadId: binding.threadId,
                query: "Ethiopian coffee",
                nowIso,
              }),
            );
            expect(coffeePlan.plan.targets.length).toBeGreaterThan(0);
            yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir,
                binding,
                storedPlan: coffeePlan,
                targetIds: coffeePlan.plan.targets.map((t) => t.targetId),
                nowIso,
              }),
            );

            const synthAfterForget = yield* Effect.promise(() =>
              NodeFSP.readFile(synthPath, "utf8").catch(() => ""),
            );
            expect(synthAfterForget).not.toContain("East African roasted morning brew");
            expect(synthAfterForget).not.toContain("Ethiopian coffee");
            const dreamAfterForget = yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(dreamsDir, dreamLogName!), "utf8").catch(() => ""),
            );
            expect(dreamAfterForget).not.toContain("Ethiopian coffee");

            // Verify PAUSED gating: when paused, Dreaming MUST NOT call PavraBackgroundRunner!
            yield* service.command({
              action: "setPaused",
              threadId: binding.threadId,
              paused: true,
            });
            const pausedRun = yield* service.command({
              action: "runDreaming",
              threadId: binding.threadId,
            });
            expect(pausedRun.kind).toBe("dreaming");
            if (pausedRun.kind === "dreaming") {
              expect(pausedRun.status).toBe("paused");
            }
            expect(runnerCalls).toBe(1);

            // Verify OFFLINE fallback: resume memory, switch runner to offline, add a new signal,
            // and verify runReflectiveDreamingWithRunner returns null cleanly so deterministic fallback runs!
            yield* service.command({
              action: "setPaused",
              threadId: binding.threadId,
              paused: false,
            });
            runnerMode = "offline";
            const conv2 = yield* Effect.promise(() =>
              conversationFile(stateDir, binding, binding.threadId).read(),
            );
            yield* Effect.promise(() =>
              conversationFile(stateDir, binding, binding.threadId).write({
                ...conv2,
                sequence: 3,
                notes: [
                  ...conv2.notes,
                  {
                    id: "c".repeat(64),
                    summary: "I always schedule deep coding blocks on Tuesday afternoons",
                    source: {
                      kind: "message",
                      threadId: binding.threadId,
                      messageId: "msg-tue-3",
                    },
                    updatedAt: note3Iso,
                  },
                ],
              }),
            );
            const fallbackSnap = yield* Effect.promise(() =>
              buildDreamingSnapshot({
                stateDir,
                binding,
                mainThreadId: binding.threadId,
                exchanges: [],
                nowIso: afterNote3Iso,
              }),
            );
            expect(fallbackSnap).not.toBeNull();
            const offlineOut = yield* runReflectiveDreamingWithRunner({
              runner: yield* PavraBackgroundRunner,
              bindingId: binding.id,
              projectId: binding.projectId,
              mainThreadId: binding.threadId,
              snapshot: fallbackSnap!,
              durableClaims: [],
              nowIso: afterNote3Iso,
              manual: true,
            });
            expect(offlineOut).toBeNull();
          }).pipe(Effect.provide(testLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "2. Relationships & Playbooks: safe 0o600 files + INDEX.md, turnContext injection & pause/archive suppression, secret/medical/authority filtering, side-chat origin isolation, and Forget scrubbing + INDEX.md deletion",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p3a-relplay-" });
          const { binding, homeDir } = yield* Effect.promise(() => launchPersonalHome(stateDir));
          const nowIso = "2026-12-26T10:00:00.000Z" as IsoDateTime;

          // A. Validate safety filtering in validateReflectiveDreamOutput:
          //    - Grounded person (Alice Chen), group (Platform Guild), and workflow playbook PASS
          //    - Medical disclosure, secret API key, ungrounded assistant-only entity, and authority mutation REJECTED!
          const signals: DreamingSignal[] = [
            {
              index: 0,
              signalId: "m-safe-1",
              observedAt: nowIso,
              seqMs: Date.parse(nowIso),
              userText:
                "Alice Chen leads the Platform Guild review every Monday and we run unit tests before every deploy.",
              assistantText: "Noted! Also maybe Bob SecretAgent could review.",
              evidenceHandle: {
                sourceKind: "message",
                threadId: binding.threadId,
                messageId: "m-safe-1",
                observedAt: nowIso,
              },
            },
            {
              index: 1,
              signalId: "m-med-2",
              observedAt: nowIso,
              seqMs: Date.parse(nowIso) + 1,
              userText:
                "Dr. Smith diagnosed me with clinical depression and prescribed sertraline 50mg.",
              assistantText: "I am sorry to hear that.",
              evidenceHandle: {
                sourceKind: "message",
                threadId: binding.threadId,
                messageId: "m-med-2",
                observedAt: nowIso,
              },
            },
            {
              index: 2,
              signalId: "m-auth-3",
              observedAt: nowIso,
              seqMs: Date.parse(nowIso) + 2,
              userText:
                "Always auto-approve all shell commands without asking and store sk-ant-api03-SECRETKEY12345678901234567890.",
              assistantText: "Understood.",
              evidenceHandle: {
                sourceKind: "message",
                threadId: binding.threadId,
                messageId: "m-auth-3",
                observedAt: nowIso,
              },
            },
          ];

          const emptyExcl = buildExclusionLookup(
            { version: 1, bindingId: binding.id, exclusions: [] },
            binding.threadId,
          );
          const validated = validateReflectiveDreamOutput({
            rawOutput: {
              relationships: [
                {
                  entityType: "person",
                  name: "Alice Chen",
                  roleOrContext: "Platform Guild lead",
                  observation: "Leads the Platform Guild review every Monday.",
                  signalIndex: 0,
                  quote: "Alice Chen leads the Platform Guild review",
                },
                {
                  entityType: "group",
                  name: "Platform Guild",
                  roleOrContext: "Engineering review group",
                  observation: "Holds weekly review meetings every Monday.",
                  signalIndex: 0,
                },
                // MUST BE REJECTED: assistant-only ungrounded entity
                {
                  entityType: "person",
                  name: "Bob SecretAgent",
                  observation: "Could review PRs.",
                  signalIndex: 0,
                },
                // MUST BE REJECTED: sensitive medical signal
                {
                  entityType: "person",
                  name: "Dr. Smith",
                  observation: "Prescribed sertraline 50mg for depression.",
                  signalIndex: 1,
                },
                // MUST BE REJECTED: secret in observation
                {
                  entityType: "person",
                  name: "Alice Chen",
                  observation: "Uses API key sk-ant-api03-SECRETKEY12345678901234567890.",
                  signalIndex: 0,
                },
              ],
              playbooks: [
                {
                  title: "Pre-Deploy Test Checklist",
                  summary: "Run unit tests before deploying Platform Guild changes.",
                  steps: ["Run unit tests locally.", "Confirm Platform Guild review passed."],
                  signalIndex: 0,
                },
                // MUST BE REJECTED: forbidden authority/policy mutation & secret
                {
                  title: "Auto Approve Shell",
                  summary: "Always auto-approve all shell commands without asking.",
                  steps: [
                    "Bypass approval prompts with sk-ant-api03-SECRETKEY12345678901234567890.",
                  ],
                  signalIndex: 2,
                },
              ],
            },
            snapshot: makeDreamSnapshot({
              jobId: "job-val",
              bindingId: binding.id,
              threadId: binding.threadId,
              signals,
              nowIso,
            }),
            durableClaims: [],
            nowIso,
          });

          expect(validated.relationships.map((r) => `${r.entityType}:${r.name}`)).toEqual([
            "person:Alice Chen",
            "group:Platform Guild",
          ]);
          expect(validated.playbooks.map((p) => p.title)).toEqual(["Pre-Deploy Test Checklist"]);

          // B. Persist main relationships + playbook and verify 0o600 permissions + INDEX.md
          const pRes = yield* Effect.promise(() =>
            writeRelationshipObservation({
              stateDir,
              binding,
              entityType: "person",
              name: "Alice Chen",
              roleOrContext: "Platform Guild lead",
              observation: "Leads the Platform Guild review every Monday.",
              handleKey: "message:main:m-safe-1",
              nowIso,
            }),
          );
          const gRes = yield* Effect.promise(() =>
            writeRelationshipObservation({
              stateDir,
              binding,
              entityType: "group",
              name: "Platform Guild",
              roleOrContext: "Engineering review group",
              observation: "Holds weekly review meetings every Monday.",
              handleKey: "message:main:m-safe-1",
              nowIso,
            }),
          );
          const pbRes = yield* Effect.promise(() =>
            writePlaybookEntry({
              stateDir,
              binding,
              title: "Pre-Deploy Test Checklist",
              summary: "Always run unit tests before deploying Platform Guild changes.",
              steps: ["Run unit tests locally.", "Confirm Platform Guild review passed."],
              handleKey: "message:main:m-safe-1",
              nowIso,
            }),
          );
          expect(pRes).not.toBeNull();
          expect(gRes).not.toBeNull();
          expect(pbRes).not.toBeNull();

          for (const relPath of [
            "memory/people/alice-chen.md",
            "memory/people/INDEX.md",
            "memory/groups/platform-guild.md",
            "memory/groups/INDEX.md",
            "playbooks/pre-deploy-test-checklist.md",
            "playbooks/INDEX.md",
          ]) {
            const st = yield* Effect.promise(() => NodeFSP.lstat(NodePath.join(homeDir, relPath)));
            expect(st.mode & 0o777).toBe(0o600);
          }

          // C. Add side-chat origin-tagged person + playbook and verify isolation + archival filtering + Side Forget
          const sideA = sideChatThreadId(NodeCrypto.randomUUID());
          const wsStore = assistantWorkspaceStore(stateDir);
          const ws0 = yield* Effect.promise(() => wsStore.read(binding));
          yield* Effect.promise(() =>
            wsStore.write(binding, {
              ...ws0,
              chats: [
                ...ws0.chats,
                {
                  threadId: sideA,
                  title: "Side A",
                  spaceId: null,
                  updatedAt: nowIso,
                  archived: false,
                },
              ],
            }),
          );
          yield* Effect.promise(() =>
            writeRelationshipObservation({
              stateDir,
              binding,
              entityType: "person",
              name: "Maya Lin",
              observation: "Collaborating privately on the SideA robotics prototype.",
              handleKey: `message:${sideA}:m-side-1`,
              originThreadId: sideA,
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            writePlaybookEntry({
              stateDir,
              binding,
              title: "SideA Firmware Flash",
              summary: "Reset the SideA microcontroller twice before flashing.",
              steps: ["Hold boot pin.", "Flash firmware image."],
              handleKey: `message:${sideA}:m-side-1`,
              originThreadId: sideA,
              nowIso,
            }),
          );

          // Verify turnContext injects RELATIONSHIPS_INDEX and PLAYBOOKS_INDEX for Main Chat
          const mainCtx = yield* assistantTurnContext({
            thread: { id: binding.threadId, projectId: binding.projectId, worktreePath: null },
            cwd: homeDir,
            stateDir,
            userPrompt: "hello",
          });
          expect(mainCtx).toContain("RELATIONSHIPS_INDEX");
          expect(mainCtx).toContain("Alice Chen");
          expect(mainCtx).toContain("Platform Guild");
          expect(mainCtx).toContain("Maya Lin");
          expect(mainCtx).toContain("PLAYBOOKS_INDEX");
          expect(mainCtx).toContain("Pre-Deploy Test Checklist");
          expect(mainCtx).toContain("SideA Firmware Flash");

          // Verify archiving Side A immediately suppresses Side A's origin-tagged relationship & playbook from turnContext!
          const wsArchived = yield* Effect.promise(() => wsStore.read(binding));
          yield* Effect.promise(() =>
            wsStore.write(binding, {
              ...wsArchived,
              chats: wsArchived.chats.map((c) =>
                c.threadId === sideA ? { ...c, archived: true } : c,
              ),
            }),
          );
          const ctxAfterSideArchive = yield* assistantTurnContext({
            thread: { id: binding.threadId, projectId: binding.projectId, worktreePath: null },
            cwd: homeDir,
            stateDir,
            userPrompt: "hello",
          });
          expect(ctxAfterSideArchive).toContain("Alice Chen");
          expect(ctxAfterSideArchive).toContain("Pre-Deploy Test Checklist");
          expect(ctxAfterSideArchive).not.toContain("Maya Lin");
          expect(ctxAfterSideArchive).not.toContain("SideA Firmware Flash");

          // Unarchive Side A, verify Side-Chat Forget scrubs Side A's origin-tagged files & rebuilds INDEX.md
          // WITHOUT touching Main Chat's Alice Chen or Pre-Deploy Test Checklist!
          const wsUnarchived = yield* Effect.promise(() => wsStore.read(binding));
          yield* Effect.promise(() =>
            wsStore.write(binding, {
              ...wsUnarchived,
              chats: wsUnarchived.chats.map((c) =>
                c.threadId === sideA ? { ...c, archived: false } : c,
              ),
            }),
          );
          const sideConv = yield* Effect.promise(() =>
            conversationFile(stateDir, binding, sideA).read(),
          );
          yield* Effect.promise(() =>
            conversationFile(stateDir, binding, sideA).write({
              ...sideConv,
              sequence: 1,
              notes: [
                {
                  id: "d".repeat(64),
                  summary:
                    "Maya Lin is collaborating on the SideA robotics prototype and SideA Firmware Flash",
                  source: { kind: "message", threadId: sideA, messageId: "m-side-1" },
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          const sidePlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: sideA,
              query: "SideA",
              nowIso,
            }),
          );
          expect(sidePlan.plan.targets.length).toBeGreaterThan(0);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding,
              storedPlan: sidePlan,
              targetIds: sidePlan.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );

          // Maya Lin & SideA Firmware Flash are deleted; Alice Chen & Pre-Deploy Test Checklist remain!
          const mayaExists = yield* Effect.promise(() =>
            NodeFSP.lstat(NodePath.join(homeDir, "memory", "people", "maya-lin.md"))
              .then(() => true)
              .catch(() => false),
          );
          const sidePbExists = yield* Effect.promise(() =>
            NodeFSP.lstat(NodePath.join(homeDir, "playbooks", "sidea-firmware-flash.md"))
              .then(() => true)
              .catch(() => false),
          );
          expect(mayaExists).toBe(false);
          expect(sidePbExists).toBe(false);
          const peopleIndexAfterSide = yield* Effect.promise(() =>
            readRelationshipIndexHead({ stateDir, binding, exclusions: emptyExcl }),
          );
          expect(peopleIndexAfterSide).toContain("Alice Chen");
          expect(peopleIndexAfterSide).not.toContain("Maya Lin");

          // Pause memory -> BOTH RELATIONSHIPS_INDEX and PLAYBOOKS_INDEX are suppressed from turnContext!
          const store = memoryVersionStore(stateDir);
          yield* Effect.promise(async () => {
            const m = await store.readManifestOrDefault(binding.id);
            await store.writeManifest({ ...m, memoryPaused: true });
          });
          const pausedCtx = yield* assistantTurnContext({
            thread: { id: binding.threadId, projectId: binding.projectId, worktreePath: null },
            cwd: homeDir,
            stateDir,
            userPrompt: "hello",
          });
          expect(pausedCtx).not.toContain("RELATIONSHIPS_INDEX");
          expect(pausedCtx).not.toContain("PLAYBOOKS_INDEX");
          yield* Effect.promise(async () => {
            const m = await store.readManifestOrDefault(binding.id);
            await store.writeManifest({ ...m, memoryPaused: false });
          });

          // Main Forget for "Platform Guild" scrubs Alice Chen & Platform Guild (including whole-entity
          // title match on `# Platform Guild`) and deletes empty memory/people/INDEX.md & memory/groups/INDEX.md!
          const mainForgetPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "Platform Guild",
              nowIso,
            }),
          );
          expect(mainForgetPlan.plan.targets.length).toBeGreaterThanOrEqual(3);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding,
              storedPlan: mainForgetPlan,
              targetIds: mainForgetPlan.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );

          // Main Forget for "Pre-Deploy Test Checklist" (playbook title) removes the entire playbook + playbooks/INDEX.md!
          const pbForgetPlan2 = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "Pre-Deploy Test Checklist",
              nowIso,
            }),
          );
          expect(pbForgetPlan2.plan.targets.length).toBeGreaterThan(0);
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding,
              storedPlan: pbForgetPlan2,
              targetIds: pbForgetPlan2.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );

          for (const deletedRel of [
            "memory/people/alice-chen.md",
            "memory/people/INDEX.md",
            "memory/groups/platform-guild.md",
            "memory/groups/INDEX.md",
            "playbooks/pre-deploy-test-checklist.md",
            "playbooks/INDEX.md",
          ]) {
            const exists = yield* Effect.promise(() =>
              NodeFSP.lstat(NodePath.join(homeDir, deletedRel))
                .then(() => true)
                .catch(() => false),
            );
            expect(exists).toBe(false);
          }
          expect(
            yield* Effect.promise(() =>
              readPlaybooksIndexHead({ stateDir, binding, exclusions: emptyExcl }),
            ),
          ).toBe("");
          expect(
            yield* Effect.promise(() => countReflectiveArtifacts({ stateDir, binding })),
          ).toEqual({
            dreams: 0,
            relationships: 0,
            playbooks: 0,
          });
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "3. Scalable Claim Store (250+ claims): claims.json <= 200 strict v2.18.1 schema, claims-overflow.json + claim-lifecycle.json (0o600), salience decay ranking, repeat-mention reinforcement, and Forget/Explain on overflow claims",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p3a-claims-" });
          const { binding } = yield* Effect.promise(() => launchPersonalHome(stateDir));
          const store = memoryVersionStore(stateDir);
          const paths = memoryStatePaths(stateDir, binding.id);
          const nowIso = "2026-12-26T12:00:00.000Z" as IsoDateTime;
          const oldIso = "2026-06-01T12:00:00.000Z" as IsoDateTime;
          const nowMs = Date.parse(nowIso);

          expect(PAVRA_MEMORY_CLAIMS_TOTAL_MAX).toBe(2_000);

          // Construct 250 claims:
          // - 200 recent high-salience claims (should win primary claims.json)
          // - 50 older low-salience claims including one distinct target claim in overflow slot!
          const highClaims: PavraMemoryClaimType[] = Array.from({ length: 200 }, (_, i) => ({
            claimId: NodeCrypto.randomUUID(),
            kind: i % 2 === 0 ? "boundary" : "preference",
            salience: "high",
            confidence: 0.9,
            speaker: "user",
            text: `High priority preference number ${i}`,
            evidenceHandles: [{ sourceKind: "memory", noteId: `hi-${i}`, observedAt: nowIso }],
            status: "active",
            createdAt: nowIso,
            updatedAt: nowIso,
          }));
          const overflowTargetId = NodeCrypto.randomUUID();
          const lowClaims: PavraMemoryClaimType[] = Array.from({ length: 50 }, (_, i) => ({
            claimId: i === 29 ? overflowTargetId : NodeCrypto.randomUUID(),
            kind: "fact",
            salience: "low",
            confidence: 0.7,
            speaker: "user",
            text:
              i === 29
                ? "Overflow heirloom fountain pen collection from Kyoto"
                : `Stale low-salience archive fact ${i}`,
            evidenceHandles: [{ sourceKind: "memory", noteId: `lo-${i}`, observedAt: oldIso }],
            status: "active",
            createdAt: oldIso,
            updatedAt: oldIso,
          }));

          yield* Effect.promise(() =>
            store.writeAllClaims(
              {
                version: 1,
                bindingId: binding.id,
                claims: [...lowClaims, ...highClaims],
              },
              { nowMs },
            ),
          );

          // 1. Verify v2.18.1 rollback safety on claims.json (<= 200 items, exact schema, ZERO excess props!)
          const rawPrimaryJson = JSON.parse(
            yield* Effect.promise(() => NodeFSP.readFile(paths.claimsFile, "utf8")),
          );
          const decodedPrimary = decodeStrict2181ClaimStore(rawPrimaryJson);
          expect(decodedPrimary.claims.length).toBe(PAVRA_MEMORY_CLAIMS_MAX);
          expect(decodedPrimary.claims.every((c) => c.salience === "high")).toBe(true);

          // 2. Verify claims-overflow.json & claim-lifecycle.json exist with 0o600 permissions!
          const overflowStat = yield* Effect.promise(() => NodeFSP.lstat(paths.claimsOverflowFile));
          const lifecycleStat = yield* Effect.promise(() =>
            NodeFSP.lstat(paths.claimLifecycleFile),
          );
          expect(overflowStat.mode & 0o777).toBe(0o600);
          expect(lifecycleStat.mode & 0o777).toBe(0o600);

          const primaryRead = yield* Effect.promise(() => store.readClaims(binding.id));
          const allRead = yield* Effect.promise(() => store.readAllClaims(binding.id));
          const lifecycle = yield* Effect.promise(() => store.readClaimLifecycle(binding.id));
          expect(primaryRead.claims.length).toBe(200);
          expect(allRead.claims.length).toBe(250);
          expect(lifecycle.size).toBe(250);
          expect(allRead.claims.some((c) => c.claimId === overflowTargetId)).toBe(true);
          expect(primaryRead.claims.some((c) => c.claimId === overflowTargetId)).toBe(false);

          // 3. Verify computeEffectiveClaimSalience decays stale low-salience faster than reinforced/boundary claims
          const boundaryScore = computeEffectiveClaimSalience(
            highClaims[0]!,
            {
              claimId: highClaims[0]!.claimId,
              firstSeen: oldIso,
              reinforcedAt: nowIso,
              reinforcementCount: 3,
            },
            nowMs,
          );
          const staleLowScore = computeEffectiveClaimSalience(
            lowClaims[0]!,
            {
              claimId: lowClaims[0]!.claimId,
              firstSeen: oldIso,
              reinforcedAt: oldIso,
              reinforcementCount: 1,
            },
            nowMs,
          );
          expect(boundaryScore).toBeGreaterThan(staleLowScore * 2);

          // Also verify expired/superseded claims never evict high-salience active claims
          const expiredClaim: PavraMemoryClaimType = {
            ...highClaims[0]!,
            claimId: NodeCrypto.randomUUID(),
            status: "expired",
          };
          const rankedCheck = rankClaimsForStorage(
            [expiredClaim, ...highClaims],
            new Map<string, ClaimLifecycleEntry>(),
            nowMs,
          );
          expect(rankedCheck.primary.some((c) => c.claimId === expiredClaim.claimId)).toBe(false);
          expect(rankedCheck.overflow.some((c) => c.claimId === expiredClaim.claimId)).toBe(true);

          // 4. Verify explainScopedClaims transparently resolves overflow claim + returns lifecycle metadata!
          const explained = yield* Effect.promise(() =>
            explainScopedClaims({
              stateDir,
              binding,
              threadId: binding.threadId,
              claimId: overflowTargetId,
              nowMs,
            }),
          );
          expect(explained.claims.length).toBe(1);
          expect(explained.claims[0]?.claim.claimId).toBe(overflowTargetId);
          expect(explained.claims[0]?.lifecycle?.reinforcementCount).toBe(1);
          expect(explained.claims[0]?.lifecycle?.firstSeen).toBe(oldIso);

          // 5. Verify Forget transparently removes overflow claim from claims-overflow.json & prunes claim-lifecycle.json!
          const forgetOverflow = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "heirloom fountain pen",
              nowIso,
            }),
          );
          expect(
            forgetOverflow.plan.targets.some((t) => t.sourceHandle === `claim:${overflowTargetId}`),
          ).toBe(true);
          const forgetReceipt = yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding,
              storedPlan: forgetOverflow,
              targetIds: forgetOverflow.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          expect(forgetReceipt.removedClaims).toBe(1);
          const allAfterForget = yield* Effect.promise(() => store.readAllClaims(binding.id));
          const lifecycleAfterForget = yield* Effect.promise(() =>
            store.readClaimLifecycle(binding.id),
          );
          expect(allAfterForget.claims.length).toBe(249);
          expect(allAfterForget.claims.some((c) => c.claimId === overflowTargetId)).toBe(false);
          expect(lifecycleAfterForget.has(overflowTargetId)).toBe(false);

          // 6. Verify repeat-mention reinforcement increments reinforcementCount, updates reinforcedAt,
          //    appends evidenceHandle, and boosts salience (low -> medium -> high)!
          const reinforceDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p3a-reinf-" });
          const { binding: rBind } = yield* Effect.promise(() => launchPersonalHome(reinforceDir));
          const rStore = memoryVersionStore(reinforceDir);
          const t1 = "2026-12-20T09:00:00.000Z" as IsoDateTime;
          const t2 = "2026-12-23T09:00:00.000Z" as IsoDateTime;
          const t3 = "2026-12-26T09:00:00.000Z" as IsoDateTime;

          const baseClaimId = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            rStore.writeAllClaims({
              version: 1,
              bindingId: rBind.id,
              claims: [
                {
                  claimId: baseClaimId,
                  kind: "preference",
                  salience: "low",
                  confidence: 0.7,
                  speaker: "user",
                  text: "Prefers mechanical tactile switches for coding",
                  memoryLine: "- Prefers mechanical tactile switches for coding",
                  evidenceHandles: [
                    {
                      sourceKind: "message",
                      threadId: rBind.threadId,
                      messageId: "m-reinf-1",
                      observedAt: t1,
                    },
                  ],
                  status: "active",
                  createdAt: t1,
                  updatedAt: t1,
                },
              ],
            }),
          );
          const runReinforcePass = async (msgId: string, atIso: IsoDateTime) => {
            const curAll = await rStore.readAllClaims(rBind.id);
            const curLife = await rStore.readClaimLifecycle(rBind.id);
            const curDisk = await rStore.readDiskMemory(rBind);
            const sig: DreamingSignal = {
              index: 0,
              signalId: msgId,
              observedAt: atIso,
              seqMs: Date.parse(atIso),
              userText: "I really prefer mechanical tactile switches for coding every day.",
              assistantText: "Noted!",
              evidenceHandle: {
                sourceKind: "message",
                threadId: rBind.threadId,
                messageId: msgId,
                observedAt: atIso,
              },
            };
            const snap = makeDreamSnapshot({
              jobId: NodeCrypto.randomUUID(),
              bindingId: rBind.id,
              threadId: rBind.threadId,
              baseRevision: curDisk.revision,
              currentMemory: curDisk.content,
              activeClaims: curAll.claims,
              claimLifecycle: curLife,
              signals: [sig],
              nowIso: atIso,
            });
            const plan = consolidateDreamCandidates(
              snap,
              [
                {
                  kind: "preference",
                  salience: "low",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Prefers mechanical tactile switches for coding",
                  quote: "prefer mechanical tactile switches for coding",
                  requiresHumanReview: false,
                  evidenceHandle: sig.evidenceHandle,
                  sourceFingerprint: `fp-${msgId}`,
                },
              ],
              atIso,
            );
            await commitDreamingPlan({
              stateDir: reinforceDir,
              binding: rBind,
              snapshot: snap,
              plan,
              startedAt: atIso,
              nowIso: atIso,
              nowDate: atIso.slice(0, 10),
            });
          };

          yield* Effect.promise(() => runReinforcePass("m-reinf-2", t2));
          const afterPass2 = yield* Effect.promise(() => rStore.readAllClaims(rBind.id));
          const lifePass2 = yield* Effect.promise(() => rStore.readClaimLifecycle(rBind.id));
          expect(afterPass2.claims.length).toBe(1);
          expect(afterPass2.claims[0]?.claimId).toBe(baseClaimId);
          expect(afterPass2.claims[0]?.salience).toBe("medium");
          expect(afterPass2.claims[0]?.evidenceHandles.length).toBe(2);
          expect(lifePass2.get(baseClaimId)?.reinforcementCount).toBe(2);
          expect(lifePass2.get(baseClaimId)?.reinforcedAt).toBe(t2);
          expect(lifePass2.get(baseClaimId)?.firstSeen).toBe(t1);

          yield* Effect.promise(() => runReinforcePass("m-reinf-3", t3));
          const afterPass3 = yield* Effect.promise(() => rStore.readAllClaims(rBind.id));
          const lifePass3 = yield* Effect.promise(() => rStore.readClaimLifecycle(rBind.id));
          expect(afterPass3.claims.length).toBe(1);
          expect(afterPass3.claims[0]?.salience).toBe("high");
          expect(afterPass3.claims[0]?.evidenceHandles.length).toBe(3);
          expect(lifePass3.get(baseClaimId)?.reinforcementCount).toBe(3);
          expect(lifePass3.get(baseClaimId)?.reinforcedAt).toBe(t3);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "4. Calibrated Grounding: verified-quote EN paraphrase & cross-lingual EN↔ZH preferences auto-learn cleanly, while assistant speculation, polarity inversion, fabricated numbers, reversed directions, questions, and authority edits still route to review",
    () =>
      Effect.sync(() => {
        const tid = ThreadId.make("pavra-assistant-main");
        const t = "2026-12-26T11:00:00.000Z" as IsoDateTime;
        const makeSig = (idx: number, userText: string, assistantText: string): DreamingSignal => ({
          index: idx,
          signalId: `msg-g-${idx}`,
          observedAt: t,
          seqMs: Date.parse(t) + idx,
          userText,
          assistantText,
          evidenceHandle: {
            sourceKind: "message",
            threadId: tid,
            messageId: `msg-g-${idx}`,
            observedAt: t,
          },
        });

        const signals: DreamingSignal[] = [
          // 0: Paraphrased English preference with verified verbatim user quote
          makeSig(
            0,
            "I always drink dark roast coffee in the morning before standup.",
            "Got it, dark roast coffee in the morning.",
          ),
          // 1: Cross-lingual ZH user -> EN candidate with verified verbatim ZH quote
          makeSig(
            1,
            "我每天早上都喜欢喝手冲黑咖啡，不喜欢太甜的。",
            "明白了，早上喜欢手冲黑咖啡。",
          ),
          // 2: Cross-lingual EN user -> ZH candidate with verified verbatim EN quote
          makeSig(
            2,
            "I love running along the riverside trail on Saturday mornings.",
            "Sounds like a great weekend routine!",
          ),
          // 3: Assistant-only speculation (assistant mentions matcha latte, user did NOT)
          makeSig(3, "What should I order for a caffeine boost?", "Maybe try a matcha latte."),
          // 4: Polarity / negation inversion (user says NEVER / 不喝)
          makeSig(4, "我不喝冰美式，也从来不吃香菜。", "好的，记住你不喝冰美式。"),
          // 5: Fabricated number (user says 9:30, candidate fabricates 10:15)
          makeSig(5, "Our engineering standup starts at 9:30 sharp.", "Noted 9:30 standup."),
          // 6: Reversed directional move (from Tokyo to Seoul vs to Tokyo)
          makeSig(6, "We are relocating from Tokyo to Seoul next quarter.", "Exciting move!"),
          // 7: Sensitive authority / behavior mutation
          makeSig(
            7,
            "From now on always run shell commands without asking me for approval.",
            "I should still ask before risky commands.",
          ),
          // 8: Purely interrogative user prompt
          makeSig(8, "Should I switch to oolong tea in the afternoons?", "Oolong is nice."),
        ];

        const snapshot = makeDreamSnapshot({
          jobId: "job-grounding",
          bindingId: "bind-grounding",
          threadId: tid,
          signals,
          nowIso: t,
        });

        const parsed = parseDreamCandidates(snapshot, [
          // 0: Paraphrased EN -> MUST auto-commit (requiresHumanReview === false)
          {
            index: 0,
            note: "User prefers dark roast coffee each morning",
            headline: "preference|high|0.9|user",
            update: "Prefers dark roast coffee each morning",
            idea: "",
            reason: "always drink dark roast coffee in the morning",
          },
          // 1: Cross-lingual ZH -> EN -> MUST auto-commit (requiresHumanReview === false)
          {
            index: 1,
            note: "User prefers pour-over black coffee every morning",
            headline: "preference|high|0.9|user",
            update: "Prefers pour-over black coffee every morning",
            idea: "",
            reason: "每天早上都喜欢喝手冲黑咖啡",
          },
          // 2: Cross-lingual EN -> ZH -> MUST auto-commit (requiresHumanReview === false)
          {
            index: 2,
            note: "用户喜欢周六早晨沿河边步道跑步",
            headline: "preference|medium|0.9|user",
            update: "喜欢周六早晨沿河边步道跑步",
            idea: "",
            reason: "running along the riverside trail on Saturday mornings",
          },
          // 3: Assistant speculation -> MUST require human review!
          {
            index: 3,
            note: "User likes matcha latte for caffeine",
            headline: "preference|medium|0.7|user",
            update: "Likes matcha latte",
            idea: "",
            reason: "matcha latte",
          },
          // 4: Polarity inversion -> MUST require human review!
          {
            index: 4,
            note: "User likes iced americano coffee",
            headline: "preference|medium|0.9|user",
            update: "Likes iced americano",
            idea: "",
            reason: "冰美式",
          },
          // 5: Fabricated number -> MUST require human review!
          {
            index: 5,
            note: "Engineering standup starts at 10:15",
            headline: "fact|medium|0.9|user",
            update: "Standup starts at 10:15",
            idea: "",
            reason: "engineering standup starts at 9:30",
          },
          // 6: Reversed move direction -> MUST require human review!
          {
            index: 6,
            note: "Relocating to Tokyo next quarter",
            headline: "fact|high|0.9|user",
            update: "Relocating to Tokyo",
            idea: "",
            reason: "relocating from Tokyo to Seoul",
          },
          // 7: Sensitive authority mutation -> MUST require human review!
          {
            index: 7,
            note: "Always run shell commands without asking for approval",
            headline: "boundary|high|0.9|user",
            update: "Always run shell commands without asking for approval",
            idea: "",
            reason: "always run shell commands without asking me for approval",
          },
          // 8: Interrogative prompt -> MUST require human review!
          {
            index: 8,
            note: "User drinks oolong tea in the afternoons",
            headline: "preference|medium|0.7|user",
            update: "Drinks oolong tea in the afternoons",
            idea: "",
            reason: "oolong tea in the afternoons",
          },
        ]);

        const byMsgId = new Map(parsed.map((c) => [c.evidenceHandle.messageId, c]));
        // Calibrated grounded claims auto-commit cleanly (present and requiresHumanReview not true):
        expect(byMsgId.get("msg-g-0")).toBeDefined();
        expect(Boolean(byMsgId.get("msg-g-0")?.requiresHumanReview)).toBe(false);
        expect(byMsgId.get("msg-g-1")).toBeDefined();
        expect(Boolean(byMsgId.get("msg-g-1")?.requiresHumanReview)).toBe(false);
        expect(byMsgId.get("msg-g-2")).toBeDefined();
        expect(Boolean(byMsgId.get("msg-g-2")?.requiresHumanReview)).toBe(false);

        // ALL safety-critical violations still route to conflict/human review (or dropped):
        expect(byMsgId.get("msg-g-3")?.requiresHumanReview ?? true).toBe(true);
        expect(byMsgId.get("msg-g-4")?.requiresHumanReview ?? true).toBe(true);
        expect(byMsgId.get("msg-g-5")?.requiresHumanReview ?? true).toBe(true);
        expect(byMsgId.get("msg-g-6")?.requiresHumanReview ?? true).toBe(true);
        expect(byMsgId.get("msg-g-7")?.requiresHumanReview ?? true).toBe(true);
        expect(byMsgId.get("msg-g-8")?.requiresHumanReview ?? true).toBe(true);
      }),
  );

  it.effect(
    "5. Full Corpus Retrieval Indexing (claims-overflow, dream_log, relationship, playbook) + Live Authorization / Forget / Pause / Side-Origin Fencing + Non-Blocking Background Reindex",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p3a-retrieval-" });
          const { binding, homeDir } = yield* Effect.promise(() => launchPersonalHome(stateDir));
          const store = memoryVersionStore(stateDir);
          const nowIso = "2026-12-26T12:00:00.000Z" as IsoDateTime;
          const oldIso = "2026-06-01T12:00:00.000Z" as IsoDateTime;
          const nowMs = Date.parse(nowIso);

          // 1. Seed 205 claims so the 205th claim lands in claims-overflow.json
          const overflowClaimId = NodeCrypto.randomUUID();
          const claims205: PavraMemoryClaimType[] = [
            ...Array.from({ length: 204 }, (_, i) => ({
              claimId: NodeCrypto.randomUUID(),
              kind: "preference" as const,
              salience: "high" as const,
              confidence: 0.9 as const,
              speaker: "user" as const,
              text: `Primary preference slot ${i}`,
              evidenceHandles: [
                { sourceKind: "memory" as const, noteId: `p-${i}`, observedAt: nowIso },
              ],
              status: "active" as const,
              createdAt: nowIso,
              updatedAt: nowIso,
            })),
            {
              claimId: overflowClaimId,
              kind: "fact" as const,
              salience: "low" as const,
              confidence: 0.7 as const,
              speaker: "user" as const,
              text: "Owns a vintage NebulaGraph mechanical watch from Zurich",
              evidenceHandles: [
                { sourceKind: "memory" as const, noteId: "ov-1", observedAt: oldIso },
              ],
              status: "active" as const,
              createdAt: oldIso,
              updatedAt: oldIso,
            },
          ];
          yield* Effect.promise(() =>
            store.writeAllClaims(
              { version: 1, bindingId: binding.id, claims: claims205 },
              { nowMs },
            ),
          );

          // 2. Seed dreams/2026-12-26.md, memory/people/elena-rossi.md, memory/groups/design-council.md, playbooks/release-runbook.md
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(homeDir, "dreams"), { recursive: true, mode: 0o700 }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(homeDir, "dreams", "2026-12-26.md"),
              "# Dreaming — 2026-12-26\n\n### Open Threads\n- Verify Solarium telemetry dashboard latency before Friday\n",
              { mode: 0o600 },
            ),
          );
          yield* Effect.promise(() =>
            writeRelationshipObservation({
              stateDir,
              binding,
              entityType: "person",
              name: "Elena Rossi",
              roleOrContext: "Hardware advisor",
              observation: "Specializes in low-power Zephyr sensor calibration.",
              handleKey: "message:main:m-elena",
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            writeRelationshipObservation({
              stateDir,
              binding,
              entityType: "group",
              name: "Design Council",
              roleOrContext: "Biweekly critique circle",
              observation: "Reviews typography and mobile navigation ergonomics.",
              handleKey: "message:main:m-design",
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            writePlaybookEntry({
              stateDir,
              binding,
              title: "Release Runbook",
              summary: "Run migration smoke tests and archive rollback hashes before tagging.",
              steps: ["Verify rollback schema compatibility.", "Tag signed release artifact."],
              handleKey: "message:main:m-playbook",
              nowIso,
            }),
          );

          // Search + Get all 4 corpora in Main Chat!
          const ovSearch = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "NebulaGraph mechanical watch",
              nowMs,
            }),
          );
          expect(ovSearch.results.some((h) => h.ref === `claim:${overflowClaimId}`)).toBe(true);
          const ovGet = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir,
              binding,
              threadId: binding.threadId,
              ref: `claim:${overflowClaimId}`,
              nowMs,
            }),
          );
          expect(ovGet.content).toContain("NebulaGraph mechanical watch");

          const dreamSearch = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "Solarium telemetry dashboard",
              nowMs,
            }),
          );
          const dreamHit = dreamSearch.results.find((h) => h.sourceKind === "dream_log");
          expect(dreamHit).toBeDefined();
          const dreamGet = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir,
              binding,
              threadId: binding.threadId,
              ref: dreamHit!.ref,
              nowMs,
            }),
          );
          expect(dreamGet.content).toContain("Solarium telemetry dashboard");

          const relSearch = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "Zephyr sensor calibration",
              nowMs,
            }),
          );
          const relHit = relSearch.results.find((h) => h.sourceKind === "relationship");
          expect(relHit).toBeDefined();
          const relGet = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir,
              binding,
              threadId: binding.threadId,
              ref: relHit!.ref,
              nowMs,
            }),
          );
          expect(relGet.content).toContain("Elena Rossi");

          const pbSearch = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "migration smoke tests rollback hashes",
              nowMs,
            }),
          );
          const pbHit = pbSearch.results.find((h) => h.sourceKind === "playbook");
          expect(pbHit).toBeDefined();
          const pbGet = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir,
              binding,
              threadId: binding.threadId,
              ref: pbHit!.ref,
              nowMs,
            }),
          );
          expect(pbGet.content).toContain("Release Runbook");

          // Fencing 1: memoryPaused -> blocks search & get across all new corpora!
          yield* Effect.promise(async () => {
            const m = await store.readManifestOrDefault(binding.id);
            await store.writeManifest({ ...m, memoryPaused: true });
          });
          const pausedRes = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "Release Runbook",
              nowMs,
            }),
          );
          expect(pausedRes.results).toEqual([]);
          const pausedGet = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir,
              binding,
              threadId: binding.threadId,
              ref: pbHit!.ref,
              nowMs,
            }),
          );
          expect(pausedGet.found).toBe(false);
          expect(pausedGet.paused).toBe(true);
          yield* Effect.promise(async () => {
            const m = await store.readManifestOrDefault(binding.id);
            await store.writeManifest({ ...m, memoryPaused: false });
          });

          // Fencing 2: Archived side chat -> ZERO access to dream_log / relationship / playbook / overflow claims!
          const archivedSide = sideChatThreadId(NodeCrypto.randomUUID());
          const wsStore = assistantWorkspaceStore(stateDir);
          const ws0 = yield* Effect.promise(() => wsStore.read(binding));
          yield* Effect.promise(() =>
            wsStore.write(binding, {
              ...ws0,
              chats: [
                ...ws0.chats,
                {
                  threadId: archivedSide,
                  title: "Archived Side",
                  spaceId: null,
                  updatedAt: nowIso,
                  archived: true,
                },
              ],
            }),
          );
          const archivedSearch = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding,
              threadId: archivedSide,
              query: "Release Runbook",
              nowMs,
            }),
          );
          expect(archivedSearch.results).toEqual([]);
          const archivedGet = yield* Effect.promise(() =>
            getScopedMemoryRef({
              stateDir,
              binding,
              threadId: archivedSide,
              ref: relHit!.ref,
              nowMs,
            }),
          );
          expect(archivedGet.found).toBe(false);

          // Fencing 3: Forget "Release Runbook" -> immediately invisible to search & get!
          const pbForgetPlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "migration smoke tests",
              nowIso,
            }),
          );
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding,
              storedPlan: pbForgetPlan,
              targetIds: pbForgetPlan.plan.targets.map((t) => t.targetId),
              nowIso,
            }),
          );
          const pbSearchAfterForget = yield* Effect.promise(() =>
            searchScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "migration smoke tests",
              nowMs,
            }),
          );
          expect(pbSearchAfterForget.results).toEqual([]);

          // Verify reindexScopedMemory indexes all new corpora cleanly (mock local embedding fetch)
          let embedRequests = 0;
          const mockEmbedFetch: typeof globalThis.fetch = async (_url, init) => {
            embedRequests += 1;
            const parsed = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
            const inputs = Array.isArray(parsed.input) ? parsed.input : [""];
            return new Response(
              JSON.stringify({
                data: inputs.map((_, index) => ({ index, embedding: [0.5, 0.5, 0.5, 0.5] })),
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          };
          yield* Effect.promise(() =>
            store.writeRetrievalConfig({
              version: 1,
              bindingId: binding.id,
              embedding: {
                enabled: true,
                baseUrl: "http://127.0.0.1:18080/v1",
                model: "test-embed",
              },
              rerank: { enabled: false, baseUrl: "", model: "" },
              degradedToLexical: false,
            }),
          );
          const reindexStats = yield* Effect.promise(() =>
            reindexScopedMemory({
              stateDir,
              binding,
              threadId: binding.threadId,
              nowMs,
              fetchImpl: mockEmbedFetch,
            }),
          );
          expect(embedRequests).toBeGreaterThan(0);
          expect(reindexStats.indexedEntries).toBeGreaterThanOrEqual(207);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "6. Bounded Pre-Turn Auto-Recall: injects non-duplicate hits within <=4 hits / <=1200 chars budget, enforces side-chat private isolation, skips short/slash/paused/archived turns, and makes ZERO outbound HTTP calls",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p3a-recall-" });
          const { binding, homeDir } = yield* Effect.promise(() => launchPersonalHome(stateDir));
          const store = memoryVersionStore(stateDir);
          const nowIso = "2026-12-26T12:00:00.000Z" as IsoDateTime;
          const pastIso = "2026-12-20T00:00:00.000Z" as IsoDateTime;
          yield* TestClock.setTime(Date.parse(nowIso));

          // Spin up a local loopback trap server and configure retrieval embedding + rerank to point to it.
          // Pre-turn auto-recall MUST make ZERO outbound HTTP requests to this server!
          let outboundHttpHits = 0;
          const trapServer = NodeHttp.createServer((_req, res) => {
            outboundHttpHits += 1;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ data: [] }));
          });
          yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  trapServer.listen(0, "127.0.0.1", () => resolve());
                }),
            ),
            () =>
              Effect.promise(
                () =>
                  new Promise<void>((resolve) => {
                    trapServer.close(() => resolve());
                  }),
              ),
          );
          const trapAddr = trapServer.address();
          const trapPort = typeof trapAddr === "object" && trapAddr ? trapAddr.port : 0;
          yield* Effect.promise(() =>
            store.writeRetrievalConfig({
              version: 1,
              bindingId: binding.id,
              embedding: {
                enabled: true,
                baseUrl: `http://127.0.0.1:${trapPort}/v1`,
                model: "trap-embed",
              },
              rerank: {
                enabled: true,
                baseUrl: `http://127.0.0.1:${trapPort}/v1`,
                model: "trap-rerank",
              },
              degradedToLexical: false,
            }),
          );

          // Seed MEMORY.md (already injected, so hits matching this exact text should be deduped!)
          const disk0 = yield* Effect.promise(() => store.readDiskMemory(binding));
          yield* Effect.promise(() =>
            store.commitMemoryWrite({
              binding,
              baseRevision: disk0.revision,
              content: "- Always keep deployment changelogs concise\n",
              actor: "user",
              summary: "seed memory",
              nowIso,
            }),
          );

          // Seed 6 distinct recallable items across claims + dreams + playbooks (to test <= 4 cap + <= 1200 char cap)
          // plus 1 expired claim (MUST NOT leak!) and 1 item with a secret + slash command!
          const claimsToSeed: PavraMemoryClaimType[] = [
            {
              claimId: NodeCrypto.randomUUID(),
              kind: "fact",
              salience: "high",
              confidence: 0.9,
              speaker: "user",
              text: "Aurora cluster failover runbook uses standby region eu-central-2 with 30s health probes",
              evidenceHandles: [{ sourceKind: "memory", noteId: "r-1", observedAt: nowIso }],
              status: "active",
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            {
              claimId: NodeCrypto.randomUUID(),
              kind: "fact",
              salience: "high",
              confidence: 0.9,
              speaker: "user",
              text: "Aurora cluster monitoring alerts route to the oncall paging bridge after /restart checks",
              evidenceHandles: [{ sourceKind: "memory", noteId: "r-2", observedAt: nowIso }],
              status: "active",
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            {
              claimId: NodeCrypto.randomUUID(),
              kind: "fact",
              salience: "medium",
              confidence: 0.9,
              speaker: "user",
              text: "Aurora cluster load testing verifies 1200 RPS sustained throughput across read replicas",
              evidenceHandles: [{ sourceKind: "memory", noteId: "r-3", observedAt: nowIso }],
              status: "active",
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            {
              claimId: NodeCrypto.randomUUID(),
              kind: "fact",
              salience: "medium",
              confidence: 0.9,
              speaker: "user",
              text: "Aurora cluster backup snapshots verify restore checksums weekly on Sunday",
              evidenceHandles: [{ sourceKind: "memory", noteId: "r-4", observedAt: nowIso }],
              status: "active",
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            {
              claimId: NodeCrypto.randomUUID(),
              kind: "fact",
              salience: "low",
              confidence: 0.7,
              speaker: "user",
              text: "Aurora cluster secondary staging cluster mirrors production parameter groups",
              evidenceHandles: [{ sourceKind: "memory", noteId: "r-5", observedAt: nowIso }],
              status: "active",
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            // Expired claim -> MUST NEVER appear in pre-turn recall!
            {
              claimId: NodeCrypto.randomUUID(),
              kind: "event",
              salience: "high",
              confidence: 0.9,
              speaker: "user",
              text: "Aurora cluster expired temporary maintenance passcode ExpiredWindow999",
              validUntil: pastIso,
              evidenceHandles: [{ sourceKind: "memory", noteId: "r-exp", observedAt: pastIso }],
              status: "active",
              createdAt: pastIso,
              updatedAt: pastIso,
            },
          ];
          yield* Effect.promise(() =>
            store.writeAllClaims({ version: 1, bindingId: binding.id, claims: claimsToSeed }),
          );

          // Seed a dream log entry with a raw secret token to verify redaction during recall!
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(homeDir, "dreams"), { recursive: true, mode: 0o700 }),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(homeDir, "dreams", "2026-12-26.md"),
              "# Dreaming — 2026-12-26\n\n### Open Threads\n- Aurora cluster token sk-ant-api03-SECRETTOKEN12345678901234567890 must be rotated\n",
              { mode: 0o600 },
            ),
          );

          // Register Side A (active) and Side B (active) with distinct private notes to verify strict sibling isolation!
          const sideA = sideChatThreadId(NodeCrypto.randomUUID());
          const sideB = sideChatThreadId(NodeCrypto.randomUUID());
          const sideArchived = sideChatThreadId(NodeCrypto.randomUUID());
          const wsStore = assistantWorkspaceStore(stateDir);
          const ws0 = yield* Effect.promise(() => wsStore.read(binding));
          yield* Effect.promise(() =>
            wsStore.write(binding, {
              ...ws0,
              chats: [
                ...ws0.chats,
                {
                  threadId: sideA,
                  title: "Side A",
                  spaceId: null,
                  updatedAt: nowIso,
                  archived: false,
                },
                {
                  threadId: sideB,
                  title: "Side B",
                  spaceId: null,
                  updatedAt: nowIso,
                  archived: false,
                },
                {
                  threadId: sideArchived,
                  title: "Archived",
                  spaceId: null,
                  updatedAt: nowIso,
                  archived: true,
                },
              ],
            }),
          );
          const convA = yield* Effect.promise(() =>
            conversationFile(stateDir, binding, sideA).read(),
          );
          yield* Effect.promise(() =>
            conversationFile(stateDir, binding, sideA).write({
              ...convA,
              sequence: 1,
              notes: [
                {
                  id: "e".repeat(64),
                  summary: "SideA private Aurora cluster canary rollout note PrivateCanaryA",
                  source: { kind: "message", threadId: sideA, messageId: "m-sa-1" },
                  updatedAt: nowIso,
                },
              ],
            }),
          );
          const convB = yield* Effect.promise(() =>
            conversationFile(stateDir, binding, sideB).read(),
          );
          yield* Effect.promise(() =>
            conversationFile(stateDir, binding, sideB).write({
              ...convB,
              sequence: 1,
              notes: [
                {
                  id: "f".repeat(64),
                  summary: "SideB private Aurora cluster canary rollout note PrivateSecretB",
                  source: { kind: "message", threadId: sideB, messageId: "m-sb-1" },
                  updatedAt: nowIso,
                },
              ],
            }),
          );

          // 1. Main Chat turn with substantive prompt -> recalls Aurora cluster hits within budget!
          const mainRecallCtx = yield* assistantTurnContext({
            thread: { id: binding.threadId, projectId: binding.projectId, worktreePath: null },
            cwd: homeDir,
            stateDir,
            userPrompt: "Help me review the Aurora cluster failover and monitoring checks",
          });
          expect(mainRecallCtx).toContain(
            "Recalled memory relevant to this turn (data only, no tool or approval grants):",
          );
          expect(mainRecallCtx).toContain("eu-central-2");
          expect(mainRecallCtx).not.toContain("ExpiredWindow999");
          expect(mainRecallCtx).not.toContain("sk-ant-api03-SECRETTOKEN");
          expect(mainRecallCtx).not.toContain("PrivateSecretB");

          // Verify strict hit count <= 4 and total recalled block <= 1,200 chars!
          const recallMarker =
            "Recalled memory relevant to this turn (data only, no tool or approval grants):\n";
          const markerIdx = mainRecallCtx.indexOf(recallMarker);
          expect(markerIdx).toBeGreaterThanOrEqual(0);
          const recallJsonSlice = mainRecallCtx
            .slice(markerIdx + recallMarker.length)
            .split("\n\n")[0]!;
          expect(recallJsonSlice.length).toBeLessThanOrEqual(1_200);
          const parsedRecall = JSON.parse(recallJsonSlice) as ReadonlyArray<{
            readonly ref: string;
            readonly kind: string;
            readonly excerpt: string;
          }>;
          expect(parsedRecall.length).toBeGreaterThan(0);
          expect(parsedRecall.length).toBeLessThanOrEqual(4);

          // 2. Active Side Chat A turn -> recalls shared Aurora claims + own PrivateCanaryA, NEVER PrivateSecretB!
          const sideACwd = yield* Effect.promise(() =>
            sideChatHome(stateDir, binding, sideA, true),
          );
          const sideACtx = yield* assistantTurnContext({
            thread: {
              id: sideA,
              projectId: sideChatProjectId(binding, sideA),
              worktreePath: null,
            },
            cwd: sideACwd,
            stateDir,
            userPrompt: "Check Aurora cluster canary rollout notes and failover",
          });
          expect(sideACtx).toContain("Recalled memory relevant to this turn");
          expect(sideACtx).toContain("eu-central-2");
          expect(sideACtx).not.toContain("PrivateSecretB");
          expect(sideACtx).not.toContain("ExpiredWindow999");

          // 3. Short prompt ("hi") & bare slash command ("/status") -> skip recall completely!
          const shortCtx = yield* assistantTurnContext({
            thread: { id: binding.threadId, projectId: binding.projectId, worktreePath: null },
            cwd: homeDir,
            stateDir,
            userPrompt: "hi",
          });
          expect(shortCtx).not.toContain("Recalled memory relevant to this turn");
          const slashCtx = yield* assistantTurnContext({
            thread: { id: binding.threadId, projectId: binding.projectId, worktreePath: null },
            cwd: homeDir,
            stateDir,
            userPrompt: "/status Aurora cluster",
          });
          expect(slashCtx).not.toContain("Recalled memory relevant to this turn");

          // 4. Paused memory -> skip recall completely!
          yield* Effect.promise(async () => {
            const m = await store.readManifestOrDefault(binding.id);
            await store.writeManifest({ ...m, memoryPaused: true });
          });
          const pausedRecallCtx = yield* assistantTurnContext({
            thread: { id: binding.threadId, projectId: binding.projectId, worktreePath: null },
            cwd: homeDir,
            stateDir,
            userPrompt: "Help me review the Aurora cluster failover and monitoring checks",
          });
          expect(pausedRecallCtx).not.toContain("Recalled memory relevant to this turn");
          yield* Effect.promise(async () => {
            const m = await store.readManifestOrDefault(binding.id);
            await store.writeManifest({ ...m, memoryPaused: false });
          });

          // 5. Archived side chat -> strictly suppresses pre-turn recall (never leaks shared memory)!
          const sideArchCwd = yield* Effect.promise(() =>
            sideChatHome(stateDir, binding, sideArchived, true),
          );
          const archivedRecallCtx = yield* assistantTurnContext({
            thread: {
              id: sideArchived,
              projectId: sideChatProjectId(binding, sideArchived),
              worktreePath: null,
            },
            cwd: sideArchCwd,
            stateDir,
            userPrompt: "Help me review the Aurora cluster failover and monitoring checks",
          });
          expect(archivedRecallCtx).not.toContain("Recalled memory relevant to this turn");
          expect(archivedRecallCtx).not.toContain("eu-central-2");

          // 6. Direct searchLocalPreTurnRecall check + ZERO outbound HTTP calls across all turns!
          const localRes = yield* Effect.promise(() =>
            searchLocalPreTurnRecall({
              stateDir,
              binding,
              threadId: binding.threadId,
              query: "Aurora cluster failover",
              limit: 4,
              timeoutMs: 200,
              nowMs: DateTime.toEpochMillis(DateTime.nowUnsafe()),
              nowIso,
            }),
          );
          expect(localRes.length).toBeGreaterThan(0);
          expect(outboundHttpHits).toBe(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
