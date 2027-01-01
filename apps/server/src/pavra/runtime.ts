import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as HttpServer from "effect/http/HttpServer";
import { ServerRuntimeStartup } from "../serverRuntimeStartup.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import { PavraChatService } from "./PavraChatService.ts";
import { PavraFamilyChat } from "./PavraFamilyChat.ts";
import { isMemberPeerPairingRequest, makeMemberPeerPairingHandler } from "./PavraFleet.ts";
import { PavraTaskEngine } from "./PavraTaskEngine.ts";
import { PavraJournalService } from "./PavraJournalService.ts";
import { PavraMemoryService } from "./PavraMemoryService.ts";
import { startPavraRelayHost } from "./relayHost.ts";

// Do not block HTTP readiness on network availability. The local supervisor and the durable
// inbox work while disconnected. The relay adapter belongs to this listener's scope.
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { network } = yield* PavraAssistant;
    const startup = yield* ServerRuntimeStartup;
    if (network?.role !== "member") {
      const journal = yield* PavraJournalService;
      const memory = yield* PavraMemoryService;
      yield* startup.awaitCommandReady.pipe(Effect.andThen(journal.run), Effect.forkScoped);
      yield* startup.awaitCommandReady.pipe(Effect.andThen(memory.run), Effect.forkScoped);
    }
    if (!network) return;
    const { address } = yield* HttpServer.HttpServer;
    const listener = typeof address !== "string" && "port" in address ? address : undefined;
    const host = listener?.address.toString();
    if (!listener || (host !== "127.0.0.1" && host !== "::1")) {
      return yield* Effect.die(new Error("Pavra relay requires a dedicated loopback listener."));
    }
    const destination = { address: host, port: listener.port } as const;
    const engine = yield* PavraTaskEngine;
    const handleMemberPeerPairing =
      network.role === "member" ? yield* makeMemberPeerPairingHandler(network) : null;
    const familyChat = network.role === "coordinator" ? yield* PavraFamilyChat : null;
    const chatHub =
      network.role === "coordinator"
        ? yield* Effect.serviceOption(PavraChatService)
        : Option.none();
    const run = Effect.runPromiseWith(yield* Effect.context<never>());
    const serve = Effect.gen(function* () {
      yield* startup.awaitCommandReady;
      // Reconcile orphaned queued/running family AI invocations fail-closed before accepting traffic.
      if (familyChat) {
        yield* familyChat.reconcileOrphans;
      }
      const signal = yield* Effect.abortSignal;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          startPavraRelayHost({
            network,
            destination,
            receivePeer: (body) =>
              run(
                handleMemberPeerPairing && isMemberPeerPairingRequest(body)
                  ? handleMemberPeerPairing(body)
                  : engine.receive(body),
                { signal },
              ),
          }),
        ),
        (close) =>
          Effect.sync(() => {
            close();
          }),
      );
      const tickEffects: Effect.Effect<void>[] = [engine.tick];
      if (familyChat) tickEffects.push(familyChat.tick);
      if (Option.isSome(chatHub))
        tickEffects.push(chatHub.value.drainBriefings.pipe(Effect.ignore));
      yield* Effect.all(tickEffects, { discard: true }).pipe(
        Effect.repeat(Schedule.spaced("4 seconds")),
      );
    });
    yield* serve.pipe(Effect.scoped, Effect.forkScoped);
  }),
);
