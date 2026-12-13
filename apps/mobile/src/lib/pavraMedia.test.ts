import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { createChunkedRandomBytes } from "@t3tools/client-runtime/pavra";
import { acceptHostHandshake, noisePublicKey, type PavraCipher } from "@t3tools/shared/pavra/noise";
import {
  createPavraCodec,
  pavraHostId,
  pavraRelayOrigin,
  type PavraPacket,
} from "@t3tools/shared/pavra/relay";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createPavraMediaCache,
  downloadPavraUrlToFile,
  pavraFetchWithFallback,
  type PavraMediaCacheStorage,
} from "./pavraMedia";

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

function tryParseClientFrame(buffer: Buffer) {
  if (buffer.length < 2) return null;
  const first = buffer[0]!;
  const second = buffer[1]!;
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
  return { opcode, payload, bytesConsumed: offset + length };
}

interface HttpHandlerRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array;
}

interface HttpHandlerResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array;
}

async function startLoopbackRelay(
  handler: (req: HttpHandlerRequest) => Promise<HttpHandlerResponse> | HttpHandlerResponse,
) {
  const secretKey = new Uint8Array(NodeCrypto.randomBytes(32));
  const publicKey = noisePublicKey(secretKey);
  const expectedPath = `/v1/connect/${pavraHostId(publicKey)}`;
  const sockets = new Set<NodeNet.Socket>();
  const requests: Array<HttpHandlerRequest> = [];

  const server = NodeHttp.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });

  server.on("upgrade", (req, rawSocket, head) => {
    const socket = rawSocket as NodeNet.Socket;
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
      if (!codec || socket.destroyed) return;
      for (const chunk of codec.encode(packet)) {
        socket.write(encodeServerFrame(0x2, chunk));
      }
    };

    const respond = (meta: Extract<PavraPacket, { readonly type: "http" }>, body: Uint8Array) => {
      const request: HttpHandlerRequest = {
        method: meta.method,
        path: meta.path,
        headers: meta.headers,
        body,
      };
      requests.push(request);
      void Promise.resolve(handler(request)).then((response) => {
        sendPacket({
          type: "response",
          status: response.status,
          headers: response.headers,
          size: response.body.byteLength,
        });
        if (response.body.byteLength > 0) {
          sendPacket({ type: "binary", data: response.body });
        }
      });
    };

    const processFrames = () => {
      while (buffered.length > 0) {
        const frame = tryParseClientFrame(buffered);
        if (frame === null) return;
        buffered = buffered.subarray(frame.bytesConsumed);
        if (frame.opcode === 0x8) {
          socket.end();
          return;
        }
        if (frame.opcode !== 0x2) continue;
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
        if (packet === null) continue;
        if (packet.type === "http") {
          if (packet.size === 0) respond(packet, new Uint8Array(0));
          else pendingHttp = packet;
        } else if (packet.type === "binary" && pendingHttp !== null) {
          const meta = pendingHttp;
          pendingHttp = null;
          respond(meta, packet.data);
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      processFrames();
    });
    socket.on("close", () => {
      sockets.delete(socket);
      cipher?.destroy();
    });
    processFrames();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  const origin = pavraRelayOrigin(`ws://127.0.0.1:${address.port}`, publicKey);

  return {
    origin,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function createTempDiskCacheStorage(directory: string): PavraMediaCacheStorage {
  const createStoredFile = (filePath: string) => ({
    uri: NodeURL.pathToFileURL(filePath).href,
    get exists() {
      return NodeFS.existsSync(filePath);
    },
    async write(bytes: Uint8Array) {
      NodeFS.mkdirSync(directory, { recursive: true });
      NodeFS.writeFileSync(filePath, bytes);
    },
    delete() {
      if (NodeFS.existsSync(filePath)) NodeFS.unlinkSync(filePath);
    },
  });

  return {
    async sweepOnStartup() {
      NodeFS.mkdirSync(directory, { recursive: true });
      for (const name of NodeFS.readdirSync(directory)) {
        NodeFS.rmSync(NodePath.join(directory, name), { recursive: true, force: true });
      }
    },
    async createFile(name: string) {
      NodeFS.mkdirSync(directory, { recursive: true });
      return createStoredFile(NodePath.join(directory, name));
    },
  };
}

let activeRelay: Awaited<ReturnType<typeof startLoopbackRelay>> | null = null;
const tempDirs: Array<string> = [];

function makeTempCacheDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pavra-media-cache-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (activeRelay !== null) {
    await activeRelay.close();
    activeRelay = null;
  }
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("pavraFetchWithFallback and downloadPavraUrlToFile", () => {
  it("keeps ordinary URLs on fallbackFetch and routes valid *.pavra.invalid URLs over Noise relay", async () => {
    let chunkCalls = 0;
    let maxChunk = 0;
    const chunkedRandom = createChunkedRandomBytes((size) => {
      chunkCalls += 1;
      maxChunk = Math.max(maxChunk, size);
      if (size > 1024) throw new RangeError("expo-crypto limit exceeded");
      return new Uint8Array(NodeCrypto.randomBytes(size));
    }, 1024);

    const fallbackFetch = vi.fn(async () => new Response("plain", { status: 200 }));
    const plainResponse = await pavraFetchWithFallback(
      "https://ordinary.example/file.txt",
      undefined,
      fallbackFetch,
      { randomBytes: chunkedRandom },
    );
    expect(await plainResponse.text()).toBe("plain");
    expect(fallbackFetch).toHaveBeenCalledTimes(1);
    expect(chunkCalls).toBe(0);

    activeRelay = await startLoopbackRelay((req) => ({
      status: 200,
      headers: { "content-type": "text/plain" },
      body: new TextEncoder().encode(`relayed:${req.method}:${req.path}`),
    }));
    const relayResponse = await pavraFetchWithFallback(
      `${activeRelay.origin}/api/assets/tok/notes.txt?sig=1`,
      { method: "GET" },
      fallbackFetch,
      { randomBytes: chunkedRandom },
    );
    expect(await relayResponse.text()).toBe("relayed:GET:/api/assets/tok/notes.txt?sig=1");
    expect(fallbackFetch).toHaveBeenCalledTimes(1);
    expect(chunkCalls).toBeGreaterThan(0);
    expect(maxChunk).toBeLessThanOrEqual(1024);

    let writtenBytes = new Uint8Array(0);
    await downloadPavraUrlToFile(
      `${activeRelay.origin}/api/assets/tok/report.txt`,
      {
        write: async (bytes) => {
          writtenBytes =
            bytes instanceof Uint8Array
              ? new Uint8Array(bytes)
              : typeof bytes === "string"
                ? new TextEncoder().encode(bytes)
                : new Uint8Array(bytes);
        },
      },
      new AbortController().signal,
    );
    expect(new TextDecoder().decode(writtenBytes)).toBe("relayed:GET:/api/assets/tok/report.txt");
  });

  it("rejects malformed *.pavra.invalid URLs without calling fallbackFetch", async () => {
    const fallbackFetch = vi.fn(async () => new Response("should-not-run"));
    for (const badUrl of [
      "http://malformed.pavra.invalid/api/assets/a",
      "https://malformed.pavra.invalid/api/assets/a",
      "https://bad.pavra.invalid:8443/api/assets/a",
    ]) {
      await expect(pavraFetchWithFallback(badUrl, undefined, fallbackFetch)).rejects.toThrow();
    }
    expect(fallbackFetch).not.toHaveBeenCalled();
  });
});

describe("createPavraMediaCache", () => {
  it("sweeps stale files on startup, writes opaque filenames, and reuses cache keys", async () => {
    const dir = makeTempCacheDir();
    const stalePath = NodePath.join(dir, "stale-prior-session.png");
    NodeFS.writeFileSync(stalePath, new Uint8Array([1, 2, 3]));
    const cache = createPavraMediaCache({ storage: createTempDiskCacheStorage(dir) });

    activeRelay = await startLoopbackRelay(() => ({
      status: 200,
      headers: { "content-type": "image/png" },
      body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    }));
    const signedUrl = `${activeRelay.origin}/api/assets/secret-token-xyz/photo.png?sig=secret-sig`;

    const first = await cache.acquire({
      url: signedUrl,
      cacheKey: "t3-attachment:1",
      signal: new AbortController().signal,
    });
    expect(first).not.toBeNull();
    expect(NodeFS.existsSync(stalePath)).toBe(false);
    expect(first!.uri).toMatch(/^file:\/\/\/.+\.png$/);
    expect(first!.uri).not.toContain("pavra.invalid");
    expect(first!.uri).not.toContain("secret-token-xyz");
    expect(first!.uri).not.toContain("secret-sig");
    expect(NodeFS.existsSync(NodeURL.fileURLToPath(first!.uri))).toBe(true);
    expect(activeRelay.requests).toHaveLength(1);

    const second = await cache.acquire({
      url: `${activeRelay.origin}/api/assets/rotated-token/photo.png`,
      cacheKey: "t3-attachment:1",
      signal: new AbortController().signal,
    });
    expect(second?.uri).toBe(first!.uri);
    expect(activeRelay.requests).toHaveLength(1);

    first!.dispose();
    second!.dispose();
    cache.clear();
    expect(NodeFS.readdirSync(dir)).toEqual([]);
  });

  it("enforces item size limits, total byte budget, TTL, background eviction, and ephemeral deletion", async () => {
    const dir = makeTempCacheDir();
    const cache = createPavraMediaCache({ storage: createTempDiskCacheStorage(dir) });
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    activeRelay = await startLoopbackRelay((req): HttpHandlerResponse => {
      if (req.path.includes("too-big")) {
        return {
          status: 200,
          headers: { "content-type": "image/png", "content-length": "20" },
          body: new Uint8Array(20),
        };
      }
      return {
        status: 200,
        headers: { "content-type": "image/jpeg" },
        body: new Uint8Array(8),
      };
    });

    await expect(
      cache.acquire({
        url: `${activeRelay.origin}/too-big.png`,
        signal: new AbortController().signal,
        limits: { maxItemBytes: 10, maxTotalBytes: 16, maxEntries: 4, ttlMs: 1_000 },
      }),
    ).rejects.toThrow(/size limit/i);
    expect(NodeFS.readdirSync(dir)).toEqual([]);

    const limits = { maxItemBytes: 10, maxTotalBytes: 12, maxEntries: 4, ttlMs: 1_000 };
    const pinned = await cache.acquire({
      url: `${activeRelay.origin}/first.jpg`,
      cacheKey: "img-1",
      signal: new AbortController().signal,
      limits,
    });
    const idle = await cache.acquire({
      url: `${activeRelay.origin}/second.jpg`,
      cacheKey: "img-2",
      signal: new AbortController().signal,
      limits,
    });
    idle!.dispose();
    const third = await cache.acquire({
      url: `${activeRelay.origin}/third.jpg`,
      cacheKey: "img-3",
      signal: new AbortController().signal,
      limits,
    });
    expect(NodeFS.existsSync(NodeURL.fileURLToPath(pinned!.uri))).toBe(true);
    expect(NodeFS.existsSync(NodeURL.fileURLToPath(idle!.uri))).toBe(false);
    expect(NodeFS.existsSync(NodeURL.fileURLToPath(third!.uri))).toBe(true);

    const ephemeral = await cache.acquire({
      url: `${activeRelay.origin}/clip.mp4`,
      signal: new AbortController().signal,
      ephemeral: true,
    });
    const ephemeralPath = NodeURL.fileURLToPath(ephemeral!.uri);
    expect(NodeFS.existsSync(ephemeralPath)).toBe(true);
    ephemeral!.dispose();
    expect(NodeFS.existsSync(ephemeralPath)).toBe(false);

    third!.dispose();
    cache.evictIdle();
    expect(NodeFS.existsSync(NodeURL.fileURLToPath(third!.uri))).toBe(false);
    expect(NodeFS.existsSync(NodeURL.fileURLToPath(pinned!.uri))).toBe(true);
    pinned!.dispose();
    expect(NodeFS.existsSync(NodeURL.fileURLToPath(pinned!.uri))).toBe(false);

    const timed = await cache.acquire({
      url: `${activeRelay.origin}/timed.jpg`,
      cacheKey: "timed",
      signal: new AbortController().signal,
      limits,
    });
    timed!.dispose();
    const countBefore = activeRelay.requests.length;
    now += 2_000;
    const refetched = await cache.acquire({
      url: `${activeRelay.origin}/timed.jpg`,
      cacheKey: "timed",
      signal: new AbortController().signal,
      limits,
    });
    expect(activeRelay.requests.length).toBe(countBefore + 1);
    expect(NodeFS.existsSync(NodeURL.fileURLToPath(timed!.uri))).toBe(false);
    refetched!.dispose();
    cache.clear();
  });

  it("deduplicates concurrent requests and cancels only when the last waiter aborts", async () => {
    const dir = makeTempCacheDir();
    const cache = createPavraMediaCache({ storage: createTempDiskCacheStorage(dir) });
    const releaseFirst = Promise.withResolvers<void>();
    activeRelay = await startLoopbackRelay(async () => {
      await releaseFirst.promise;
      return {
        status: 200,
        headers: { "content-type": "image/png" },
        body: new Uint8Array([1, 2, 3, 4]),
      };
    });
    const url = `${activeRelay.origin}/shared.png`;
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();

    const firstPromise = cache.acquire({
      url,
      cacheKey: "shared-img",
      signal: firstAbort.signal,
    });
    const secondPromise = cache.acquire({
      url,
      cacheKey: "shared-img",
      signal: secondAbort.signal,
    });

    firstAbort.abort();
    await expect(firstPromise).resolves.toBeNull();
    releaseFirst.resolve();

    const second = await secondPromise;
    expect(second).not.toBeNull();
    expect(activeRelay.requests).toHaveLength(1);
    second!.dispose();
    cache.clear();
  });
});
