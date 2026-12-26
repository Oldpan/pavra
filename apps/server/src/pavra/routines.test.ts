// oxlint-disable effecttsgo/node-builtin-import -- Verify real private routine files, permissions, symlinks and hardlinks on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_ROUTINE_LIMITS,
  PAVRA_ROUTINE_TEXT_MAX,
  PavraRoutineSpec,
  PavraRoutineUpdate,
} from "@t3tools/contracts/pavraRoutines";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { nextRepeatAt } from "./goalTracking.ts";
import type { PavraNetwork } from "./network.ts";
import {
  applyRoutineChange,
  boundMachinesOf,
  completeRoutineRun,
  nextDueRoutineAt,
  projectSnapshot,
  proposeRoutine,
  pruneCoordinatorSelfTargets,
  routineDispatchRequestId,
  type BoundMachine,
} from "./routinesLogic.ts";
import {
  defaultStoredRoutines,
  routinesPaths,
  routinesStore,
  validateStoredRoutines,
  validRoutineSchedule,
  type StoredRoutines,
} from "./routinesStore.ts";

const BINDING_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_BINDING = "00000000-0000-4000-8000-000000000002";
const MAIN = ThreadId.make("pavra-assistant-main");
const SIDE = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
const ROUTINE_1 = "11111111-1111-4111-8111-111111111111";
const ROUTINE_2 = "22222222-2222-4222-8222-222222222222";
const COORDINATOR_ID = "0".repeat(64);
const MACHINE_A = "a".repeat(64);
const REVOKED_MEMBER = "c".repeat(64);
const TASK_1 = "1".repeat(64);
const BASE_NOW = "2026-10-30T06:00:00.000Z";
const FIRST_SLOT = "2026-10-31T05:30:00.000Z";

const MACHINES: ReadonlyMap<string, BoundMachine> = new Map([
  [MACHINE_A, { id: MACHINE_A, name: "Mac" }],
]);

const decodeSpec = Schema.decodeUnknownSync(PavraRoutineSpec, {
  errors: "first",
  onExcessProperty: "error",
});
const decodeUpdate = Schema.decodeUnknownSync(PavraRoutineUpdate, {
  errors: "first",
  onExcessProperty: "error",
});

const tempRoots: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-routines-unit-"));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

