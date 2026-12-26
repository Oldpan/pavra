// oxlint-disable effecttsgo/node-builtin-import -- Synthetic per-member credentials for the two ends of a private test network.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraTaskDetails } from "@t3tools/contracts/pavraAssistant";
import type { PavraDeliveryTicket } from "@t3tools/contracts/pavraWork";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { directDelivery } from "./directDelivery.ts";
import { denied } from "./nativeTasks.ts";
import { parseNetwork } from "./network.ts";
import { deliveryReplySchema, deliveryRequestSchema } from "./taskLedger.ts";

const stringify = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encode = Schema.encodeSync(Schema.fromJsonString(deliveryReplySchema));
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(deliveryRequestSchema));
const token = "77".repeat(32);
const options = {
  version: 1,
  relayUrl: "ws://127.0.0.1:24002",
  registrationKey: "55".repeat(32),
  projects: ["example"],
  members: [],
};
const member = parseNetwork(
  stringify({
    ...options,
    role: "member",
    name: "Test member",
    secretKey: "44".repeat(32),
    coordinatorDigest: NodeCrypto.createHash("sha256").update(token).digest("hex"),
  }),
);
const host = parseNetwork(
  stringify({
    ...options,
    role: "coordinator",
    name: "Assistant",
    secretKey: "33".repeat(32),
    members: [{ name: member.name, origin: member.origin, token }],
  }),
);
const threadId = ThreadId.make("pavra-assistant-side-private");
const taskId = "a".repeat(64);
const file = {
  id: "b".repeat(64),
  sha256: NodeCrypto.createHash("sha256").update("one").digest("hex"),
  sizeBytes: 3,
  name: "build.txt",
  mimeType: "text/plain",
};
const request = { threadId, taskId, deliveryId: file.id };
function setup() {
  const state = { authorized: true, changed: false, id: member.id, reads: 0, owner: true };
  const tasks = {
    details: (caller: ThreadId, id: string) =>
      caller === threadId && state.owner && id === taskId
        ? Effect.succeed<PavraTaskDetails>({
            id: taskId,
            machineId: state.id,
            machineName: member.name,
            status: "completed",
            deliveries: [file],
            text: "Private instructions",
            result: "done",
            workers: [],
          })
        : Effect.fail(denied("Private")),
    receive: (raw: string) =>
      Effect.gen(function* () {
        state.reads++;
        const value = decode(raw);
        expect(value).toEqual({ action: "delivery", id: taskId, deliveryId: file.id, offset: 0 });
        if (!state.authorized) return yield* denied("No longer authorized");
        return encode({
          id: taskId,
          file: state.changed ? { ...file, sha256: taskId } : file,
          offset: 0,
          dataBase64: "b25l",
        });
      }),
  };
  return {
    state,
    tasks,
    coordinator: directDelivery(host, tasks),
    worker: directDelivery(member, tasks),
  };
}
describe("Paired delivery access", () => {
  it.effect(
    "issues only an opaque scoped proof for an explicitly delivered file in its original conversation",
    () =>
      Effect.gen(function* () {
        const { state, coordinator, worker, tasks } = setup();
        // Legacy coordinator configs without a matching sibling v2 grants marker fail closed (projects: []).
        expect(host.projects).toEqual([]);
        expect(
          parseNetwork(
            stringify({
              ...options,
              role: "coordinator",
              name: "Assistant",
              secretKey: "33".repeat(32),
              members: [{ name: member.name, origin: member.origin, token }],
            }),
            { coordinatorGrantsV2: true },
          ).projects,
        ).toEqual(["example"]);
        expect(member.projects).toEqual(["example"]);
        const ticket = yield* coordinator.authorize(request);
        expect(state.reads).toBe(0);
        for (const secret of [
          threadId,
          token,
          member.coordinatorDigest,
          member.origin,
          file.name,
          "Private instructions",
        ]) {
          expect(stringify(ticket)).not.toContain(secret);
        }
        expect(yield* worker.readMember({ ticket, offset: 0 })).toEqual({
          scope: ticket.scope,
          taskId,
          deliveryId: file.id,
          offset: 0,
          data: "b25l",
        });
        yield* coordinator.readMember({ ticket, offset: 0 }).pipe(Effect.flip);
        yield* worker.authorize(request).pipe(Effect.flip);
        for (const wrong of [
          { ...request, threadId: ThreadId.make("pavra-assistant-another") },
          { ...request, threadId: ThreadId.make("pavra-supervisor-fake") },
          { ...request, taskId: file.id },
          { ...request, deliveryId: taskId },
        ])
          yield* coordinator.authorize(wrong).pipe(Effect.flip);
        state.id = host.id;
        yield* coordinator.authorize(request).pipe(Effect.flip);
        state.id = member.id;
        state.owner = false;
        yield* coordinator.authorize(request).pipe(Effect.flip);
        yield* directDelivery(null, tasks).authorize(request).pipe(Effect.flip);
        expect(state.reads).toBe(1);
      }),
  );
  it.effect(
    "checks the target, task, file, expiry, assignment, grant and manifest on both endpoints",
    () =>
      Effect.gen(function* () {
        const { state, coordinator, worker, tasks } = setup();
        const ticket = yield* coordinator.authorize(request);
        const invalid: Array<Partial<PavraDeliveryTicket>> = [
          { scope: taskId },
          { taskId: file.id },
          { machineId: host.id },
          { deliveryId: taskId },
          { sha256: taskId },
          { expiresAt: ticket.expiresAt + 1 },
          { signature: "bad" },
          { signature: "c".repeat(64) },
        ];
        for (const patch of invalid)
          yield* worker
            .readMember({ ticket: { ...ticket, ...patch }, offset: 0 })
            .pipe(Effect.flip);
        for (const offset of [-1, 1, 2 ** 40])
          yield* worker.readMember({ ticket, offset }).pipe(Effect.flip);
        yield* directDelivery({ ...member, coordinatorDigest: taskId }, tasks)
          .readMember({ ticket, offset: 0 })
          .pipe(Effect.flip);
        expect(state.reads).toBe(0);
        state.authorized = false;
        yield* worker.readMember({ ticket, offset: 0 }).pipe(Effect.flip);
        state.authorized = true;
        state.changed = true;
        yield* worker.readMember({ ticket, offset: 0 }).pipe(Effect.flip);
        state.changed = false;
        yield* TestClock.setTime(ticket.expiresAt);
        yield* worker.readMember({ ticket, offset: 0 }).pipe(Effect.flip);
        expect(state.reads).toBe(2);
        const renewed = yield* coordinator.authorize(request);
        expect(renewed.scope).not.toBe(ticket.scope);
        yield* worker.readMember({ ticket: renewed, offset: 0 });
      }),
  );
});
