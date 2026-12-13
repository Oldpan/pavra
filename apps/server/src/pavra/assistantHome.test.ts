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
