// oxlint-disable effecttsgo/node-builtin-import -- Read private file handles with O_NOFOLLOW, hash bytes and promote only verified transfers.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import { isPavraPersonalThread, PavraTaskDelivery } from "@t3tools/contracts/pavraAssistant";
import type { PavraDeliveryChunk, PavraFetchDelivery } from "@t3tools/contracts/pavraWork";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { Scheduler } from "../scheduling/Scheduler.ts";
import { ServerConfig } from "../config.ts";
import { ensureLocalDirectory, isMissingFileError } from "./assistantHome.ts";
import { directDelivery } from "./directDelivery.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import { PavraTaskEngine } from "./PavraTaskEngine.ts";
import { PAVRA_TASK_DELIVERY_CHUNK_BYTES as chunkSize, taskKey } from "./taskLedger.ts";

export class PavraDeliveries extends Context.Service<
  PavraDeliveries,
  ReturnType<typeof directDelivery> & {
    readonly fetch: (
      input: PavraFetchDelivery,
    ) => Effect.Effect<PavraDeliveryChunk, OrchestrationDispatchCommandError>;
  }
>()("t3/pavra/PavraDeliveries") {}

const unavailable = () =>
  new OrchestrationDispatchCommandError({
    message: "This delivery is unavailable. Check the original task and machine.",
  });
const sameFile = Schema.toEquivalence(PavraTaskDelivery);
const ttl = 24 * 60 * 60 * 1_000;
const maxBytes = 1024 * 1024 * 1024;
const maxFiles = 64;
const cacheName = /^[0-9a-f]{64}\.(?:partial\.(\d{1,9})|verified)$/;
const io = <A>(action: () => Promise<A>) => Effect.tryPromise({ try: action, catch: unavailable });

async function fileInfo(file: NodeFSP.FileHandle) {
  const stat = await file.stat();
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    (process.getuid !== undefined && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
  ) {
    throw unavailable();
  }
  return stat;
}

// No user-supplied name becomes a path, including names received from peers.
// The scheduler only visits this directory when a copy might expire. File reads never
// grant an asset URL that could outlive the original chat's authority.
async function prune(directory: string, now: number, incoming: number, keep: string) {
  const entries: { name: string; size: number; mtime: number }[] = [];
  let total = 0;
  for (const name of await NodeFSP.readdir(directory)) {
    const match = cacheName.exec(name);
    if (!match) continue;
    const path = NodePath.join(directory, name);
    const stat = await NodeFSP.lstat(path);
    if (!stat.isFile() || stat.nlink !== 1) continue;
    if (now - stat.mtimeMs >= ttl) {
      await NodeFSP.unlink(path);
      continue;
    }
    // Reserve the entire requested size so parallel transfers cannot overcommit the cache.
    const size = Math.max(stat.size, Number(match[1] ?? 0));
    total += size;
    entries.push({ name, size, mtime: stat.mtimeMs });
  }
  let count = entries.length;
  for (const entry of entries.sort((a, b) => a.mtime - b.mtime)) {
    if (count + Number(incoming > 0) <= maxFiles && total + incoming <= maxBytes) break;
    if (keep && entry.name.startsWith(keep)) continue;
    await NodeFSP.unlink(NodePath.join(directory, entry.name));
    total -= entry.size;
    count--;
  }
  return entries.reduce((due, entry) => Math.min(due, entry.mtime + ttl), Infinity);
}

async function verify(handle: NodeFSP.FileHandle, file: PavraTaskDelivery) {
  if ((await fileInfo(handle)).size !== file.sizeBytes) return false;
  const hash = NodeCrypto.createHash("sha256");
  const chunk = new Uint8Array(Math.min(file.sizeBytes, chunkSize));
  let cursor = 0;
  while (cursor < file.sizeBytes) {
    const { bytesRead } = await handle.read(
      chunk,
      0,
      Math.min(chunk.length, file.sizeBytes - cursor),
      cursor,
    );
    if (!bytesRead) return false;
    hash.update(chunk.subarray(0, bytesRead));
    cursor += bytesRead;
  }
  return hash.digest("hex") === file.sha256;
}

async function readPart(
  path: string,
  file: PavraTaskDelivery,
  offset: number,
  verified: boolean,
  now: number,
) {
  const handle = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    if (isMissingFileError(error)) return null;
    throw error;
  });
  if (handle === null) {
    if (!verified && offset > 0) throw unavailable();
    return null;
  }
  try {
    const stat = await fileInfo(handle);
    if (now - stat.mtimeMs >= ttl) {
      await NodeFSP.unlink(path);
      if (offset > 0) throw unavailable();
      return null;
    }
    const length = Math.min(chunkSize, file.sizeBytes - offset);
    if (
      verified &&
      (stat.size !== file.sizeBytes || (offset === 0 && !(await verify(handle, file))))
    ) {
      await NodeFSP.unlink(path);
      return null;
    }
    if (!verified && stat.size === offset) return null;
    // A torn write can only be recovered by starting a fresh transfer.
    if (stat.size < offset + length || (!verified && stat.size >= file.sizeBytes)) {
      await NodeFSP.unlink(path);
      if (offset === 0) return null;
      throw unavailable();
    }
    const bytes = new Uint8Array(length);
    if ((await handle.read(bytes, 0, length, offset)).bytesRead !== length) throw unavailable();
    return bytes;
  } finally {
    await handle.close();
  }
}

