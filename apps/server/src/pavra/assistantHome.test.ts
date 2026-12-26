// oxlint-disable effecttsgo/node-builtin-import -- Real filesystem semantics are the contract here.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PAVRA_MEMORY_CHARS, PAVRA_MEMORY_LINES } from "@t3tools/contracts/pavraAssistant";
import { PAVRA_SIDE_CHAT_PREFIX } from "@t3tools/contracts/pavraWorkspace";
import {
  assistantHome,
  ensureLocalDirectory,
  newBinding,
  sideChatHome,
  sideChatProjectId,
  workerHome,
  workerSandboxRoot,
} from "./assistantHome.ts";
import { assistantWorkspaceStore } from "./assistantWorkspace.ts";
import { editorId, sharedFile } from "./journalStore.ts";
import {
  AssistantContextDeliveryTracker,
  assistantTurnContext,
  assistantTurnContextDelivery,
} from "./turnContext.ts";

const homes: string[] = [];
async function temporaryHome() {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-memory-"));
  homes.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    homes.splice(0).map((root) => NodeFSP.rm(root, { recursive: true, force: true })),
  );
});

it("reopens one binding, preserves manual edits and rejects a stale second client", async () => {
  const root = await temporaryHome();
  const files = assistantHome(root);
  expect(await files.readBinding()).toBeNull();
  const binding = await files.initialize();
  const initial = await files.readMemory(binding);
  expect(initial.content).toBe("");
  const fromMac = await files.saveMemory(binding, initial.revision, "Prefer short replies.");
  expect(fromMac.conflict).toBe(false);
  const phone = assistantHome(root);
  expect(await phone.initialize()).toEqual(binding);
  const stale = await phone.saveMemory(binding, initial.revision, "Stale edit");
  expect(stale).toEqual({ ...fromMac, conflict: true });
  const file = NodePath.join(files.directory(binding), "MEMORY.md");
  await NodeFSP.writeFile(file, "Updated by a file tool.");
  const changed = await phone.saveMemory(binding, fromMac.revision, "Outdated");
  expect(changed.conflict).toBe(true);
  expect(changed.content).toEqual("Updated by a file tool.");
  expect((await phone.saveMemory(binding, changed.revision, "")).content).toBe("");
  expect((await files.readMemory(binding)).content).toBe("");
  await expect(
    NodeFSP.stat(NodePath.join(files.directory(binding), "notes")),
  ).resolves.toBeDefined();
  await expect(
    NodeFSP.stat(NodePath.join(files.directory(binding), "playbooks")),
  ).resolves.toBeDefined();
});

it("keeps the index small and never follows a replacement MEMORY.md link", async () => {
  const root = await temporaryHome();
  const files = assistantHome(root);
  const binding = await files.initialize();
  const { revision } = await files.readMemory(binding);
  for (const oversized of [
    "a".repeat(PAVRA_MEMORY_CHARS + 1),
    "a\n".repeat(PAVRA_MEMORY_LINES + 1),
  ]) {
    await expect(files.saveMemory(binding, revision, oversized)).rejects.toThrow(/limit/i);
  }
  if (NodePath.sep === "\\") return;
  const outside = NodePath.join(root, "elsewhere");
  await NodeFSP.writeFile(outside, "private");
  const file = NodePath.join(files.directory(binding), "MEMORY.md");
  await NodeFSP.unlink(file);
  await NodeFSP.symlink(outside, file);
  await expect(files.readMemory(binding)).rejects.toThrow();
  await expect(files.saveMemory(binding, revision, "overwrite")).rejects.toThrow();
  expect(await NodeFSP.readFile(outside, "utf8")).toBe("private");
});