function makeUuid(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

describe("Pavra routines contracts, store and pure logic", () => {
  it("acknowledges only the current failed dispatch in its own chat and preserves the run", () => {
    const stored: StoredRoutines = {
      ...defaultStoredRoutines(BINDING_ID),
      routines: [
        {
          threadId: MAIN,
          id: ROUTINE_1,
          machineId: REVOKED_MEMBER,
          machineName: "OldMac",
          text: "Review reports",
          schedule: { startAt: FIRST_SLOT, repeat: "daily", timeZone: "UTC" },
          nextAt: FIRST_SLOT,
          paused: true,
          runs: [{ at: BASE_NOW, taskId: null, outcome: "failed" }],
        },
      ],
    };
    const ack = { action: "acknowledge", id: ROUTINE_1, at: BASE_NOW } as const;
    expect(applyRoutineChange(stored, SIDE, ack, false, MACHINES, FIRST_SLOT).ok).toBe(false);
    expect(
      applyRoutineChange(stored, MAIN, { ...ack, at: FIRST_SLOT }, false, MACHINES, FIRST_SLOT).ok,
    ).toBe(false);
    const result = applyRoutineChange(stored, MAIN, ack, false, MACHINES, FIRST_SLOT);
    if (!result.ok) throw new Error(result.message);
    expect(result.next.routines[0]?.runs).toEqual([
      { at: BASE_NOW, taskId: null, outcome: "failed", acknowledged: true },
    ]);
    expect(result.next.routines[0]?.paused).toBe(true);
    expect(applyRoutineChange(result.next, MAIN, ack, false, MACHINES, FIRST_SLOT)).toMatchObject({
      ok: true,
      changed: false,
    });
  });

  it("exposes member-only targets, cleans coordinator self records safely, and preserves slot idempotency across pause/save/resume", async () => {
    const schedule = { startAt: FIRST_SLOT, timeZone: "Asia/Shanghai", repeat: "daily" as const };

    // boundMachinesOf returns the coordinator itself plus all bound members (never non-coordinator).
    const coordinatorNet = {
      version: 1,
      id: COORDINATOR_ID,
      name: "Spark",
      role: "coordinator",
      members: [
        { id: COORDINATOR_ID, name: "Spark" },
        { id: MACHINE_A, name: "Mac" },
      ],
    } as unknown as PavraNetwork;
    const bound = boundMachinesOf(coordinatorNet);
    expect([...bound.keys()]).toEqual([COORDINATOR_ID, MACHINE_A]);
    expect(bound.has(COORDINATOR_ID)).toBe(true);
    expect([
      ...boundMachinesOf({ ...coordinatorNet, members: [] } as unknown as PavraNetwork).keys(),
    ]).toEqual([COORDINATOR_ID]);
    expect(
      boundMachinesOf({ ...coordinatorNet, role: "member", members: [] } as unknown as PavraNetwork)
        .size,
    ).toBe(0);
    expect(boundMachinesOf(null).size).toBe(0);

    // Propose rejects revoked member even when retrying an already-stored proposal.
    const proposedMember = proposeRoutine(
      defaultStoredRoutines(BINDING_ID),
      MAIN,
      { machineId: MACHINE_A, text: "Check Mac", schedule, requestId: "revoked-retry" },
      MACHINES,
      BASE_NOW,
    );
    if (!proposedMember.ok) throw new Error(proposedMember.message);
    expect(
      proposeRoutine(
        proposedMember.next,
        MAIN,
        { machineId: MACHINE_A, text: "Check Mac", schedule, requestId: "revoked-retry" },
        new Map(),
        BASE_NOW,
      ).ok,
    ).toBe(false);

    // Legacy file with coordinator self routines/proposals/pendingDispatch + bound & revoked member records.
    const selfPendingId = routineDispatchRequestId(BINDING_ID, MAIN, ROUTINE_1, FIRST_SLOT);
    const memberPendingId = routineDispatchRequestId(BINDING_ID, SIDE, ROUTINE_2, FIRST_SLOT);
    const legacyStored: StoredRoutines = {
      version: 1,
      bindingId: BINDING_ID,
      revisions: { [MAIN]: 3, [SIDE]: 2 },
      routines: [
        {
          threadId: MAIN,
          id: ROUTINE_1,
          machineId: COORDINATOR_ID,
          machineName: "Spark",
          text: "Legacy self routine",
          schedule,
          nextAt: FIRST_SLOT,
          paused: false,
          runs: [],
          pendingDispatch: {
            slotAt: FIRST_SLOT,
            requestId: selfPendingId,
            machineId: COORDINATOR_ID,
            text: "Legacy self routine",
            startedAt: FIRST_SLOT,
          },
        },
        {
          threadId: MAIN,
          id: ROUTINE_2,
          machineId: MACHINE_A,
          machineName: "Mac",
          text: "Member routine with stale self pending",
          schedule,
          nextAt: FIRST_SLOT,
          paused: false,
          runs: [],
          pendingDispatch: {
            slotAt: FIRST_SLOT,
            requestId: selfPendingId,
            machineId: COORDINATOR_ID,
            text: "Stale self intent",
            startedAt: FIRST_SLOT,
          },
        },
        {
          threadId: SIDE,
          id: ROUTINE_1,
          machineId: REVOKED_MEMBER,
          machineName: "OldMac",
          text: "Revoked member routine",
          schedule,
          nextAt: FIRST_SLOT,
          paused: false,
          runs: [],
        },
        {
          threadId: SIDE,
          id: ROUTINE_2,
          machineId: MACHINE_A,
          machineName: "Mac",
          text: "Healthy member routine with pending",
          schedule,
          nextAt: FIRST_SLOT,
          paused: false,
          runs: [],
          pendingDispatch: {
            slotAt: FIRST_SLOT,
            requestId: memberPendingId,
            machineId: MACHINE_A,
            text: "Healthy member routine with pending",
            startedAt: FIRST_SLOT,
          },
        },
      ],
      proposals: [
        {
          threadId: MAIN,
          fingerprint: "1".repeat(64),
          proposal: {
            id: "2".repeat(64),
            machineId: COORDINATOR_ID,
            machineName: "Spark",
            text: "Legacy self proposal",
            schedule,
            createdAt: BASE_NOW,
          },
        },
        {
          threadId: SIDE,
          fingerprint: "3".repeat(64),
          proposal: {
            id: "4".repeat(64),
            machineId: REVOKED_MEMBER,
            machineName: "OldMac",
            text: "Revoked member proposal",
            schedule,
            createdAt: BASE_NOW,
          },
        },
      ],
      receipts: [],
    };

    // Legacy file loads via store.read, is rejected on forbidden write, and cleans cleanly.
    const stateDir = await makeTempDir();
    const store = routinesStore(stateDir);
    const binding = { id: BINDING_ID };
    expect(validateStoredRoutines(legacyStored, BINDING_ID)).toBe(true);
    expect(validateStoredRoutines(legacyStored, BINDING_ID, COORDINATOR_ID)).toBe(false);
    await store.write(binding, legacyStored);
    await expect(
      store.write(binding, legacyStored, { forbiddenMachineId: COORDINATOR_ID }),
    ).rejects.toThrow("Invalid private routines data.");
    expect(await store.read(binding)).toEqual(legacyStored);

    const cleaned = pruneCoordinatorSelfTargets(legacyStored, COORDINATOR_ID);
    expect(cleaned).not.toBe(legacyStored);
    expect(validateStoredRoutines(cleaned, BINDING_ID, COORDINATOR_ID)).toBe(true);
    // Only MAIN had coordinator self records; SIDE revision stays untouched.
    expect(cleaned.revisions).toEqual({ [MAIN]: 4, [SIDE]: 2 });
    expect(cleaned.routines.map((row) => [row.threadId, row.id, row.machineId])).toEqual([
      [MAIN, ROUTINE_2, MACHINE_A],
      [SIDE, ROUTINE_1, REVOKED_MEMBER],
      [SIDE, ROUTINE_2, MACHINE_A],
    ]);
    // Member routine's self pendingDispatch was stripped; SIDE member's pendingDispatch was kept.
    expect(cleaned.routines[0]?.pendingDispatch).toBeUndefined();
    expect(cleaned.routines[2]?.pendingDispatch?.requestId).toBe(memberPendingId);
    // Only self proposal removed; revoked member proposal kept.
    expect(cleaned.proposals.map((entry) => entry.proposal.machineId)).toEqual([REVOKED_MEMBER]);
    // Cleanup is idempotent and persists with forbiddenMachineId guard.
    expect(pruneCoordinatorSelfTargets(cleaned, COORDINATOR_ID)).toBe(cleaned);
    await store.write(binding, cleaned, { forbiddenMachineId: COORDINATOR_ID });

    // Pausing a routine with pendingDispatch preserves lastDispatchedRequestId; resuming under
    // backward clock skew advances past that already-attempted slot instead of re-arming it.
    const paused = applyRoutineChange(
      cleaned,
      SIDE,
      { action: "pause", id: ROUTINE_2 },
      false,
      MACHINES,
      BASE_NOW,
    );
    if (!paused.ok) throw new Error(paused.message);
    const pausedRow = paused.next.routines.find(
      (row) => row.threadId === SIDE && row.id === ROUTINE_2,
    );
    expect(pausedRow?.paused).toBe(true);
    expect(pausedRow?.pendingDispatch).toBeUndefined();
    expect(pausedRow?.lastDispatchedRequestId).toBe(memberPendingId);

    const resumedUnderSkew = applyRoutineChange(
      paused.next,
      SIDE,
      { action: "resume", id: ROUTINE_2 },
      false,
      MACHINES,
      BASE_NOW,
    );
    if (!resumedUnderSkew.ok) throw new Error(resumedUnderSkew.message);
    const resumedRow = resumedUnderSkew.next.routines.find(
      (row) => row.threadId === SIDE && row.id === ROUTINE_2,
    );
    expect(resumedRow?.paused).toBe(false);
    expect(resumedRow?.nextAt).toBe("2026-11-01T05:30:00.000Z");

    // Rescheduling via save while pendingDispatch exists clears pendingDispatch and keeps its key.
    const rescheduled = applyRoutineChange(
      cleaned,
      SIDE,
      {
        action: "save",
        id: ROUTINE_2,
        machineId: MACHINE_A,
        text: "Rescheduled",
        schedule: {
          startAt: "2026-11-02T05:30:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "daily",
        },
        confirmed: true,
      },
      false,
      MACHINES,
      BASE_NOW,
    );
    if (!rescheduled.ok) throw new Error(rescheduled.message);
    const rescheduledRow = rescheduled.next.routines.find(
      (row) => row.threadId === SIDE && row.id === ROUTINE_2,
    );
    expect(rescheduledRow?.pendingDispatch).toBeUndefined();
    expect(rescheduledRow?.lastDispatchedRequestId).toBe(memberPendingId);
    expect(rescheduledRow?.nextAt).toBe("2026-11-02T05:30:00.000Z");
  });
  it("enforces contract schemas, confirmation flags and strict excess property checks", () => {
    const validSchedule = {
      startAt: FIRST_SLOT,
      timeZone: "America/New_York",
      repeat: "daily" as const,
    };
    const decoded = decodeSpec({
      machineId: MACHINE_A,
      text: "  Check nightly build status  ",
      schedule: validSchedule,
    });
    expect(decoded.text).toBe("Check nightly build status");

    for (const badSpec of [
      { machineId: "not-hex", text: "Check", schedule: validSchedule },
      { machineId: "A".repeat(64), text: "Check", schedule: validSchedule },
      { machineId: MACHINE_A, text: "   \n  ", schedule: validSchedule },
      {
        machineId: MACHINE_A,
        text: "x".repeat(PAVRA_ROUTINE_TEXT_MAX + 1),
        schedule: validSchedule,
      },
      {
        machineId: MACHINE_A,
        text: "Check\u0000build",
        schedule: validSchedule,
      },
      {
        machineId: MACHINE_A,
        text: "Check",
        schedule: { ...validSchedule, repeat: "once" },
      },
    ]) {
      expect(() => decodeSpec(badSpec)).toThrow();
    }

    // Save requires confirmed: true; pause/resume reject text or other excess properties.
    expect(() =>
      decodeUpdate({
        threadId: MAIN,
        revision: 0,
        change: {
          action: "save",
          id: ROUTINE_1,
          machineId: MACHINE_A,
          text: "Check",
          schedule: validSchedule,
          confirmed: false,
        },
      }),
    ).toThrow();
    expect(() =>
      decodeUpdate({
        threadId: MAIN,
        revision: 0,
        change: {
          action: "save",
          id: ROUTINE_1,
          machineId: MACHINE_A,
          text: "Check",
          schedule: validSchedule,
        },
      }),
    ).toThrow();
    for (const action of ["pause", "resume"] as const) {
      expect(() =>
        decodeUpdate({
          threadId: MAIN,
          revision: 0,
          change: {
            action,
            id: ROUTINE_1,
            text: "Injected task text",
          },
        }),
      ).toThrow();
    }
    expect(() =>
      decodeUpdate({
        threadId: MAIN,
        revision: -1,
        change: { action: "pause", id: ROUTINE_1 },
      }),
    ).toThrow();
  });

  it("handles IANA DST fall-back, spring-forward, weekly cadence and invalid schedules", () => {
    for (const bad of [
      { startAt: FIRST_SLOT, timeZone: "Invalid/City", repeat: "daily" as const },
      { startAt: FIRST_SLOT, timeZone: "+08:00", repeat: "daily" as const },
      { startAt: FIRST_SLOT, timeZone: "../etc", repeat: "daily" as const },
      { startAt: "2027-02-31T12:00:00.000Z", timeZone: "UTC", repeat: "daily" as const },
      { startAt: "2026-10-31T05:30:00+00:00", timeZone: "UTC", repeat: "daily" as const },
    ]) {
      expect(validRoutineSchedule(bad)).toBe(false);
    }

    // Fall-back DST: America/New_York repeats 01:00-02:00 on 2026-11-01.
    const fallDaily = {
      startAt: "2026-10-31T05:30:00.000Z",
      timeZone: "America/New_York",
      repeat: "daily" as const,
    };
    expect(validRoutineSchedule(fallDaily)).toBe(true);
    expect(nextRepeatAt(fallDaily, "2026-10-31T05:30:00.000Z")).toBe("2026-11-01T05:30:00.000Z");
    expect(nextRepeatAt(fallDaily, "2026-11-01T05:30:00.000Z")).toBe("2026-11-02T06:30:00.000Z");

    // Spring-forward DST: America/New_York jumps 02:00 -> 03:00 on 2026-03-08.
    const springDaily = {
      startAt: "2026-03-07T14:00:00.000Z",
      timeZone: "America/New_York",
      repeat: "daily" as const,
    };
    expect(validRoutineSchedule(springDaily)).toBe(true);
    expect(nextRepeatAt(springDaily, "2026-03-07T14:00:00.000Z")).toBe("2026-03-08T13:00:00.000Z");

    // Non-existent local wall time 02:30 during spring-forward still advances monotonically.
    const springGap = {
      startAt: "2026-03-07T07:30:00.000Z",
      timeZone: "America/New_York",
      repeat: "daily" as const,
    };
    expect(validRoutineSchedule(springGap)).toBe(true);
    const mar8 = nextRepeatAt(springGap, "2026-03-07T07:30:00.000Z");
    expect(mar8).not.toBeNull();
    expect(mar8! > "2026-03-07T07:30:00.000Z").toBe(true);
    expect(nextRepeatAt(springGap, mar8!)).toBe("2026-03-09T06:30:00.000Z");

    // Weekly across DST fall-back keeps Saturday 01:30 local wall time.
    const weeklyDst = {
      startAt: "2026-10-31T05:30:00.000Z",
      timeZone: "America/New_York",
      repeat: "weekly" as const,
    };
    expect(nextRepeatAt(weeklyDst, "2026-10-31T05:30:00.000Z")).toBe("2026-11-07T06:30:00.000Z");
  });

  it("reads and writes private v1 files safely and fails closed on tampering, links or bad permissions", async () => {
    const stateDir = await makeTempDir();
    const store = routinesStore(stateDir);
    const binding = { id: BINDING_ID };

    const empty = await store.read(binding);
    expect(empty).toEqual(defaultStoredRoutines(BINDING_ID));

    const saved = applyRoutineChange(
      empty,
      MAIN,
      {
        action: "save",
        id: ROUTINE_1,
        machineId: MACHINE_A,
        text: "SECRET-ROUTINE-PAYLOAD",
        schedule: { startAt: FIRST_SLOT, timeZone: "Asia/Shanghai", repeat: "daily" },
        confirmed: true,
      },
      false,
      MACHINES,
      BASE_NOW,
    );
    if (!saved.ok) throw new Error(saved.message);
    await store.write(binding, saved.next);

    const paths = routinesPaths(stateDir, BINDING_ID);
    const stat = await NodeFSP.lstat(paths.file);
    expect(stat.mode & 0o777).toBe(0o600);
    const dirStat = await NodeFSP.lstat(paths.directory);
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(await store.read(binding)).toEqual(saved.next);

    // Foreign binding file is rejected.
    await expect(store.read({ id: OTHER_BINDING })).resolves.toEqual(
      defaultStoredRoutines(OTHER_BINDING),
    );
    await NodeFSP.copyFile(paths.file, routinesPaths(stateDir, OTHER_BINDING).file);
    await NodeFSP.chmod(routinesPaths(stateDir, OTHER_BINDING).file, 0o600);
    await expect(store.read({ id: OTHER_BINDING })).rejects.toThrow(
      "Invalid private routines data.",
    );

    // World-readable file is rejected.
    await NodeFSP.chmod(paths.file, 0o644);
    await expect(store.read(binding)).rejects.toThrow("Invalid private routines data.");
    await NodeFSP.chmod(paths.file, 0o600);

    // Hardlink (nlink > 1) is rejected.
    const hardlink = NodePath.join(paths.directory, "extra-link.json");
    await NodeFSP.link(paths.file, hardlink);
    await expect(store.read(binding)).rejects.toThrow("Invalid private routines data.");
    await NodeFSP.unlink(hardlink);

    // Corrupt JSON / excess property fails closed without leaking stored text.
    const raw = await NodeFSP.readFile(paths.file, "utf8");
    const tampered = raw.replace('"version":1', '"version":1,"injected":true');
    await NodeFSP.writeFile(paths.file, tampered, { mode: 0o600 });
    const err = await store.read(binding).catch((cause: unknown) => cause);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("SECRET-ROUTINE-PAYLOAD");

    // Symlinked file is rejected.
    const target = NodePath.join(stateDir, "outside.json");
    await NodeFSP.writeFile(target, raw, { mode: 0o600 });
    await NodeFSP.unlink(paths.file);
    await NodeFSP.symlink(target, paths.file);
    await expect(store.read(binding)).rejects.toThrow("Invalid private routines data.");

    // Symlinked routines directory is rejected.
    const realDir = NodePath.join(stateDir, "real-routines");
    await NodeFSP.mkdir(realDir, { mode: 0o700 });
    await NodeFSP.rm(paths.directory, { recursive: true, force: true });
    await NodeFSP.symlink(realDir, paths.directory);
    await expect(store.read(binding)).rejects.toThrow("Invalid private routines data.");
  });

  it("enforces per-chat limits, bounded 12-run history, activeTaskId retention and store invariants", () => {
    const schedule = { startAt: FIRST_SLOT, timeZone: "Asia/Shanghai", repeat: "daily" as const };
    let stored: StoredRoutines = defaultStoredRoutines(BINDING_ID);

    for (let i = 0; i < PAVRA_ROUTINE_LIMITS.items; i += 1) {
      const res = applyRoutineChange(
        stored,
        MAIN,
        {
          action: "save",
          id: makeUuid(i + 1),
          machineId: MACHINE_A,
          text: `Task ${i + 1}`,
          schedule,
          confirmed: true,
        },
        false,
        MACHINES,
        BASE_NOW,
      );
      if (!res.ok) throw new Error(res.message);
      stored = res.next;
    }
    expect(validateStoredRoutines(stored, BINDING_ID)).toBe(true);
    // 33rd routine in MAIN is rejected, updating existing succeeds, SIDE has independent quota.
    expect(
      applyRoutineChange(
        stored,
        MAIN,
        {
          action: "save",
          id: makeUuid(PAVRA_ROUTINE_LIMITS.items + 1),
          machineId: MACHINE_A,
          text: "Overflow",
          schedule,
          confirmed: true,
        },
        false,
        MACHINES,
        BASE_NOW,
      ).ok,
    ).toBe(false);
    expect(
      applyRoutineChange(
        stored,
        MAIN,
        {
          action: "save",
          id: makeUuid(1),
          machineId: MACHINE_A,
          text: "Updated 1",
          schedule,
          confirmed: true,
        },
        false,
        MACHINES,
        BASE_NOW,
      ).ok,
    ).toBe(true);
    expect(
      applyRoutineChange(
        stored,
        SIDE,
        {
          action: "save",
          id: makeUuid(1),
          machineId: MACHINE_A,
          text: "Side task",
          schedule,
          confirmed: true,
        },
        false,
        MACHINES,
        BASE_NOW,
      ).ok,
    ).toBe(true);

    // Bounded 12-run history retains activeTaskId even after 15 skipped runs push the submitted run out.
    let single = defaultStoredRoutines(BINDING_ID);
    const created = applyRoutineChange(
      single,
      MAIN,
      {
        action: "save",
        id: ROUTINE_1,
        machineId: MACHINE_A,
        text: "Nightly test",
        schedule,
        confirmed: true,
      },
      false,
      MACHINES,
      BASE_NOW,
    );
    if (!created.ok) throw new Error(created.message);
    single = completeRoutineRun(created.next, MAIN, ROUTINE_1, {
      run: { at: FIRST_SLOT, taskId: TASK_1, outcome: "submitted" },
      nextAt: "2026-11-01T05:30:00.000Z",
      activeTaskId: TASK_1,
      lastDispatchedRequestId: routineDispatchRequestId(BINDING_ID, MAIN, ROUTINE_1, FIRST_SLOT),
    });
    const baseAt = DateTime.makeUnsafe("2026-11-01T05:30:00.000Z");
    for (let i = 0; i < 15; i += 1) {
      const at = DateTime.formatIso(DateTime.add(baseAt, { days: i }));
      const nextAt = DateTime.formatIso(DateTime.add(baseAt, { days: i + 1 }));
      single = completeRoutineRun(single, MAIN, ROUTINE_1, {
        run: { at, taskId: null, outcome: "skipped" },
        nextAt,
      });
    }
    expect(validateStoredRoutines(single, BINDING_ID)).toBe(true);
    const snap = projectSnapshot(single, MAIN, MACHINES);
    expect(snap.items[0]?.runs).toHaveLength(PAVRA_ROUTINE_LIMITS.runs);
    expect(snap.items[0]!.runs[0]!.at > snap.items[0]!.runs[1]!.at).toBe(true);
    expect(single.routines[0]?.activeTaskId).toBe(TASK_1);

    // Per-chat proposal limit (8) and store integrity checks.
    let propStore = defaultStoredRoutines(BINDING_ID);
    for (let i = 0; i < PAVRA_ROUTINE_LIMITS.proposals; i += 1) {
      const res = proposeRoutine(
        propStore,
        MAIN,
        { machineId: MACHINE_A, text: `Prop ${i}`, schedule, requestId: `req-${i}` },
        MACHINES,
        BASE_NOW,
      );
      if (!res.ok) throw new Error(res.message);
      propStore = res.next;
    }
    expect(
      proposeRoutine(
        propStore,
        MAIN,
        { machineId: MACHINE_A, text: "Prop extra", schedule, requestId: "req-extra" },
        MACHINES,
        BASE_NOW,
      ).ok,
    ).toBe(false);
    // Proposals alone never wake the scheduler.
    expect(nextDueRoutineAt(propStore)).toBe(Infinity);

    // Invalid store invariants rejected: submitted with null taskId, skipped with taskId, paused with pendingDispatch.
    const r = single.routines[0]!;
    expect(
      validateStoredRoutines(
        {
          ...single,
          routines: [{ ...r, runs: [{ at: FIRST_SLOT, taskId: null, outcome: "submitted" }] }],
        },
        BINDING_ID,
      ),
    ).toBe(false);
    expect(
      validateStoredRoutines(
        {
          ...single,
          routines: [{ ...r, runs: [{ at: FIRST_SLOT, taskId: TASK_1, outcome: "skipped" }] }],
        },
        BINDING_ID,
      ),
    ).toBe(false);
    expect(
      validateStoredRoutines(
        {
          ...single,
          routines: [
            {
              ...r,
              paused: true,
              pendingDispatch: {
                slotAt: FIRST_SLOT,
                requestId: "routine-" + TASK_1,
                machineId: MACHINE_A,
                text: "Check",
                startedAt: FIRST_SLOT,
              },
            },
          ],
        },
        BINDING_ID,
      ),
    ).toBe(false);
    // Distinct dispatch requestId per chat and slot, and always <= 150 chars.
    const kMain = routineDispatchRequestId(BINDING_ID, MAIN, ROUTINE_1, FIRST_SLOT);
    const kSide = routineDispatchRequestId(BINDING_ID, SIDE, ROUTINE_1, FIRST_SLOT);
    const kOtherRoutine = routineDispatchRequestId(BINDING_ID, MAIN, ROUTINE_2, FIRST_SLOT);
    const kNextSlot = routineDispatchRequestId(
      BINDING_ID,
      MAIN,
      ROUTINE_1,
      "2026-11-01T05:30:00.000Z",
    );
    expect(new Set([kMain, kSide, kOtherRoutine, kNextSlot]).size).toBe(4);
    expect(kMain.length).toBeLessThanOrEqual(150);
  });
});
