// oxlint-disable effecttsgo/node-builtin-import -- Exercise private file handles and complete transfers in disposable directories.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { PavraTaskDelivery, PavraTaskDetails } from "@t3tools/contracts/pavraAssistant";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as TestClock from "effect/testing/TestClock";
import { makeDeliveryCache } from "./PavraDeliveries.ts";
import { PAVRA_TASK_DELIVERY_CHUNK_BYTES as chunkSize } from "./taskLedger.ts";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});
const threadId = ThreadId.make("pavra-assistant-side-1");
const taskId = "3".repeat(64);
const deliveryId = "4".repeat(64);
const first = { threadId, taskId, deliveryId, offset: 0, saveCopy: true as const };
const last = { ...first, offset: chunkSize };
const payload = new Uint8Array(chunkSize + 11).fill(101);
const file: PavraTaskDelivery = {
  id: deliveryId,
  name: "build.apk",
  sizeBytes: payload.length,
  mimeType: "application/vnd.android.package-archive",
  sha256: NodeCrypto.createHash("sha256").update(payload).digest("hex"),
};

const harness = Effect.fn("TestDelivery.create")(function* () {
  const stateDir = yield* Effect.promise(() =>
    NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-selected-")),
  );
  directories.push(stateDir);
  const home = NodePath.join(stateDir, "pavra");
  const cache = NodePath.join(home, "deliveries");
  yield* Effect.promise(() => NodeFSP.mkdir(home, { mode: 0o700 }));
  const calls: number[] = [];
  const state = { active: true, corrupt: false, unlink: false, retire: false };
  const build = () =>
    makeDeliveryCache(
      stateDir,
      (caller) =>
        state.active && caller === threadId
          ? Effect.succeed("owner")
          : Effect.fail(new OrchestrationDispatchCommandError({ message: "gone" })),
      {
        details: (_, id) =>
          Effect.succeed<PavraTaskDetails>({
            id,
            text: "Build",
            status: "completed",
            result: "Done",
            machineName: state.unlink ? null : "Mac",
            workers: [],
            deliveries: id === taskId ? [file] : [],
          }),
        readDelivery: (_, __, ___, offset) =>
          Effect.sync(() => {
            calls.push(offset);
            if (state.retire) state.active = false;
            const data = payload.slice(offset, offset + chunkSize);
            if (state.corrupt) data[0] = 0;
            return { file, data };
          }),
      },
    );
  const service = yield* build();
  return {
    state,
    calls,
    cache,
    home,
    build,
    request: service.fetch,
    expire: service.expire,
    files: () => Effect.promise(() => NodeFSP.readdir(cache)),
  };
});