it.effect("leaves a native restart untouched and loads current notes if its session is lost", () =>
  Effect.gen(function* () {
    const stateDir = yield* Effect.promise(temporaryHome);
    const home = assistantHome(stateDir);
    const binding = yield* Effect.promise(home.initialize);
    const cwd = home.directory(binding);
    const turn = {
      stateDir,
      cwd,
      thread: { id: binding.threadId, projectId: binding.projectId, worktreePath: null },
      nativeRestart: true,
    };
    const memory = yield* Effect.promise(() => home.readMemory(binding));
    expect(yield* assistantTurnContext(turn, { replacement: false })).toBe("");
    // A loaded ACP session can fail at startTurn, after the initial resume decision.
    yield* Effect.promise(() => home.saveMemory(binding, memory.revision, "New preference"));
    const replacement = yield* assistantTurnContext(turn, { replacement: true });
    expect(replacement).toContain("You are Pavra");
    expect(replacement).toContain("New preference");
    expect(replacement).not.toContain("pavra_task");
    expect(yield* assistantTurnContext({ ...turn, cwd: stateDir }, { replacement: true })).toBe("");
  }),
);

it.effect("refuses the old personal memory after binding its host as a member", () =>
  Effect.gen(function* () {
    const stateDir = yield* Effect.promise(temporaryHome);
    const home = assistantHome(stateDir);
    const binding = yield* Effect.promise(home.initialize);
    const turn = {
      stateDir,
      cwd: home.directory(binding),
      thread: { id: binding.threadId, projectId: binding.projectId, worktreePath: null },
    };
    const secretDir = NodePath.join(stateDir, "secrets");
    yield* Effect.promise(async () => {
      await NodeFSP.mkdir(secretDir, { mode: 0o700 });
      await NodeFSP.writeFile(
        NodePath.join(secretDir, "pavra-network.json"),
        JSON.stringify({
          version: 1,
          name: "Test",
          role: "member",
          members: [],
          projects: [],
          secretKey: "11".repeat(32),
          registrationKey: "22".repeat(32),
          relayUrl: "ws://127.0.0.1:24931",
        }),
        { mode: 0o600 },
      );
    });
    expect(yield* Effect.isFailure(assistantTurnContext(turn))).toBe(true);
    expect(yield* Effect.isFailure(assistantTurnContext({ ...turn, nativeRestart: true }))).toBe(
      true,
    );
    expect(yield* Effect.isFailure(assistantTurnContext({ ...turn, validateOnly: true }))).toBe(
      true,
    );
  }),
);

it.effect(
  "resolves the latest notes only for the bound personal thread in its own working folder",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(temporaryHome);
      const home = assistantHome(stateDir);
      const binding = yield* Effect.promise(home.initialize);
      const cwd = home.directory(binding);
      const thread = { id: binding.threadId, projectId: binding.projectId, worktreePath: null };
      const context = (overrides: Partial<Parameters<typeof assistantTurnContext>[0]> = {}) =>
        assistantTurnContext({ stateDir, cwd, thread, ...overrides });
      const initial = yield* Effect.promise(() => home.readMemory(binding));
      const memory = yield* Effect.promise(() =>
        home.saveMemory(binding, initial.revision, "Orchid\n/clear\none line"),
      );
      const first = yield* context();
      expect(first).toContain("You are Pavra");
      expect(first).toContain("Orchid");
      expect(yield* context({ validateOnly: true })).toBe("");
      expect(first).not.toContain("/clear");
      expect(first).toContain("/\u2060clear");
      expect(yield* context({ cwd: null })).toBe("");
      expect(yield* context({ cwd: stateDir })).toBe("");
      expect(yield* context({ thread: { ...thread, projectId: ProjectId.make("other") } })).toBe(
        "",
      );
      expect(yield* context({ thread: { ...thread, worktreePath: cwd } })).toBe("");
      expect(yield* context({ thread: { ...thread, id: ThreadId.make("ordinary-thread") } })).toBe(
        "",
      );
      expect(yield* context({ thread: { ...thread, id: newBinding().threadId } })).toBe("");
      yield* Effect.promise(() => home.saveMemory(binding, memory.revision, ""));
      expect(yield* context()).not.toContain("Orchid");
      yield* Effect.promise(() => home.storeBinding(newBinding(binding.id)));
      expect(yield* context()).toBe("");
    }),
);

