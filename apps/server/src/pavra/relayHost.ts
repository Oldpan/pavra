// oxlint-disable effecttsgo/global-timers -- Timeouts belong to WS callbacks and are released synchronously on socket teardown.
// oxlint-disable effecttsgo/node-builtin-import -- One outbound WS carries opaque Noise records for multiple clients.
import * as NodeCrypto from "node:crypto";
import * as NodeTimers from "node:timers";
import { WebSocket } from "ws";
import { acceptHostHandshake, type PavraCipher } from "@t3tools/shared/pavra/noise";
import { createPavraCodec, PAVRA_MAX_BODY, type PavraPacket } from "@t3tools/shared/pavra/relay";
import type { PavraNetwork } from "./network.ts";
import { registrationKey, signChallenge } from "./registration.ts";
import { type Destination, httpBridge, socketBridge, validateRoute } from "./relayBridge.ts";
import { PAVRA_PEER_DELIVERY_MAX_REPLY_BYTES, isPeerDeliveryRequest } from "./taskDelivery.ts";

interface HostOptions {
  readonly network: PavraNetwork;
  readonly destination: Omit<Destination, "origin">;
  readonly receivePeer: (message: string) => Promise<string>;
  readonly onState?: (state: "online" | "offline") => void;
}

type FrameSink = (data?: Uint8Array) => void;
const OPEN = 1;
const DATA = 2;
const CLOSE = 3;

function sameToken(token: string, digest: string | undefined) {
  return (
    digest !== undefined &&
    /^[a-f0-9]{64}$/.test(token) &&
    NodeCrypto.timingSafeEqual(
      NodeCrypto.createHash("sha256").update(token).digest(),
      Buffer.from(digest, "hex"),
    )
  );
}

function openChannel({ network, destination, receivePeer }: HostOptions, write: FrameSink) {
  const target = { ...destination, origin: network.origin };
  let cipher: PavraCipher | undefined;
  let codec: ReturnType<typeof createPavraCodec> | undefined;
  let http: Extract<PavraPacket, { type: "http" }> | undefined;
  let abort: (() => void) | undefined;
  let socket: ReturnType<typeof socketBridge> | undefined;
  let state: "handshake" | "request" | "body" | "busy" | "socket" | "closed" = "handshake";
  let timer = NodeTimers.setTimeout(() => finish(), 15_000);
  function finish(notify = true) {
    if (state === "closed") return;
    state = "closed";
    NodeTimers.clearTimeout(timer);
    abort?.();
    cipher?.destroy();
    if (notify) write();
  }
  function send(packet: PavraPacket) {
    if (state === "closed" || !codec) return;
    try {
      for (const frame of codec.encode(packet)) {
        write(frame);
      }
    } catch {
      finish();
    }
  }
  function fail() {
    send({ type: "error", message: "Pavra could not forward this request." });
    finish();
  }
  function beginHttp(packet: Extract<PavraPacket, { type: "http" }>, body?: Uint8Array) {
    state = "busy";
    abort = httpBridge(target, packet, body, send, finish, fail);
  }
  function receive(payload: Uint8Array) {
    if (state === "handshake") {
      const accepted = acceptHostHandshake(network.secretKey, payload, NodeCrypto.randomBytes);
      cipher = accepted.cipher;
      codec = createPavraCodec(cipher, () =>
        state === "socket" ? PAVRA_MAX_BODY : (http?.size ?? 65536),
      );
      state = "request";
      write(accepted.reply);
      return;
    }
    if (!codec || state === "busy" || state === "closed") return finish();
    const packet = codec.push(payload);
    if (!packet) return;
    if (state === "socket") return socket?.receive(packet);
    if (state === "body") {
      if (!http || packet.type !== "binary") return finish();
      return beginHttp(http, packet.data);
    }
    NodeTimers.clearTimeout(timer);
    timer = NodeTimers.setTimeout(fail, 120_000);
    if (packet.type === "http") {
      validateRoute(target.origin, packet);
      if (packet.size === 0) return beginHttp(packet);
      // Only a signed upload route needs the large body budget before authorization.
      if (
        packet.size > 1024 * 1024 &&
        !/^\/api\/(?:attachments\/upload\/|preview-stream\/upload|voice\/)/.test(packet.path)
      )
        return fail();
      state = "body";
      http = packet;
    } else if (packet.type === "ws") {
      NodeTimers.clearTimeout(timer);
      state = "socket";
      socket = socketBridge(target, packet, send, finish, fail);
      abort = socket.abort;
    } else if (
      packet.type === "peer" &&
      network.role === "member" &&
      sameToken(packet.token, network.coordinatorDigest)
    ) {
      state = "busy";
      const delivery = isPeerDeliveryRequest(packet.body);
      void receivePeer(packet.body).then((body) => {
        if (delivery) {
          if (Buffer.byteLength(body, "utf8") > PAVRA_PEER_DELIVERY_MAX_REPLY_BYTES) {
            fail();
            return;
          }
          send({ type: "text", data: body });
        } else {
          send({ type: "peerResult", body });
        }
        finish();
      }, fail);
    } else finish();
  }
  return {
    receive(data: Uint8Array) {
      try {
        receive(data);
      } catch {
        finish();
      }
    },
    dispose: () => finish(false),
  };
}

