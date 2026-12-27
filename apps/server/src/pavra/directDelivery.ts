// oxlint-disable effecttsgo/node-builtin-import -- Constant-time comparison and HMACs using the private per-member pairing material.
import * as NodeCrypto from "node:crypto";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import { isPavraPersonalThread } from "@t3tools/contracts/pavraAssistant";
import {
  type PavraAuthorizeDelivery,
  PavraDeliveryTicket,
  type PavraMemberDeliveryChunk,
  type PavraReadMemberDelivery,
} from "@t3tools/contracts/pavraWork";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { PavraNetwork } from "./network.ts";
import type { PavraTaskEngine } from "./PavraTaskEngine.ts";
import {
  deliveryReplySchema,
  deliveryRequestSchema,
  PAVRA_TASK_DELIVERY_CHUNK_BYTES as chunkSize,
  taskKey,
} from "./taskLedger.ts";

const isTicket = Schema.is(PavraDeliveryTicket);
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(deliveryRequestSchema));
const lifetimeMs = 90_000;
const readReply = Schema.decodeUnknownEffect(Schema.fromJsonString(deliveryReplySchema));
const denied = () =>
  new OrchestrationDispatchCommandError({
    message: "This file is unavailable for this conversation or machine.",
  });

// The member already holds the digest of its unique coordinator credential.
// Domain separation prevents this MAC from acting as a peer credential.
function sign(key: Uint8Array, ticket: Omit<PavraDeliveryTicket, "signature">) {
  return NodeCrypto.createHmac("sha256", key)
    .update(
      JSON.stringify([
        "pavra.direct-delivery.v1",
        ticket.scope,
        ticket.machineId,
        ticket.taskId,
        ticket.deliveryId,
        ticket.sha256,
        ticket.expiresAt,
      ]),
    )
    .digest();
}

export function directDelivery(
  network: PavraNetwork | null,
  tasks: Pick<PavraTaskEngine["Service"], "details" | "receive">,
) {
  const authorize = Effect.fn("Pavra.authorizeDelivery")(function* (input: PavraAuthorizeDelivery) {
    if (network?.role !== "coordinator" || !isPavraPersonalThread(input.threadId))
      return yield* denied();
    // details verifies the actual binding, project and current owner for this task.
    const details = yield* tasks.details(input.threadId, input.taskId);
    const member = network.members.find((entry) => entry.id === details.machineId);
    const file = details.deliveries?.find((entry) => entry.id === input.deliveryId);
    // Cross-chat deliveries (Main Chat inspecting a side-chat task) route through coordinator-mediated
    // readDelivery so deleting the originating side chat revokes access immediately on the next chunk.
    if (
      !member ||
      member.id === network.id ||
      !file ||
      details.id !== input.taskId ||
      details.status !== "completed" ||
      details.originChatId !== undefined
    )
      return yield* denied();
    const expiresAt = (yield* Clock.currentTimeMillis) + lifetimeMs;
    const fields = {
      scope: taskKey(network.id, input.threadId, input.taskId, input.deliveryId, String(expiresAt)),
      machineId: member.id,
      taskId: input.taskId,
      deliveryId: file.id,
      sha256: file.sha256,
      expiresAt,
    };
    const key = NodeCrypto.createHash("sha256").update(member.token).digest();
    return { ...fields, signature: sign(key, fields).toString("hex") };
  }, Effect.mapError(denied));

  const readMember = Effect.fn("Pavra.readMemberDelivery")(function* ({
    ticket,
    offset,
  }: PavraReadMemberDelivery) {
    const now = yield* Clock.currentTimeMillis;
    if (
      network?.role !== "member" ||
      !network.coordinatorDigest ||
      !isTicket(ticket) ||
      network.id !== ticket.machineId ||
      ticket.expiresAt <= now ||
      ticket.expiresAt > now + lifetimeMs + 30_000 ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset % chunkSize !== 0 ||
      !NodeCrypto.timingSafeEqual(
        sign(Buffer.from(network.coordinatorDigest, "hex"), ticket),
        Buffer.from(ticket.signature, "hex"),
      )
    )
      return yield* denied();
    // Construct only the file read variant, never a client-supplied peer command.
    // The existing member path checks the worker, project grant, file and chunk
    // identity again at read time, including after a replacement or revocation.
    const raw = yield* tasks.receive(
      yield* encodeRequest({
        action: "delivery",
        id: ticket.taskId,
        deliveryId: ticket.deliveryId,
        offset,
      }),
    );
    const reply = yield* readReply(raw);
    if (
      reply.id !== ticket.taskId ||
      reply.file.id !== ticket.deliveryId ||
      reply.file.sha256 !== ticket.sha256 ||
      reply.offset !== offset ||
      (yield* Clock.currentTimeMillis) >= ticket.expiresAt
    )
      return yield* denied();
    return {
      scope: ticket.scope,
      taskId: reply.id,
      deliveryId: reply.file.id,
      offset,
      data: reply.dataBase64,
    } satisfies PavraMemberDeliveryChunk;
  }, Effect.mapError(denied));
  return { authorize, readMember };
}