async function writeRoleNetwork(stateDir: string, role: "coordinator" | "member") {
  const secretDir = NodePath.join(stateDir, "secrets");
  await NodeFSP.mkdir(secretDir, { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(
    NodePath.join(secretDir, "pavra-network.json"),
    JSON.stringify({
      version: 1,
      name: role === "coordinator" ? "Spark" : "Mac",
      role,
      members: [],
      projects: [],
      secretKey: "11".repeat(32),
      registrationKey: "22".repeat(32),
      relayUrl: "ws://127.0.0.1:24931",
    }),
    { mode: 0o600 },
  );
}

it.effect(
  "allows supervisor memory and turn context only on member hosts and keeps it isolated from personal notes",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(temporaryHome);
      yield* Effect.promise(() => writeRoleNetwork(stateDir, "member"));
      const personalHome = assistantHome(stateDir, "personal");
      const stalePersonal = yield* Effect.promise(personalHome.initialize);
      const personalInitial = yield* Effect.promise(() => personalHome.readMemory(stalePersonal));
      yield* Effect.promise(() =>
        personalHome.saveMemory(stalePersonal, personalInitial.revision, "PRIVATE_PERSONAL_SECRET"),
      );

      const supervisorHome = assistantHome(stateDir, "supervisor");
      const binding = yield* Effect.promise(supervisorHome.initialize);
      const cwd = supervisorHome.directory(binding);
      expect(cwd).not.toBe(personalHome.directory(stalePersonal));
      expect(cwd.startsWith(NodePath.join(stateDir, "pavra", "supervisors"))).toBe(true);
      const initial = yield* Effect.promise(() => supervisorHome.readMemory(binding));
      const saved = yield* Effect.promise(() =>
        supervisorHome.saveMemory(binding, initial.revision, "Member supervisor note\n/clear"),
      );

      const thread = { id: binding.threadId, projectId: binding.projectId, worktreePath: null };
      const context = (
        overrides: Partial<Parameters<typeof assistantTurnContext>[0]> = {},
        options?: Parameters<typeof assistantTurnContext>[1],
      ) => assistantTurnContext({ stateDir, cwd, thread, ...overrides }, options);

      const prompt = yield* context();
      expect(prompt).toContain("You are the Pavra supervisor for this machine");
      expect(prompt).toContain("pavra_task projects or status");
      expect(prompt).not.toContain("assign");
      expect(prompt).not.toContain("report");
      expect(prompt).toContain("Member supervisor note");
      expect(prompt).not.toContain("/clear");
      expect(prompt).toContain("/\u2060clear");
      expect(prompt).not.toContain("PRIVATE_PERSONAL_SECRET");
      expect(prompt).not.toContain("pavra_goal");
      expect(prompt).not.toContain("pavra_reminder");
      expect(prompt).not.toContain("pavra_routine");
      expect(prompt).not.toContain("displayName");

      expect(yield* context({ validateOnly: true })).toBe("");
      expect(yield* context({ nativeRestart: true }, { replacement: false })).toBe("");
      yield* Effect.promise(() =>
        supervisorHome.saveMemory(binding, saved.revision, "Updated supervisor note"),
      );
      const replaced = yield* context({ nativeRestart: true }, { replacement: true });
      expect(replaced).toContain("Updated supervisor note");

      expect(yield* Effect.isFailure(context({ cwd: null }))).toBe(true);
      expect(yield* Effect.isFailure(context({ cwd: stateDir }))).toBe(true);
      expect(
        yield* Effect.isFailure(
          context({ thread: { ...thread, projectId: ProjectId.make("other") } }),
        ),
      ).toBe(true);
      expect(yield* Effect.isFailure(context({ thread: { ...thread, worktreePath: cwd } }))).toBe(
        true,
      );
      expect(
        yield* Effect.isFailure(
          context({
            thread: { ...thread, id: newBinding(undefined, "supervisor").threadId },
          }),
        ),
      ).toBe(true);

      // Stale personal binding on the member remains refused in every turn mode.
      const staleTurn = {
        stateDir,
        cwd: personalHome.directory(stalePersonal),
        thread: {
          id: stalePersonal.threadId,
          projectId: stalePersonal.projectId,
          worktreePath: null,
        },
      };
      expect(yield* Effect.isFailure(assistantTurnContext(staleTurn))).toBe(true);
      expect(
        yield* Effect.isFailure(assistantTurnContext({ ...staleTurn, validateOnly: true })),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(
          assistantTurnContext({ ...staleTurn, nativeRestart: true }, { replacement: false }),
        ),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(
          assistantTurnContext({ ...staleTurn, nativeRestart: true }, { replacement: true }),
        ),
      ).toBe(true);
    }),
);