describe("Personal task delivery cache", () => {
  it.effect(
    "expires explicit and interrupted copies without another download or a scan on each tick",
    () =>
      Effect.gen(function* () {
        const h = yield* harness();
        yield* h.expire;
        expect(yield* Effect.promise(() => NodeFSP.readdir(h.home))).toEqual([]);
        yield* h.request(first);
        const now = Date.parse("2026-12-15T05:00:00.000Z");
        const age = () =>
          Effect.gen(function* () {
            const [name] = yield* h.files();
            yield* Effect.promise(() =>
              NodeFSP.utimes(NodePath.join(h.cache, name!), now / 1_000, now / 1_000),
            );
          });
        yield* age();
        yield* TestClock.setTime(now + 86_400_000);
        yield* h.expire;
        expect(yield* h.files()).toEqual([]);
        yield* TestClock.setTime(now);
        yield* h.request(first);
        yield* h.request(last);
        yield* age();
        const restart = yield* h.build();
        yield* restart.expire;
        expect(yield* h.files()).toHaveLength(1);
        yield* TestClock.setTime(now + 86_400_000);
        yield* restart.expire;
        expect(yield* h.files()).toEqual([]);
      }),
  );

  it.effect(
    "relays explicitly requested bytes without creating or reading a host copy by default",
    () =>
      Effect.gen(function* () {
        const h = yield* harness();
        const frame = { threadId, taskId, deliveryId, offset: 0 };
        expect((yield* h.request(frame)).data).toBe(Base64.encode(payload.subarray(0, chunkSize)));
        yield* h.request({ ...frame, offset: chunkSize });
        expect(yield* Effect.promise(() => NodeFSP.readdir(h.home))).toEqual([]);
        yield* h.request(first);
        yield* h.request(last);
        yield* h.request(frame);
        expect(h.calls).toEqual([0, chunkSize, 0, chunkSize, 0]);
        h.state.active = false;
        yield* h.request(frame).pipe(Effect.flip);
        yield* h.request(first).pipe(Effect.flip);
      }),
  );
  it.effect(
    "downloads only selected, sequential bytes, verifies before promotion, and reauthorizes cached files after restart",
    () =>
      Effect.gen(function* () {
        const h = yield* harness();
        expect(yield* Effect.promise(() => NodeFSP.readdir(h.home))).toEqual([]);
        for (const bad of [
          last,
          { ...first, offset: 7 },
          { ...first, taskId: "a".repeat(64) },
          { ...first, deliveryId: "a".repeat(64) },
          { ...first, threadId: ThreadId.make("pavra-assistant-main") },
          { ...first, threadId: ThreadId.make("pavra-supervisor-worker") },
        ]) {
          yield* h.request(bad).pipe(Effect.flip);
        }
        expect(h.calls).toEqual([]);
        const begin = yield* h.request(first);
        expect(begin.data).toBe(Base64.encode(payload.subarray(0, chunkSize)));
        expect(yield* h.files()).toMatchObject([expect.stringContaining(".partial.")]);
        yield* h.request(first);
        const end = yield* h.request(last);
        expect(end).toEqual({
          threadId,
          taskId,
          deliveryId,
          offset: last.offset,
          data: Base64.encode(payload.subarray(chunkSize)),
        });
        expect(h.calls).toEqual([0, chunkSize]);
        const files = yield* h.files();
        expect(files).toMatchObject([expect.stringMatching(/^[a-f0-9]{64}\.verified$/)]);
        const stored = NodePath.join(h.cache, files[0]!);
        if (process.getuid)
          expect((yield* Effect.promise(() => NodeFSP.stat(stored))).mode & 0o777).toBe(0o600);
        const restart = yield* h.build();
        expect((yield* restart.fetch(first)).data === begin.data).toBe(true);
        yield* restart.fetch(last);
        h.state.unlink = true;
        yield* restart.fetch(first).pipe(Effect.flip);
        h.state.unlink = false;
        h.state.active = false;
        yield* restart.fetch(last).pipe(Effect.flip);
        expect(h.calls).toEqual([0, chunkSize]);
      }),
  );
  it.effect(
    "rejects a changed file without publishing, revalidates stored bytes and cleans expired data",
    () =>
      Effect.gen(function* () {
        const h = yield* harness();
        yield* h.request(first);
        h.state.corrupt = true;
        yield* h.request(last).pipe(Effect.flip);
        expect(yield* h.files()).toEqual([]);
        h.state.corrupt = false;
        yield* h.request(first);
        yield* h.request(last);
        const stored = NodePath.join(h.cache, (yield* h.files())[0]!);
        yield* Effect.promise(() => NodeFSP.writeFile(stored, new Uint8Array(payload.length)));
        expect(
          (yield* h.request(first)).data === Base64.encode(payload.subarray(0, chunkSize)),
        ).toBe(true);
        yield* h.request(last);
        yield* Effect.promise(() => NodeFSP.utimes(stored, 1, 1));
        yield* TestClock.setTime(90_000_000);
        yield* h.request(first);
        expect(h.calls).toEqual([0, chunkSize, 0, chunkSize, 0, chunkSize, 0]);
      }),
  );
  it.effect("discards late responses after revocation and refuses symlinked cache locations", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      h.state.retire = true;
      yield* h.request(first).pipe(Effect.flip);
      expect(yield* h.files()).toEqual([]);
      if (!process.getuid) return;
      h.state.active = true;
      yield* Effect.promise(() => NodeFSP.rmdir(h.cache));
      yield* Effect.promise(() => NodeFSP.symlink(h.home, h.cache, "dir"));
      yield* h.request(first).pipe(Effect.flip);
      expect(h.calls).toEqual([0]);
      expect(yield* Effect.promise(() => NodeFSP.readdir(h.home))).toEqual(["deliveries"]);
    }),
  );
});