async function append(
  path: string,
  target: string,
  file: PavraTaskDelivery,
  offset: number,
  bytes: Uint8Array,
) {
  const flags =
    NodeFS.constants.O_RDWR |
    NodeFS.constants.O_NOFOLLOW |
    NodeFS.constants.O_NONBLOCK |
    (offset === 0 ? NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL : 0);
  const handle = await NodeFSP.open(path, flags, 0o600);
  try {
    if ((await fileInfo(handle)).size !== offset) throw unavailable();
    if ((await handle.write(bytes, 0, bytes.length, offset)).bytesWritten !== bytes.length)
      throw unavailable();
    if (offset + bytes.length === file.sizeBytes) {
      if (!(await verify(handle, file))) throw unavailable();
      await handle.sync();
      await NodeFSP.rename(path, target);
    }
  } catch (error) {
    await NodeFSP.rm(path, { force: true });
    throw error;
  } finally {
    await handle.close();
  }
}

export const makeDeliveryCache = Effect.fnUntraced(function* (
  stateDir: string,
  bindingFor: (threadId: ThreadId) => Effect.Effect<string, OrchestrationDispatchCommandError>,
  tasks: Pick<PavraTaskEngine["Service"], "details" | "readDelivery">,
) {
  const home = NodePath.join(stateDir, "pavra");
  const directory = NodePath.join(home, "deliveries");
  const serial = yield* Semaphore.make(1);
  let nextExpiry = 0;
  const expire = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now < nextExpiry) return;
    yield* io(async () => {
      try {
        await ensureLocalDirectory(home);
        await ensureLocalDirectory(directory);
        nextExpiry = await prune(directory, now, 0, "");
      } catch (error) {
        if (!isMissingFileError(error)) {
          nextExpiry = now + 60_000;
          throw error;
        }
        nextExpiry = Infinity;
      }
    }).pipe(serial.withPermits(1));
  });
  const fetch = Effect.fn("Pavra.fetchDelivery")(function* (input: PavraFetchDelivery) {
    const { threadId, taskId, deliveryId, offset } = input;
    if (
      !isPavraPersonalThread(threadId) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset % chunkSize !== 0
    )
      return yield* unavailable();
    const resolve = Effect.gen(function* () {
      const bindingId = yield* bindingFor(threadId);
      const details = yield* tasks.details(threadId, taskId);
      const file = details.deliveries?.find((item) => item.id === deliveryId);
      if (
        !file ||
        details.status !== "completed" ||
        details.id !== taskId ||
        !details.machineName ||
        offset >= file.sizeBytes
      )
        return yield* unavailable();
      return { bindingId, file };
    });
    const { file, bindingId } = yield* resolve;
    const key = taskKey(bindingId, threadId, taskId, deliveryId, file.sha256);
    const partial = NodePath.join(directory, key + ".partial." + file.sizeBytes);
    const target = NodePath.join(directory, key + ".verified");
    const now = yield* Clock.currentTimeMillis;
    const cached =
      input.saveCopy === true
        ? yield* io(async () => {
            await ensureLocalDirectory(home);
            await ensureLocalDirectory(directory, true);
            if (offset === 0) await prune(directory, now, 0, key);
            return (
              (await readPart(target, file, offset, true, now)) ??
              (await readPart(partial, file, offset, false, now))
            );
          }).pipe(serial.withPermits(1))
        : null;
    const response = (bytes: Uint8Array): PavraDeliveryChunk => ({
      threadId,
      taskId,
      deliveryId,
      offset,
      data: Base64.encode(bytes),
    });
    if (cached) {
      const current = yield* resolve;
      if (current.bindingId !== bindingId || !sameFile(file, current.file))
        return yield* unavailable();
      return response(cached);
    }
    // Never hold a disk lock across a peer exchange. Recheck the conversation
    // and manifest afterwards, before a late response can reach this client.
    const part = yield* tasks.readDelivery(threadId, taskId, deliveryId, offset);
    const current = yield* resolve;
    if (
      current.bindingId !== bindingId ||
      !sameFile(file, current.file) ||
      !sameFile(file, part.file) ||
      part.data.byteLength !== Math.min(chunkSize, file.sizeBytes - offset)
    )
      return yield* unavailable();
    if (input.saveCopy !== true) return response(part.data);
    const data = yield* io(async () => {
      await ensureLocalDirectory(home);
      await ensureLocalDirectory(directory);
      const raced =
        (await readPart(target, file, offset, true, now)) ??
        (await readPart(partial, file, offset, false, now));
      if (raced) return raced;
      if (offset === 0) await prune(directory, now, file.sizeBytes, key);
      nextExpiry = Math.min(nextExpiry, now + ttl);
      await append(partial, target, file, offset, part.data);
      return part.data;
    }).pipe(serial.withPermits(1), Effect.uninterruptible);
    return response(data);
  }, Effect.mapError(unavailable));
  return { fetch, expire };
});
export const layer = Layer.effect(
  PavraDeliveries,
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig;
    const assistant = yield* PavraAssistant;
    const tasks = yield* PavraTaskEngine;
    const cache = yield* makeDeliveryCache(
      stateDir,
      (threadId) =>
        assistant.network?.role === "coordinator"
          ? assistant
              .resolvePersonalConversation(threadId)
              .pipe(Effect.map(({ binding }) => binding.id))
          : Effect.fail(unavailable()),
      tasks,
    );
    const scheduler = yield* Effect.serviceOption(Scheduler);
    if (assistant.network?.role === "coordinator" && Option.isSome(scheduler))
      yield* scheduler.value.register("pavra.expire-deliveries", cache.expire);
    return PavraDeliveries.of({ fetch: cache.fetch, ...directDelivery(assistant.network, tasks) });
  }),
);