it.effect(
  "refuses supervisor turn context on coordinator and unbound standalone hosts while serving personal context",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(temporaryHome);
      yield* Effect.promise(() => writeRoleNetwork(stateDir, "member"));
      const supervisorHome = assistantHome(stateDir, "supervisor");
      const supervisorBinding = yield* Effect.promise(supervisorHome.initialize);
      const supInit = yield* Effect.promise(() => supervisorHome.readMemory(supervisorBinding));
      yield* Effect.promise(() =>
        supervisorHome.saveMemory(supervisorBinding, supInit.revision, "STALE_SUPERVISOR_SECRET"),
      );
      const supervisorTurn = {
        stateDir,
        cwd: supervisorHome.directory(supervisorBinding),
        thread: {
          id: supervisorBinding.threadId,
          projectId: supervisorBinding.projectId,
          worktreePath: null,
        },
      };
      expect(yield* assistantTurnContext(supervisorTurn)).toContain("STALE_SUPERVISOR_SECRET");

      // Switch host to coordinator: stale supervisor binding must be refused in all modes,
      // while personal assistant serves coordination-only context without leaking supervisor notes.
      yield* Effect.promise(() => writeRoleNetwork(stateDir, "coordinator"));
      const personalHome = assistantHome(stateDir, "personal");
      const personalBinding = yield* Effect.promise(personalHome.initialize);
      const persInit = yield* Effect.promise(() => personalHome.readMemory(personalBinding));
      yield* Effect.promise(() =>
        personalHome.saveMemory(personalBinding, persInit.revision, "Coordinator note\n/clear"),
      );
      const personalTurn = {
        stateDir,
        cwd: personalHome.directory(personalBinding),
        thread: {
          id: personalBinding.threadId,
          projectId: personalBinding.projectId,
          worktreePath: null,
        },
      };

      expect(yield* Effect.isFailure(assistantTurnContext(supervisorTurn))).toBe(true);
      expect(
        yield* Effect.isFailure(assistantTurnContext({ ...supervisorTurn, validateOnly: true })),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(
          assistantTurnContext({ ...supervisorTurn, nativeRestart: true }, { replacement: false }),
        ),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(
          assistantTurnContext({ ...supervisorTurn, nativeRestart: true }, { replacement: true }),
        ),
      ).toBe(true);

      const coordinatorPrompt = yield* assistantTurnContext(personalTurn);
      expect(coordinatorPrompt).toContain("You are Pavra's personal assistant");
      expect(coordinatorPrompt).toContain("named workers");
      expect(coordinatorPrompt).toContain("no supervisor layer");
      expect(coordinatorPrompt).toContain("machines/projects/probe/readNotes");
      expect(coordinatorPrompt).toContain("machine-notes");
      expect(coordinatorPrompt).toContain("pavra_routine");
      expect(coordinatorPrompt).toContain("Do not claim a change until it succeeds.");
      expect(coordinatorPrompt).toContain("Use your file tools to remember or forget.");
      expect(coordinatorPrompt).toContain("Cancel only when the user asks.");
      expect(coordinatorPrompt).toContain("Only the user can approve a shared summary.");
      expect(coordinatorPrompt).toContain(
        "Clarify ambiguous times; startAt needs an offset or Z plus an IANA time zone.",
      );
      expect(coordinatorPrompt).toContain("Use a stable requestId on retries.");
      expect(coordinatorPrompt).toContain(
        "Routines need separate user authorization and may use agent quota on each run.",
      );
      expect(coordinatorPrompt).toContain("Coordinator note");
      expect(coordinatorPrompt).not.toContain("/clear");
      expect(coordinatorPrompt).toContain("/\u2060clear");
      expect(coordinatorPrompt).not.toContain("STALE_SUPERVISOR_SECRET");

      // Unbind back to standalone dev host: stale supervisor remains refused, personal drops task tools.
      yield* Effect.promise(() =>
        NodeFSP.unlink(NodePath.join(stateDir, "secrets", "pavra-network.json")),
      );
      expect(yield* Effect.isFailure(assistantTurnContext(supervisorTurn))).toBe(true);
      expect(
        yield* Effect.isFailure(assistantTurnContext({ ...supervisorTurn, validateOnly: true })),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(
          assistantTurnContext({ ...supervisorTurn, nativeRestart: true }, { replacement: false }),
        ),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(
          assistantTurnContext({ ...supervisorTurn, nativeRestart: true }, { replacement: true }),
        ),
      ).toBe(true);

      const standalonePrompt = yield* assistantTurnContext(personalTurn);
      expect(standalonePrompt).toContain("bound machines are unavailable");
      expect(standalonePrompt).not.toContain("pavra_task");
      expect(standalonePrompt).not.toContain("STALE_SUPERVISOR_SECRET");

      // Even without any supervisor.json binding on disk, supervisor-prefixed turns fail closed on standalone and coordinator.
      const unboundDir = yield* Effect.promise(temporaryHome);
      const forgedSupervisor = newBinding(undefined, "supervisor");
      const forgedTurn = {
        stateDir: unboundDir,
        cwd: unboundDir,
        thread: {
          id: forgedSupervisor.threadId,
          projectId: forgedSupervisor.projectId,
          worktreePath: null,
        },
      };
      expect(yield* Effect.isFailure(assistantTurnContext(forgedTurn))).toBe(true);
      yield* Effect.promise(() => writeRoleNetwork(unboundDir, "coordinator"));
      expect(yield* Effect.isFailure(assistantTurnContext(forgedTurn))).toBe(true);
    }),
);

