import { sha256 } from "@noble/hashes/sha2.js";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_TASK_DELIVERY_MAX_BYTES,
  type PavraTaskDelivery,
} from "@t3tools/contracts/pavraAssistant";
import type { PavraDeliveryChunk, PavraFetchDelivery } from "@t3tools/contracts/pavraWork";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Result from "effect/Result";

interface DeliveryRequest {
  readonly threadId: ThreadId;
  readonly taskId: string;
  readonly file: PavraTaskDelivery;
  readonly signal: AbortSignal;
  readonly read: (input: PavraFetchDelivery) => Promise<PavraDeliveryChunk>;
  readonly write: (chunk: Uint8Array) => void | Promise<void>;
  readonly onProgress?: (received: number) => void;
}

// The sink is temporary and private to one request. Callers must discard it on
// rejection, and may make it visible only after the entire digest has matched.
export async function retrieveDelivery(request: DeliveryRequest): Promise<void> {
  const { file, read, write, signal, threadId, taskId } = request;
  const invalid = () => new Error("The delivered file could not be verified.");
  const checkActive = () => {
    if (signal.aborted) throw new Error("The file transfer was cancelled.");
  };
  if (
    !Number.isSafeInteger(file.sizeBytes) ||
    file.sizeBytes < 1 ||
    file.sizeBytes > PAVRA_TASK_DELIVERY_MAX_BYTES
  )
    throw invalid();
  const hash = sha256.create();
  let offset = 0;
  try {
    while (offset < file.sizeBytes) {
      checkActive();
      const frame = await read({ threadId, taskId, deliveryId: file.id, offset });
      checkActive();
      if (
        frame.threadId !== threadId ||
        frame.taskId !== taskId ||
        frame.deliveryId !== file.id ||
        frame.offset !== offset ||
        frame.data.length > 2 * 1024 * 1024
      )
        throw invalid();
      const decoded = Base64.decode(frame.data);
      if (Result.isFailure(decoded)) throw invalid();
      const bytes = decoded.success;
      if (!bytes.length || offset + bytes.length > file.sizeBytes) throw invalid();
      hash.update(bytes);
      await write(bytes);
      checkActive();
      offset += bytes.length;
      if (offset < file.sizeBytes) request.onProgress?.(offset);
    }
    if (Hex.encode(hash.digest()) !== file.sha256) throw invalid();
    checkActive();
    request.onProgress?.(offset);
  } finally {
    hash.destroy();
  }
}
