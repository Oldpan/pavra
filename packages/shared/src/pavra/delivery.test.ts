import { sha256 } from "@noble/hashes/sha2.js";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraDeliveryChunk, PavraFetchDelivery } from "@t3tools/contracts/pavraWork";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import { describe, expect, it } from "@effect/vitest";
import { retrieveDelivery } from "./delivery.ts";

const file = {
  name: "screenshot.png",
  id: "a".repeat(64),
  mimeType: "image/png",
  sizeBytes: 5,
  sha256: Hex.encode(sha256(Uint8Array.of(1, 2, 3, 4, 5))),
};
const threadId = ThreadId.make("pavra-assistant-side-a");
const taskId = "b".repeat(64);

function transfer(transform?: (frame: PavraDeliveryChunk) => PavraDeliveryChunk) {
  const writes: number[] = [];
  const progress: number[] = [];
  const controller = new AbortController();
  const read = (input: PavraFetchDelivery) => {
    const frame = {
      ...input,
      data: Base64.encode(Uint8Array.from([1, 2, 3, 4, 5].slice(input.offset, input.offset + 3))),
    };
    return Promise.resolve(transform ? transform(frame) : frame);
  };
  return {
    sends: {
      threadId,
      taskId,
      file,
      read,
      signal: controller.signal,
      write: (chunk: Uint8Array) => {
        writes.push(...chunk);
      },
      onProgress: (size: number) => {
        progress.push(size);
      },
    },
    writes,
    progress,
    controller,
  };
}

describe("Retrieve one selected task file", () => {
  it("verifies ordered chunks and reports completion only after the digest matches", async () => {
    const run = transfer();
    await retrieveDelivery(run.sends);
    expect(run.writes).toEqual([1, 2, 3, 4, 5]);
    expect(run.progress).toEqual([3, 5]);
  });
  it("rejects an unrelated chat, task, file or offset and malformed bytes before writing", async () => {
    for (const mismatch of [
      { threadId: ThreadId.make("other") },
      { taskId: "c".repeat(64) },
      { deliveryId: "d".repeat(64) },
      { offset: 1 },
      { data: "" },
      { data: "!!!!" },
      { data: "AAECAwQF" },
    ]) {
      const run = transfer((frame) => ({ ...frame, ...mismatch }));
      await expect(retrieveDelivery(run.sends)).rejects.toThrow();
      expect(run.writes).toEqual([]);
    }
  });
  it("does not signal completion for a changed digest, or write after a late response", async () => {
    const corrupt = transfer((frame) => (frame.offset === 0 ? frame : { ...frame, data: "BAY=" }));
    await expect(retrieveDelivery(corrupt.sends)).rejects.toThrow();
    expect(corrupt.progress).toEqual([3]);
    const late = transfer();
    const pending = retrieveDelivery(late.sends);
    late.controller.abort();
    await expect(pending).rejects.toThrow();
    expect(late.writes).toEqual([]);
  });
});