it.effect(
  "creates sandbox worker homes outside stateDir with 0o700 and rejects loose-mode private directories",
  () =>
    Effect.gen(function* () {
      const baseDir = yield* Effect.promise(temporaryHome);
      const stateDir = NodePath.join(baseDir, "userdata");
      yield* Effect.promise(() => NodeFSP.mkdir(stateDir, { recursive: true, mode: 0o700 }));

      const workerId = "a".repeat(64);
      const sandbox = yield* Effect.promise(() => workerHome(baseDir, workerId, true));
      expect(sandbox).toBe(NodePath.join(workerSandboxRoot(baseDir), workerId));
      expect(sandbox.startsWith(stateDir)).toBe(false);
      if (NodePath.sep === "/") {
        const rootStat = yield* Effect.promise(() => NodeFSP.lstat(workerSandboxRoot(baseDir)));
        const workerStat = yield* Effect.promise(() => NodeFSP.lstat(sandbox));
        expect(rootStat.mode & 0o077).toBe(0);
        expect(workerStat.mode & 0o077).toBe(0);

        // Loosening permissions on a private directory causes ensureLocalDirectory(..., { privateMode: true }) to reject it.
        yield* Effect.promise(() => NodeFSP.chmod(sandbox, 0o755));
        yield* Effect.promise(() =>
          expect(ensureLocalDirectory(sandbox, false, { privateMode: true })).rejects.toThrow(
            /owner-only/i,
          ),
        );
      }
    }),
);

