import * as Schema from "effect/Schema";
import { NonNegativeInt, ThreadId } from "./baseSchemas.ts";
import { PavraTaskId } from "./pavraAssistant.ts";
import { PavraRoutineSpec } from "./pavraRoutines.ts";

// Exactly one explicit action. A client cannot submit an internal routine marker,
// a role, a path, other chat context or an arbitrary task-engine action.
export const PavraDispatchTask = Schema.Struct({
  threadId: ThreadId,
  requestId: Schema.String.check(Schema.isUUID()),
  machineId: PavraTaskId,
  text: PavraRoutineSpec.fields.text,
  confirmed: Schema.Literal(true),
});
export type PavraDispatchTask = typeof PavraDispatchTask.Type;

export const PavraAuthorizeDelivery = Schema.Struct({
  threadId: ThreadId,
  taskId: PavraTaskId,
  deliveryId: PavraTaskId,
});
export type PavraAuthorizeDelivery = typeof PavraAuthorizeDelivery.Type;

export const PavraFetchDelivery = Schema.Struct({
  ...PavraAuthorizeDelivery.fields,
  offset: NonNegativeInt,
  // No cache is read or written for a normal transfer. This action always
  // follows an explicit choice to keep or open a private copy on the host.
  saveCopy: Schema.optionalKey(Schema.Literal(true)),
});
export type PavraFetchDelivery = typeof PavraFetchDelivery.Type;

// Keep each RPC well below the relay envelope limit. The client verifies the
// complete file against the manifest from the originating chat before opening it.
export const PavraDeliveryChunk = Schema.Struct({
  ...PavraAuthorizeDelivery.fields,
  offset: NonNegativeInt,
  data: Schema.String.check(Schema.isMaxLength(2 * 1024 * 1024)),
});
export type PavraDeliveryChunk = typeof PavraDeliveryChunk.Type;

// A short-lived, per-file authorization. No chat identifier, original prompt,
// directory, filesystem capability or long-lived secret goes to the member.
export const PavraDeliveryTicket = Schema.Struct({
  scope: PavraTaskId,
  machineId: PavraTaskId,
  taskId: PavraTaskId,
  deliveryId: PavraTaskId,
  sha256: PavraTaskId,
  expiresAt: NonNegativeInt,
  signature: PavraTaskId,
});
export type PavraDeliveryTicket = typeof PavraDeliveryTicket.Type;

export const PavraReadMemberDelivery = Schema.Struct({
  ticket: PavraDeliveryTicket,
  offset: NonNegativeInt,
});
export type PavraReadMemberDelivery = typeof PavraReadMemberDelivery.Type;

export const PavraMemberDeliveryChunk = Schema.Struct({
  scope: PavraTaskId,
  taskId: PavraTaskId,
  deliveryId: PavraTaskId,
  offset: NonNegativeInt,
  data: PavraDeliveryChunk.fields.data,
});
export type PavraMemberDeliveryChunk = typeof PavraMemberDeliveryChunk.Type;
