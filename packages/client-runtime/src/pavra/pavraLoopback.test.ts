// oxlint-disable effecttsgo/node-builtin-import -- Loopback test starts an ephemeral private 127.0.0.1 WebSocket server in Node.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import { describe, expect, it } from "@effect/vitest";
import { acceptHostHandshake, noisePublicKey, type PavraCipher } from "@t3tools/shared/pavra/noise";
import {
  createPavraCodec,
  pavraHostId,
  pavraRelayOrigin,
  type PavraPacket,
} from "@t3tools/shared/pavra/relay";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

import { createPavraFetch, layerPavraWebSocketConstructor, PavraWebSocket } from "./index.ts";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeServerFrame(opcode: number, payload: Uint8Array): Buffer {
  const len = payload.byteLength;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65_536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

interface ParsedFrame {
  readonly fin: boolean;
  readonly opcode: number;
  readonly payload: Uint8Array;
  readonly bytesConsumed: number;
}

function tryParseClientFrame(buffer: Buffer): ParsedFrame | null {
  if (buffer.length < 2) return null;
  const first = buffer[0]!;
  const second = buffer[1]!;
  const fin = (first & 0x80) !== 0;
  const opcode = first & 0x0f;
  const masked = (second & 0x80) !== 0;
  let length = second & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < offset + 2) return null;
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    if (buffer.length < offset + 8) return null;
    length = Number(buffer.readBigUInt64BE(offset));
    offset += 8;
  }
  const maskSize = masked ? 4 : 0;
  if (buffer.length < offset + maskSize + length) return null;
  const mask = masked ? buffer.subarray(offset, offset + 4) : null;
  offset += maskSize;
  const payload = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    payload[i] = mask ? buffer[offset + i]! ^ mask[i & 3]! : buffer[offset + i]!;
  }
  return { fin, opcode, payload, bytesConsumed: offset + length };
}

interface LoopbackRelayServer {
  readonly origin: string;
  readonly observedRequestUrls: Array<string>;
  readonly close: () => Promise<void>;
}