it.effect(
  "delivers assistantTurnContext in O(1) per live provider session with deltas on change, full re-injection on compaction/replacement, and caps confirmedSummaries at 12",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.promise(temporaryHome);
      yield* Effect.promise(() => writeRoleNetwork(stateDir, "coordinator"));
      const personalHome = assistantHome(stateDir, "personal");
      const binding = yield* Effect.promise(personalHome.initialize);
      const cwd = personalHome.directory(binding);
      const initMem = yield* Effect.promise(() => personalHome.readMemory(binding));
      const mem1 = yield* Effect.promise(() =>
        personalHome.saveMemory(binding, initMem.revision, "Initial memory line"),
      );

      // Seed 16 confirmed summaries (newest first, index 0..15) to verify personalContext caps to 12.
      const sharedStore = sharedFile(stateDir, binding);
      const baseShared = yield* Effect.promise(sharedStore.read);
      yield* Effect.promise(() =>
        sharedStore.write({
          ...baseShared,
          sequence: 1,
          shared: Array.from({ length: 16 }, (_, idx) => ({
            id: `11111111-1111-4111-8111-${String(idx + 1).padStart(12, "0")}`,
            summary: `Confirmed summary #${idx + 1}`,
            updatedAt: `2026-12-01T00:${String(16 - idx).padStart(2, "0")}:00.000Z`,
          })),
        }),
      );

      const turn = {
        stateDir,
        cwd,
        thread: { id: binding.threadId, projectId: binding.projectId, worktreePath: null },
      };
      const tracker = new AssistantContextDeliveryTracker();
      const sessionA = { threadId: binding.threadId, sessionKey: "session-a", compactionCount: 0 };

      // Turn 1: full compact context delivered, capped at 12 newest summaries.
      const turn1 = yield* assistantTurnContextDelivery(turn, {
        previous: tracker.previousFor(sessionA),
      });
      expect(turn1.kind).toBe("full");
      expect(turn1.text).toContain("You are Pavra's personal assistant");
      expect(turn1.text).toContain("Initial memory line");
      expect(turn1.text).toContain('Confirmed summary #1"');
      expect(turn1.text).toContain("Confirmed summary #12");
      expect(turn1.text).not.toContain("Confirmed summary #13");
      expect(turn1.text).not.toContain("Confirmed summary #16");
      expect(turn1.fingerprint).toBeDefined();
      tracker.record({ ...sessionA, fingerprint: turn1.fingerprint! });

      // Turn 2 (unchanged same live session — e.g. next user message or worker callback): 0 bytes!
      const turn2 = yield* assistantTurnContextDelivery(turn, {
        previous: tracker.previousFor(sessionA),
      });
      expect(turn2.kind).toBe("empty");
      expect(turn2.text).toBe("");
      expect(Buffer.byteLength(turn2.text, "utf8")).toBe(0);

      // Turn 3 (MEMORY.md changed): compact delta ONLY, no repeated role/planning boilerplate.
      yield* Effect.promise(() =>
        personalHome.saveMemory(binding, mem1.revision, "Updated memory line"),
      );
      const turn3 = yield* assistantTurnContextDelivery(turn, {
        previous: tracker.previousFor(sessionA),
      });
      expect(turn3.kind).toBe("delta");
      expect(turn3.text).toContain("[Updated Pavra context]");
      expect(turn3.text).toContain("Updated memory line");
      expect(turn3.text).not.toContain("You are Pavra's personal assistant");
      expect(turn3.text).not.toContain("pavra_goal");
      expect(Buffer.byteLength(turn3.text, "utf8")).toBeLessThan(
        Buffer.byteLength(turn1.text, "utf8") / 3,
      );
      tracker.record({ ...sessionA, fingerprint: turn3.fingerprint! });

      // Turn 4 (preferences changed): compact delta ONLY, no repeated MEMORY.md.
      const wsStore = assistantWorkspaceStore(stateDir);
      const ws0 = yield* Effect.promise(() => wsStore.read(binding));
      yield* Effect.promise(() =>
        wsStore.write(binding, {
          ...ws0,
          revision: ws0.revision + 1,
          displayName: "Pavra",
          preferences: "Prefer concise replies.",
        }),
      );
      const turn4 = yield* assistantTurnContextDelivery(turn, {
        previous: tracker.previousFor(sessionA),
      });
      expect(turn4.kind).toBe("delta");
      expect(turn4.text).toContain("Prefer concise replies.");
      expect(turn4.text).not.toContain("Updated memory line");
      expect(turn4.text).not.toContain("You are Pavra's personal assistant");
      tracker.record({ ...sessionA, fingerprint: turn4.fingerprint! });

      // Turn 5 (after compaction): compactionCount increments -> tracker misses -> full re-injection!
      const sessionACompacted = { ...sessionA, compactionCount: 1 };
      expect(tracker.previousFor(sessionACompacted)).toBeUndefined();
      const turn5 = yield* assistantTurnContextDelivery(turn, {
        previous: tracker.previousFor(sessionACompacted),
      });
      expect(turn5.kind).toBe("full");
      expect(turn5.text).toContain("You are Pavra's personal assistant");
      expect(turn5.text).toContain("Updated memory line");
      expect(turn5.text).toContain("Prefer concise replies.");
      tracker.record({ ...sessionACompacted, fingerprint: turn5.fingerprint! });

      // Turn 6 (session replacement): sessionKey changes -> tracker misses -> full re-injection!
      const sessionB = { threadId: binding.threadId, sessionKey: "session-b", compactionCount: 0 };
      expect(tracker.previousFor(sessionB)).toBeUndefined();
      const turn6 = yield* assistantTurnContextDelivery(turn, {
        previous: tracker.previousFor(sessionB),
        replacement: true,
      });
      expect(turn6.kind).toBe("full");
      expect(turn6.text).toContain("You are Pavra's personal assistant");
      tracker.record({ ...sessionB, isFull: true, fingerprint: turn6.fingerprint! });

      // Turn 7 (conversation rollback with same native sessionKey): rollbackEpoch change forces full resend!
      const sessionBRolledBack = { ...sessionB, rollbackEpoch: 1 };
      expect(tracker.previousFor(sessionBRolledBack)).toBeUndefined();
      const turn7 = yield* assistantTurnContextDelivery(turn, {
        previous: tracker.previousFor(sessionBRolledBack),
      });
      expect(turn7.kind).toBe("full");
      tracker.record({ ...sessionBRolledBack, isFull: true, fingerprint: turn7.fingerprint! });

      // Periodic full refresh for drivers without explicit compaction events (`cursor` / `acp` / `opencode`)
      // vs no arbitrary refresh for explicit compaction-reporting drivers (`claudeAgent` / `codex`).
      const silentDriverTracker = new AssistantContextDeliveryTracker({ maxEntries: 2 });
      const silentSession = {
        threadId: binding.threadId,
        sessionKey: "silent-session",
        compactionCount: 0,
        rollbackEpoch: 0,
        driver: "cursor",
      };
      const firstSilent = yield* assistantTurnContextDelivery(turn, {
        previous: silentDriverTracker.previousFor(silentSession),
      });
      expect(firstSilent.kind).toBe("full");
      silentDriverTracker.record({
        ...silentSession,
        isFull: true,
        fingerprint: firstSilent.fingerprint!,
      });
      // Turns 2..8 stay 0B empty (7/8 = 87.5% savings), then Turn 9 forces a full refresh!
      for (let turnIndex = 2; turnIndex <= 8; turnIndex += 1) {
        const nextSilent = yield* assistantTurnContextDelivery(turn, {
          previous: silentDriverTracker.previousFor(silentSession),
        });
        expect(nextSilent.kind).toBe("empty");
        silentDriverTracker.record({
          ...silentSession,
          isFull: false,
          fingerprint: nextSilent.fingerprint!,
        });
      }
      expect(silentDriverTracker.previousFor(silentSession)).toBeUndefined();
      const turn9Silent = yield* assistantTurnContextDelivery(turn, {
        previous: silentDriverTracker.previousFor(silentSession),
      });
      expect(turn9Silent.kind).toBe("full");

      // Explicit compaction-reporting driver (`codex`) stays cached beyond 8 turns without compaction.
      const codexSession = {
        threadId: ThreadId.make("pavra-assistant-codex"),
        sessionKey: "codex-session",
        compactionCount: 0,
        rollbackEpoch: 0,
        driver: "codex",
      };
      silentDriverTracker.record({
        ...codexSession,
        isFull: true,
        fingerprint: firstSilent.fingerprint!,
      });
      for (let i = 0; i < 12; i += 1) {
        expect(silentDriverTracker.previousFor(codexSession)).toBeDefined();
        silentDriverTracker.record({
          ...codexSession,
          isFull: false,
          fingerprint: firstSilent.fingerprint!,
        });
      }
      expect(silentDriverTracker.previousFor(codexSession)).toBeDefined();

      // Bounded LRU cap evicts oldest entries so deleted side chats never accumulate.
      expect(silentDriverTracker.size).toBe(2);
      silentDriverTracker.record({
        threadId: ThreadId.make("pavra-assistant-overflow"),
        sessionKey: "overflow",
        compactionCount: 0,
        isFull: true,
        fingerprint: firstSilent.fingerprint!,
      });
      expect(silentDriverTracker.size).toBe(2);
      expect(silentDriverTracker.previousFor(silentSession)).toBeUndefined();

      // Optional section removal (`page` detached) emits a compact cleared notice instead of empty "".
      const spaceRecord = {
        id: "22222222-2222-4222-8222-222222222222",
        title: "Trip notes",
        projectId: null,
        updatedAt: "2026-12-20T00:00:00.000Z" as const,
      };
      const sideChatId = ThreadId.make(
        `${PAVRA_SIDE_CHAT_PREFIX}${editorId(binding, spaceRecord)}`,
      );
      const sideDir = yield* Effect.promise(() =>
        sideChatHome(stateDir, binding, sideChatId, true),
      );
      const wsBeforePage = yield* Effect.promise(() => wsStore.read(binding));
      const bindingWithLaunched = { ...binding, launched: true };
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(stateDir, "pavra", "assistant.json"),
          JSON.stringify(bindingWithLaunched),
        ),
      );
      yield* Effect.promise(() =>
        wsStore.write(binding, {
          ...wsBeforePage,
          revision: wsBeforePage.revision + 1,
          spaces: [spaceRecord],
          chats: [
            {
              threadId: sideChatId,
              title: "Trip editor",
              spaceId: spaceRecord.id,
              updatedAt: "2026-12-20T00:00:00.000Z",
              archived: false,
            },
          ],
        }),
      );
      const sideTurn = {
        stateDir,
        cwd: sideDir,
        thread: {
          id: sideChatId,
          projectId: sideChatProjectId(binding, sideChatId),
          worktreePath: null,
        },
      };
      const sideTurn1 = yield* assistantTurnContextDelivery(sideTurn);
      expect(sideTurn1.kind).toBe("full");
      expect(sideTurn1.text).toContain("Trip notes");
      const wsAfterDetach = yield* Effect.promise(() => wsStore.read(binding));
      yield* Effect.promise(() =>
        wsStore.write(binding, {
          ...wsAfterDetach,
          revision: wsAfterDetach.revision + 1,
          spaces: [],
          chats: [
            {
              threadId: sideChatId,
              title: "Trip editor",
              spaceId: null,
              updatedAt: "2026-12-20T00:01:00.000Z",
              archived: false,
            },
          ],
        }),
      );
      const sideTurnAfterDetach = yield* assistantTurnContextDelivery(sideTurn, {
        previous: sideTurn1.fingerprint,
      });
      expect(sideTurnAfterDetach.kind).toBe("delta");
      expect(sideTurnAfterDetach.text).toContain("Space page detached");
    }),
);
