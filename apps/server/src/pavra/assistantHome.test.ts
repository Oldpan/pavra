// oxlint-disable effecttsgo/node-builtin-import -- Real filesystem semantics are the contract here.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ProjectId, ThreadId, PAVRA_MEMORY_CHARS, PAVRA_MEMORY_LINES } from "@t3tools/contracts";
import { assistantHome, newBinding } from "./assistantHome.ts";
import { assistantTurnContext } from "./turnContext.ts";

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
      expect(prompt).toContain("pavra_task projects");
      expect(prompt).toContain(".pavra-output/<taskId>/");
      expect(prompt).toContain("report fileNames");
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
      expect(coordinatorPrompt).toContain("named worker threads");
      expect(coordinatorPrompt).toContain("no intermediate supervisor layer");
      expect(coordinatorPrompt).toContain("`machines`");
      expect(coordinatorPrompt).toContain("machine-notes");
      expect(coordinatorPrompt).toContain("pavra_routine");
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
      expect(standalonePrompt).toContain("Bound machines are unavailable");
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