async function startLoopbackPavraRelay(): Promise<LoopbackRelayServer> {
  const secretKey = new Uint8Array(NodeCrypto.randomBytes(32));
  const publicKey = noisePublicKey(secretKey);
  const expectedPath = `/v1/connect/${pavraHostId(publicKey)}`;
  const observedRequestUrls: Array<string> = [];
  const sockets = new Set<NodeNet.Socket>();

  const server = NodeHttp.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });

  server.on("upgrade", (req, rawSocket, head) => {
    const socket = rawSocket as NodeNet.Socket;
    observedRequestUrls.push(req.url ?? "");
    const key = req.headers["sec-websocket-key"];
    if (req.url !== expectedPath || typeof key !== "string") {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const accept = NodeCrypto.createHash("sha1")
      .update(key + WS_MAGIC_GUID)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    let cipher: PavraCipher | null = null;
    let codec: ReturnType<typeof createPavraCodec> | null = null;
    let pendingHttp: Extract<PavraPacket, { readonly type: "http" }> | null = null;
    let buffered: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);

    const sendPacket = (packet: PavraPacket) => {
      if (codec === null) return;
      for (const chunk of codec.encode(packet)) {
        socket.write(encodeServerFrame(0x2, chunk));
      }
    };

    const handlePacket = (packet: PavraPacket) => {
      if (packet.type === "http") {
        if (packet.size === 0) {
          const reply = new TextEncoder().encode(
            JSON.stringify({
              method: packet.method,
              path: packet.path,
              header: packet.headers["x-pavra-test"],
            }),
          );
          sendPacket({
            type: "response",
            status: 200,
            headers: { "content-type": "application/json" },
            size: reply.byteLength,
          });
          sendPacket({ type: "binary", data: reply });
          return;
        }
        pendingHttp = packet;
        return;
      }
      if (packet.type === "binary" && pendingHttp !== null) {
        const echoed = packet.data;
        pendingHttp = null;
        sendPacket({
          type: "response",
          status: 200,
          headers: { "content-type": "application/octet-stream" },
          size: echoed.byteLength,
        });
        sendPacket({ type: "binary", data: echoed });
        return;
      }
      if (packet.type === "ws") {
        sendPacket({ type: "ready", protocol: packet.protocols[0] ?? "" });
        return;
      }
      if (packet.type === "text") {
        sendPacket({ type: "text", data: `loopback:${packet.data}` });
        return;
      }
      if (packet.type === "binary") {
        sendPacket({ type: "binary", data: packet.data });
        return;
      }
      if (packet.type === "close") {
        sendPacket({ type: "close", code: packet.code, reason: packet.reason });
        socket.write(encodeServerFrame(0x8, Buffer.alloc(0)));
        socket.end();
      }
    };

    const processBuffer = () => {
      while (true) {
        const frame = tryParseClientFrame(buffered);
        if (frame === null) return;
        buffered = buffered.subarray(frame.bytesConsumed);
        if (frame.opcode === 0x8) {
          if (!socket.writableEnded) {
            socket.write(encodeServerFrame(0x8, Buffer.alloc(0)));
            socket.end();
          }
          return;
        }
        if (frame.opcode === 0x9) {
          if (!socket.writableEnded) {
            socket.write(encodeServerFrame(0xa, frame.payload));
          }
          continue;
        }
        if (!frame.fin || frame.opcode !== 0x2) {
          socket.destroy();
          return;
        }
        if (cipher === null) {
          const accepted = acceptHostHandshake(
            secretKey,
            frame.payload,
            (size) => new Uint8Array(NodeCrypto.randomBytes(size)),
          );
          cipher = accepted.cipher;
          codec = createPavraCodec(cipher);
          socket.write(encodeServerFrame(0x2, accepted.reply));
          continue;
        }
        const packet = codec!.push(frame.payload);
        if (packet !== null) handlePacket(packet);
      }
    };

    socket.on("data", (chunk) => {
      buffered = buffered.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffered, chunk]);
      try {
        processBuffer();
      } catch {
        cipher?.destroy();
        socket.destroy();
      }
    });
    socket.on("close", () => {
      sockets.delete(socket);
      cipher?.destroy();
      cipher = null;
      codec = null;
    });
    if (buffered.length > 0) processBuffer();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address for loopback relay server.");
  }
  const origin = pavraRelayOrigin(`ws://127.0.0.1:${address.port}`, publicKey);

  return {
    origin,
    observedRequestUrls,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

describe("Pavra relay loopback integration", () => {
  it("tunnels real fetch GET, large binary POST, WebSocket, and Effect Socket over a private loopback WebSocket", async () => {
    const relay = await startLoopbackPavraRelay();
    try {
      const pavraFetch = createPavraFetch();

      const getRes = await pavraFetch(`${relay.origin}/api/hello?token=inner-secret#hash`, {
        headers: { "x-pavra-test": "yes" },
      });
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({
        method: "GET",
        path: "/api/hello?token=inner-secret",
        header: "yes",
      });

      const bigBody = new Uint8Array(128 * 1024);
      for (let i = 0; i < bigBody.length; i += 1) bigBody[i] = (i * 31) & 0xff;
      const postRes = await pavraFetch(`${relay.origin}/api/echo`, {
        method: "POST",
        body: bigBody,
      });
      expect(postRes.status).toBe(200);
      expect(new Uint8Array(await postRes.arrayBuffer())).toEqual(bigBody);

      const wsUrl = `${relay.origin.replace("https://", "wss://")}/ws?ticket=ws-secret`;
      const ws = new PavraWebSocket(wsUrl, ["pavra.test"]);
      ws.binaryType = "arraybuffer";
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = (ev) => reject(ev);
      });
      expect(ws.protocol).toBe("pavra.test");

      const textReply = new Promise<string>((resolve) => {
        ws.addEventListener("message", (ev) => resolve(String(ev.data)), { once: true });
      });
      ws.send("ping");
      expect(await textReply).toBe("loopback:ping");

      const binReply = new Promise<ArrayBuffer>((resolve) => {
        ws.addEventListener("message", (ev) => resolve(ev.data as ArrayBuffer), { once: true });
      });
      ws.send(bigBody);
      expect(new Uint8Array(await binReply)).toEqual(bigBody);

      const closeEvent = new Promise<CloseEvent>((resolve) => {
        ws.onclose = (ev) => resolve(ev);
      });
      ws.close(1000, "bye");
      expect((await closeEvent).code).toBe(1000);

      // Every outer upgrade used only /v1/connect/<hostId>, never inner paths or tokens.
      expect(relay.observedRequestUrls.length).toBe(3);
      for (const reqUrl of relay.observedRequestUrls) {
        expect(reqUrl).toMatch(/^\/v1\/connect\/[a-f0-9]{64}$/);
        expect(reqUrl).not.toContain("inner-secret");
        expect(reqUrl).not.toContain("ws-secret");
      }
    } finally {
      await relay.close();
    }
  });

  it.effect("tunnels Effect Socket.makeWebSocket over a private loopback WebSocket", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* Effect.acquireRelease(
          Effect.promise(() => startLoopbackPavraRelay()),
          (server) => Effect.promise(() => server.close()),
        );
        const wsUrl = `${relay.origin.replace("https://", "wss://")}/rpc?ticket=effect-secret`;
        const socket = yield* Socket.makeWebSocket(wsUrl);
        const reader = yield* socket.reader;
        const writer = yield* socket.writer;
        yield* writer.write("from-effect");
        const reply = yield* reader.pull;
        expect(reply).toEqual(["loopback:from-effect"]);
        expect(relay.observedRequestUrls).toHaveLength(1);
        expect(relay.observedRequestUrls[0]).toMatch(/^\/v1\/connect\/[a-f0-9]{64}$/);
        expect(relay.observedRequestUrls[0]).not.toContain("effect-secret");
      }),
    ).pipe(Effect.provide(layerPavraWebSocketConstructor())),
  );
});