function attach(socket: WebSocket, options: HostOptions, onReady: () => void) {
  const channels = new Map<number, ReturnType<typeof openChannel>>();
  const key = registrationKey(options.network.registrationKey);
  let registered = false;
  let signed = false;
  let heartbeat = true;
  const timeout = NodeTimers.setTimeout(() => socket.terminate(), 20_000);
  const watchdog = NodeTimers.setInterval(() => {
    if (!heartbeat) {
      socket.terminate();
      return;
    }
    heartbeat = false;
    if (socket.readyState === WebSocket.OPEN) socket.ping();
  }, 30_000);
  socket.on("pong", () => {
    heartbeat = true;
  });
  socket.on("ping", () => {
    heartbeat = true;
  });
  const reset = () => {
    NodeTimers.clearInterval(watchdog);
    NodeTimers.clearTimeout(timeout);
    for (const channel of channels.values()) channel.dispose();
    channels.clear();
  };
  socket.once("close", reset);
  socket.on("message", (frame: Buffer, binary) => {
    if (!binary) return socket.terminate();
    if (!registered) {
      if (!signed) {
        try {
          socket.send(signChallenge(key, options.network.id, frame));
          signed = true;
        } catch {
          socket.terminate();
        }
        return;
      }
      if (frame.length !== 1 || frame[0] !== 18) return socket.terminate();
      NodeTimers.clearTimeout(timeout);
      registered = true;
      onReady();
      return;
    }
    if (frame.length < 5) return socket.terminate();
    const id = frame.readUInt32BE(1);
    const opcode = frame[0];
    if (!id) return socket.terminate();
    const existing = channels.get(id);
    if (opcode === DATA && frame.length > 5) {
      existing?.receive(frame.subarray(5));
    } else if (opcode === CLOSE && frame.length === 5) {
      existing?.dispose();
      channels.delete(id);
    } else if (opcode === OPEN && frame.length === 5 && !existing) {
      const write: FrameSink = (payload) => {
        if (!payload) channels.delete(id);
        if (socket.readyState !== WebSocket.OPEN) return;
        if (socket.bufferedAmount > 36 * 1024 * 1024) {
          socket.terminate();
          return;
        }
        const data = Buffer.allocUnsafe(5 + (payload?.length ?? 0));
        data[0] = payload ? DATA : CLOSE;
        data.writeUInt32BE(id, 1);
        if (payload) data.set(payload, 5);
        socket.send(data);
      };
      if (channels.size >= 64) write();
      else channels.set(id, openChannel(options, write));
    } else socket.terminate();
  });
  return reset;
}

export function startPavraRelayHost(options: HostOptions) {
  const { network } = options;
  const endpoint = network.relayUrl + "/v1/host/" + network.id;
  let stopped = false;
  let wait = 500;
  let retry: ReturnType<typeof NodeTimers.setTimeout> | undefined;
  let close: (() => void) | undefined;
  function connect() {
    if (stopped) return;
    const socket = new WebSocket(endpoint, {
      handshakeTimeout: 12_000,
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: 65540,
    });
    const reset = attach(socket, options, () => {
      wait = 500;
      options.onState?.("online");
    });
    close = () => {
      reset();
      socket.terminate();
    };
    socket.on("error", () => socket.terminate());
    socket.once("close", () => {
      close = undefined;
      if (stopped) return;
      options.onState?.("offline");
      retry = NodeTimers.setTimeout(connect, wait + NodeCrypto.randomInt(300));
      wait = Math.min(wait * 2, 30_000);
    });
  }
  connect();
  return () => {
    stopped = true;
    NodeTimers.clearTimeout(retry);
    close?.();
  };
}
