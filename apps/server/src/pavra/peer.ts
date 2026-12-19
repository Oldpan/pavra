// oxlint-disable effecttsgo/global-timers -- Timeouts belong to WS callbacks and are released synchronously on socket teardown.
// oxlint-disable effecttsgo/node-builtin-import -- Outbound peer requests use the same pinned Noise channel as the clients.
import * as NodeCrypto from "node:crypto";
import * as NodeTimers from "node:timers";
import * as Schema from "effect/Schema";
import { WebSocket } from "ws";
import { createClientHandshake, type PavraCipher } from "@t3tools/shared/pavra/noise";
import { createPavraCodec } from "@t3tools/shared/pavra/relay";
import type { PavraNetwork } from "./network.ts";
import { PAVRA_PEER_DELIVERY_MAX_REPLY_BYTES, isPeerDeliveryRequest } from "./taskDelivery.ts";

export class PavraPeerRejectedError extends Schema.TaggedError<PavraPeerRejectedError>()(
  "PavraPeerRejectedError",
  { message: Schema.String },
) {}

export const isPavraPeerRejectedError = Schema.is(PavraPeerRejectedError);

export function sendPeer(peer: PavraNetwork["members"][number], body: string, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const delivery = isPeerDeliveryRequest(body);
    const handshake = createClientHandshake(peer.endpoint.publicKey, NodeCrypto.randomBytes);
    const socket = new WebSocket(peer.endpoint.connectUrl, {
      handshakeTimeout: 10_000,
      perMessageDeflate: false,
      followRedirects: false,
      maxPayload: 65535,
    });
    let cipher: PavraCipher | undefined;
    let codec: ReturnType<typeof createPavraCodec> | undefined;
    let done = false;
    const timeout = NodeTimers.setTimeout(() => finish(), delivery ? 30_000 : 20_000);
    const abort = () => finish();
    function finish(result?: string, error?: Error) {
      if (done) return;
      done = true;
      NodeTimers.clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      cipher?.destroy();
      socket.terminate();
      if (result === undefined) reject(error ?? new Error("Pavra supervisor is unreachable."));
      else resolve(result);
    }
    socket.on("error", abort);
    socket.once("close", abort);
    socket.once("open", () => socket.send(handshake.hello));
    socket.on("message", (frame: Buffer, binary) => {
      if (!binary || done) return finish();
      try {
        if (!codec) {
          cipher = handshake.finish(frame);
          codec = createPavraCodec(cipher, () =>
            delivery ? PAVRA_PEER_DELIVERY_MAX_REPLY_BYTES : 65536,
          );
          for (const encrypted of codec.encode({ type: "peer", token: peer.token, body }))
            socket.send(encrypted);
          return;
        }
        const reply = codec.push(frame);
        if (reply) {
          if (reply.type === "error") {
            finish(
              undefined,
              new PavraPeerRejectedError({
                message: reply.message || "Pavra peer rejected this request.",
              }),
            );
          } else if (delivery) {
            finish(reply.type === "text" ? reply.data : undefined);
          } else {
            finish(reply.type === "peerResult" ? reply.body : undefined);
          }
        }
      } catch {
        finish();
      }
    });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) finish();
  });
}
