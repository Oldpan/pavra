// oxlint-disable effecttsgo/global-fetch -- Tests verify global fetch interception and restoration directly.
import { afterEach, describe, expect, it } from "@effect/vitest";
import { acceptHostHandshake, noisePublicKey, type PavraCipher } from "@t3tools/shared/pavra/noise";
import { createPavraCodec, pavraRelayOrigin, type PavraPacket } from "@t3tools/shared/pavra/relay";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Socket from "effect/socket/Socket";
import { vi } from "vite-plus/test";

import { readFilePreviewResponse } from "../filePreview.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import {
  createChunkedRandomBytes,
  createPavraFetch,
  createPavraResponse,
  createPavraWebSocketClass,
  createPavraWebSocketConstructor,
  defaultPavraRandomBytes,
  installPavraGlobalTransport,
  layerPavraWebSocketConstructor,
  PavraWebSocket,
  setDefaultPavraRandomBytes,
  type PavraOuterWebSocket,
  type PavraOuterWebSocketConstructor,
} from "./index.ts";

function deterministicRandom(seedStart = 1) {
  let seed = seedStart;
  return (size: number): Uint8Array => {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
      out[i] = seed & 0xff;
    }
    return out;
  };
}

function makeHostKeys(seed = 11) {
  const secretKey = deterministicRandom(seed)(32);
  const publicKey = noisePublicKey(secretKey);
  return { secretKey, publicKey };
}

class MockOuterWebSocket implements PavraOuterWebSocket {
  readonly url: string;
  readonly protocols: string | string[] | undefined;
  binaryType = "blob";
  readyState = 0;
  bufferedAmount = 0;
  closed = false;
  closeCalls: Array<{ readonly code: number | undefined; readonly reason: string | undefined }> =
    [];
  sentFrames: Array<string | Uint8Array> = [];

  readonly #listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly #onSend: ((socket: MockOuterWebSocket, frame: Uint8Array) => void) | undefined;
  readonly #onCloseRequest: ((socket: MockOuterWebSocket) => void) | undefined;

  constructor(
    url: string | URL,
    protocols?: string | string[],
    hooks?: {
      readonly autoOpen?: boolean;
      readonly onSend?: (socket: MockOuterWebSocket, frame: Uint8Array) => void;
      readonly onCloseRequest?: (socket: MockOuterWebSocket) => void;
    },
  ) {
    this.url = String(url);
    this.protocols = protocols;
    this.#onSend = hooks?.onSend;
    this.#onCloseRequest = hooks?.onCloseRequest;
    if (hooks?.autoOpen !== false) {
      queueMicrotask(() => {
        if (this.readyState === 0) this.emitOpen();
      });
    }
  }

  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
    options?: { readonly once?: boolean },
  ): void {
    const wrapped =
      options?.once === true
        ? (event: unknown) => {
            this.removeEventListener(type, wrapped);
            listener(event);
          }
        : listener;
    const set = this.#listeners.get(type) ?? new Set();
    set.add(wrapped);
    this.#listeners.set(type, set);
  }

  removeEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void {
    this.#listeners.get(type)?.delete(listener);
  }

  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void {
    if (typeof data === "string") {
      this.sentFrames.push(data);
      return;
    }
    if (data instanceof ArrayBuffer) {
      const copy = new Uint8Array(data.slice(0));
      this.sentFrames.push(copy);
      this.#onSend?.(this, copy);
      return;
    }
    if (ArrayBuffer.isView(data)) {
      const copy = new Uint8Array(data.byteLength);
      copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      this.sentFrames.push(copy);
      this.#onSend?.(this, copy);
    }
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState >= 2) return;
    this.closed = true;
    this.readyState = 2;
    if (this.#onCloseRequest) {
      this.#onCloseRequest(this);
      return;
    }
    queueMicrotask(() => {
      this.emitClose(code ?? 1000, reason ?? "", true);
    });
  }

  emitOpen(): void {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.#dispatch("open", { type: "open" });
  }

  emitMessage(data: unknown): void {
    if (this.readyState === 3) return;
    this.#dispatch("message", { type: "message", data });
  }

  emitError(error: unknown): void {
    if (this.readyState === 3) return;
    this.#dispatch("error", { type: "error", error });
  }

  emitClose(code = 1000, reason = "", wasClean = true): void {
    if (this.readyState === 3) return;
    this.closed = true;
    this.readyState = 3;
    this.#dispatch("close", { type: "close", code, reason, wasClean });
  }

  #dispatch(type: string, event: unknown): void {
    const entries = [...(this.#listeners.get(type) ?? [])];
    for (const listener of entries) listener(event);
  }
}

interface MockRelayPeer {
  readonly socket: MockOuterWebSocket;
  readonly sendPacket: (packet: PavraPacket) => void;
  readonly sendRawFrame: (frame: Uint8Array | string | Blob) => void;
  readonly receivedPackets: Array<PavraPacket>;
  readonly cipher: () => PavraCipher | null;
}

function createMockRelayHost(options: {
  readonly secretKey: Uint8Array;
  readonly autoOpen?: boolean;
  readonly deliverAsBlob?: boolean;
  readonly replyOverride?: (reply: Uint8Array) => Uint8Array | string | Blob;
  readonly onPacket?: (peer: MockRelayPeer, packet: PavraPacket) => void;
  readonly onConnect?: (peer: MockRelayPeer) => void;
}) {
  const hostRandom = deterministicRandom(99);
  const peers: Array<MockRelayPeer> = [];

  const WebSocketClass = function MockRelayWebSocket(
    url: string | URL,
    protocols?: string | string[],
  ) {
    let cipher: PavraCipher | null = null;
    let codec: ReturnType<typeof createPavraCodec> | null = null;
    const receivedPackets: Array<PavraPacket> = [];

    const deliverFrame = (socket: MockOuterWebSocket, bytes: Uint8Array) => {
      if (options.deliverAsBlob) {
        const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
        copy.set(bytes);
        socket.emitMessage(new Blob([copy.buffer]));
      } else {
        const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
        copy.set(bytes);
        socket.emitMessage(copy.buffer);
      }
    };

    const socket = new MockOuterWebSocket(url, protocols, {
      ...(options.autoOpen === undefined ? {} : { autoOpen: options.autoOpen }),
      onSend(activeSocket, frame) {
        if (cipher === null) {
          const accepted = acceptHostHandshake(options.secretKey, frame, hostRandom);
          cipher = accepted.cipher;
          codec = createPavraCodec(cipher);
          const reply = options.replyOverride
            ? options.replyOverride(accepted.reply)
            : accepted.reply;
          if (reply instanceof Uint8Array) {
            deliverFrame(activeSocket, reply);
          } else {
            activeSocket.emitMessage(reply);
          }
          return;
        }
        const packet = codec!.push(frame);
        if (packet !== null) {
          receivedPackets.push(packet);
          options.onPacket?.(peer, packet);
        }
      },
    });

    const peer: MockRelayPeer = {
      socket,
      receivedPackets,
      cipher: () => cipher,
      sendPacket(packet) {
        if (codec === null) throw new Error("host codec not ready");
        for (const chunk of codec.encode(packet)) {
          deliverFrame(socket, chunk);
        }
      },
      sendRawFrame(frame) {
        if (frame instanceof Uint8Array) {
          deliverFrame(socket, frame);
        } else {
          socket.emitMessage(frame);
        }
      },
    };
    peers.push(peer);
    options.onConnect?.(peer);
    return socket;
  } as unknown as PavraOuterWebSocketConstructor;

  return { WebSocketClass, peers };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setDefaultPavraRandomBytes(null);
});

describe("Pavra relay fetch transport", () => {
  it("delegates normal URLs to native fetch and never leaks virtual origins", async () => {
    const { publicKey } = makeHostKeys();
    const fallbackFetch = vi.fn<typeof fetch>(
      async () => new Response("native-ok", { status: 200 }),
    );
    const outerSockets: Array<string> = [];
    const FakeOuter = function FakeOuter(url: string | URL) {
      outerSockets.push(String(url));
      return new MockOuterWebSocket(url);
    } as unknown as PavraOuterWebSocketConstructor;

    const pavraFetch = createPavraFetch({
      fallbackFetch,
      WebSocket: FakeOuter,
      randomBytes: deterministicRandom(3),
    });

    const normal = await pavraFetch("https://example.test/api/status");
    expect(await normal.text()).toBe("native-ok");
    expect(fallbackFetch).toHaveBeenCalledOnce();
    expect(outerSockets).toEqual([]);

    vi.stubGlobal("location", { href: "https://app.example.test/chat" });
    const relative = await pavraFetch("/api/local");
    expect(await relative.text()).toBe("native-ok");
    expect(fallbackFetch).toHaveBeenCalledTimes(2);
    expect(outerSockets).toEqual([]);

    const origin = pavraRelayOrigin("https://relay.example.test", publicKey);
    const invalidUrls = [
      "https://not-valid.pavra.invalid/api",
      "http://not-valid.pavra.invalid/api",
      `${origin.replace("https://", "http://")}/api`,
      `${origin.replace("https://", "wss://")}/api`,
      `${origin}:8443/api`,
      `${origin}./api`,
      `https://user:pass@${origin.slice("https://".length)}/api`,
      "https://bad..pavra.invalid:99999/api",
    ];
    for (const badUrl of invalidUrls) {
      await expect(pavraFetch(badUrl)).rejects.toThrow(TypeError);
    }
    expect(fallbackFetch).toHaveBeenCalledTimes(2);
    expect(outerSockets).toEqual([]);
  });

  it("handles GET without body, large fragmented POST/response, Request input, and strips fragments without leaking inner metadata", async () => {
    const { secretKey, publicKey } = makeHostKeys(21);
    const origin = pavraRelayOrigin("https://relay.example.test", publicKey);
    const largeReq = new Uint8Array(135_000);
    for (let i = 0; i < largeReq.length; i += 1) largeReq[i] = (i * 13) & 0xff;
    const largeRes = new Uint8Array(140_000);
    for (let i = 0; i < largeRes.length; i += 1) largeRes[i] = (i * 29 + 7) & 0xff;

    let pendingHttp: Extract<PavraPacket, { readonly type: "http" }> | null = null;
    const host = createMockRelayHost({
      secretKey,
      onPacket(peer, packet) {
        if (packet.type === "http") {
          if (packet.size === 0) {
            if (packet.path === "/empty") {
              peer.sendPacket({
                type: "response",
                status: 204,
                headers: { "x-empty": "1" },
                size: 0,
              });
              return;
            }
            const payload = new TextEncoder().encode(
              JSON.stringify({
                method: packet.method,
                path: packet.path,
                auth: packet.headers["authorization"],
              }),
            );
            peer.sendPacket({
              type: "response",
              status: 200,
              headers: { "content-type": "application/json" },
              size: payload.byteLength,
            });
            peer.sendPacket({ type: "binary", data: payload });
            return;
          }
          pendingHttp = packet;
          return;
        }
        if (packet.type === "binary" && pendingHttp !== null) {
          expect(packet.data.byteLength).toBe(pendingHttp.size);
          expect(packet.data).toEqual(largeReq);
          pendingHttp = null;
          peer.sendPacket({
            type: "response",
            status: 201,
            headers: { "content-type": "application/octet-stream", "x-echoed": "yes" },
            size: largeRes.byteLength,
          });
          peer.sendPacket({ type: "binary", data: largeRes });
        }
      },
    });

    const pavraFetch = createPavraFetch({
      WebSocket: host.WebSocketClass,
      randomBytes: deterministicRandom(31),
    });

    const getRes = await pavraFetch(`${origin}/api/items?token=secret-inner#frag`, {
      headers: { Authorization: "Bearer super-secret-token" },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.url).toBe(`${origin}/api/items?token=secret-inner`);
    expect(await getRes.json()).toEqual({
      method: "GET",
      path: "/api/items?token=secret-inner",
      auth: "Bearer super-secret-token",
    });

    // Outer WS only saw the relay connectUrl and binary frames, never inner path/token/auth.
    const firstPeer = host.peers[0]!;
    expect(firstPeer.socket.url).toMatch(
      /^https:\/\/relay\.example\.test\/v1\/connect\/[a-f0-9]{64}$|^wss:\/\/relay\.example\.test\/v1\/connect\/[a-f0-9]{64}$/,
    );
    expect(firstPeer.socket.url).not.toContain("secret-inner");
    expect(firstPeer.socket.url).not.toContain("super-secret-token");
    expect(firstPeer.socket.binaryType).toBe("arraybuffer");
    expect(firstPeer.socket.closed).toBe(true);
    expect(firstPeer.receivedPackets).toHaveLength(1);

    const noContentRes = await pavraFetch(`${origin}/empty`);
    expect(noContentRes.status).toBe(204);
    expect(noContentRes.body).toBeNull();
    expect(noContentRes.headers.get("x-empty")).toBe("1");

    const postReq = new Request(`${origin}/upload`, {
      method: "POST",
      headers: { "X-Custom": "value" },
      body: largeReq,
    });
    const postRes = await pavraFetch(postReq);
    expect(postRes.status).toBe(201);
    expect(postRes.headers.get("x-echoed")).toBe("yes");
    const cloned = postRes.clone();
    expect(new Uint8Array(await postRes.arrayBuffer())).toEqual(largeRes);
    expect(await cloned.bytes()).toEqual(largeRes);
    // Large body required multiple sequential 60 KiB encrypted frames on the outer WS.
    expect(host.peers[2]!.socket.sentFrames.length).toBeGreaterThanOrEqual(5);
  });

  it("supports Blob, FormData, URLSearchParams, and ReadableStream request bodies", async () => {
    const { secretKey, publicKey } = makeHostKeys(22);
    const origin = pavraRelayOrigin("https://relay.example.test", publicKey);
    const seen: Array<{ readonly contentType: string | undefined; readonly bodyText: string }> = [];

    let pending: Extract<PavraPacket, { readonly type: "http" }> | null = null;
    const host = createMockRelayHost({
      secretKey,
      onPacket(peer, packet) {
        if (packet.type === "http") {
          pending = packet;
          return;
        }
        if (packet.type === "binary" && pending !== null) {
          seen.push({
            contentType: pending.headers["content-type"],
            bodyText: new TextDecoder().decode(packet.data),
          });
          pending = null;
          peer.sendPacket({ type: "response", status: 200, headers: {}, size: 0 });
        }
      },
    });

    const pavraFetch = createPavraFetch({
      WebSocket: host.WebSocketClass,
      randomBytes: deterministicRandom(32),
    });

    await pavraFetch(`${origin}/params`, {
      method: "POST",
      body: new URLSearchParams({ a: "1", b: "two" }),
    });
    await pavraFetch(`${origin}/blob`, {
      method: "POST",
      body: new Blob(["blob-body"], { type: "text/plain" }),
    });
    const form = new FormData();
    form.append("field", "hello");
    await pavraFetch(`${origin}/form`, { method: "POST", body: form });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("chunk-1-"));
        controller.enqueue(new TextEncoder().encode("chunk-2"));
        controller.close();
      },
    });
    await pavraFetch(`${origin}/stream`, { method: "POST", body: stream });

    expect(seen[0]).toEqual({
      contentType: "application/x-www-form-urlencoded;charset=UTF-8",
      bodyText: "a=1&b=two",
    });
    expect(seen[1]).toEqual({ contentType: "text/plain", bodyText: "blob-body" });
    expect(seen[2]?.contentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(seen[2]?.bodyText).toContain('name="field"');
    expect(seen[2]?.bodyText).toContain("hello");
    expect(seen[3]?.bodyText).toBe("chunk-1-chunk-2");
  });

  it("handles AbortSignal cancellation, timeouts, host errors, size mismatch, and unknown packets", async () => {
    const { secretKey, publicKey } = makeHostKeys(23);
    const origin = pavraRelayOrigin("https://relay.example.test", publicKey);

    const host = createMockRelayHost({
      secretKey,
      onPacket(peer, packet) {
        if (packet.type !== "http") return;
        if (packet.path === "/error") {
          peer.sendPacket({ type: "error", message: "host denied" });
        } else if (packet.path === "/bad-size") {
          peer.sendPacket({ type: "response", status: 200, headers: {}, size: 10 });
          peer.sendPacket({ type: "binary", data: new Uint8Array([1, 2, 3]) });
        } else if (packet.path === "/unexpected") {
          peer.sendPacket({ type: "peerResult", body: "nope" });
        } else if (packet.path === "/drop") {
          peer.socket.emitClose(1006, "", false);
        }
      },
    });

    const pavraFetch = createPavraFetch({
      WebSocket: host.WebSocketClass,
      randomBytes: deterministicRandom(33),
    });

    const preAborted = new AbortController();
    preAborted.abort("cancelled-early");
    await expect(
      pavraFetch(`${origin}/stall`, { signal: preAborted.signal }),
    ).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(host.peers).toHaveLength(0);

    const midAbort = new AbortController();
    const stalled = pavraFetch(`${origin}/stall`, { signal: midAbort.signal });
    await Promise.resolve();
    midAbort.abort();
    await expect(stalled).rejects.toMatchObject({ name: "AbortError" });
    expect(host.peers[0]!.socket.closed).toBe(true);

    await expect(pavraFetch(`${origin}/error`)).rejects.toThrow("host denied");
    await expect(pavraFetch(`${origin}/bad-size`)).rejects.toThrow(/size mismatch/i);
    await expect(pavraFetch(`${origin}/unexpected`)).rejects.toThrow(/Unexpected Pavra HTTP/);
    await expect(pavraFetch(`${origin}/drop`)).rejects.toThrow(/closed before HTTP response/);

    vi.useFakeTimers();
    const timedFetch = createPavraFetch({
      WebSocket: createMockRelayHost({ secretKey, autoOpen: false }).WebSocketClass,
      randomBytes: deterministicRandom(34),
      handshakeTimeoutMs: 500,
    });
    const pendingTimeout = timedFetch(`${origin}/slow`);
    const expectation = expect(pendingTimeout).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(500);
    await expectation;
  });

  it.effect("integrates with Effect layerRemoteHttpClient", () =>
    Effect.gen(function* () {
      const { secretKey, publicKey } = makeHostKeys(24);
      const origin = pavraRelayOrigin("https://relay.example.test", publicKey);
      const host = createMockRelayHost({
        secretKey,
        onPacket(peer, packet) {
          if (packet.type === "http") {
            const bytes = new TextEncoder().encode(JSON.stringify({ ok: true, path: packet.path }));
            peer.sendPacket({
              type: "response",
              status: 200,
              headers: { "content-type": "application/json" },
              size: bytes.byteLength,
            });
            peer.sendPacket({ type: "binary", data: bytes });
          }
        },
      });
      const pavraFetch = createPavraFetch({
        WebSocket: host.WebSocketClass,
        randomBytes: deterministicRandom(35),
      });
      const result = yield* Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.get(`${origin}/api/ping`);
        return yield* response.json;
      }).pipe(Effect.provide(layerRemoteHttpClient(pavraFetch)));
      expect(result).toEqual({ ok: true, path: "/api/ping" });
    }),
  );
});

describe("Pavra relay WebSocket transport", () => {
  it("opens after ready packet, preserves Blob/text/binary/close FIFO ordering and bufferedAmount, and supports binaryType", async () => {
    const { secretKey, publicKey } = makeHostKeys(41);
    const origin = pavraRelayOrigin("https://relay.example.test", publicKey);
    const wsUrl = `${origin.replace("https://", "wss://")}/ws?wsTicket=secret-ticket#ignored`;
    const bigBinary = new Uint8Array(130_000);
    for (let i = 0; i < bigBinary.length; i += 1) bigBinary[i] = (i * 17) & 0xff;

    const host = createMockRelayHost({
      secretKey,
      deliverAsBlob: true,
      onPacket(peer, packet) {
        if (packet.type === "ws") {
          expect(packet.path).toBe("/ws?wsTicket=secret-ticket");
          expect(packet.protocols).toEqual(["t3.v1"]);
          peer.sendPacket({ type: "ready", protocol: "t3.v1" });
          return;
        }
        if (packet.type === "text" && packet.data === "echo-binary") {
          peer.sendPacket({ type: "binary", data: bigBinary });
        } else if (packet.type === "text" && packet.data === "echo-text") {
          peer.sendPacket({ type: "text", data: "pong" });
        }
      },
    });

    const socket = new PavraWebSocket(wsUrl, ["t3.v1"], {
      WebSocket: host.WebSocketClass,
      randomBytes: deterministicRandom(42),
    });
    expect(socket.readyState).toBe(PavraWebSocket.CONNECTING);
    expect(() => socket.send("too-early")).toThrow(/CONNECTING/);

    const events: Array<string> = [];
    const opened = new Promise<void>((resolve) => {
      socket.onopen = () => {
        events.push("onopen");
      };
      socket.addEventListener("open", () => {
        events.push("listener-open");
        resolve();
      });
    });
    await opened;

    expect(socket.readyState).toBe(PavraWebSocket.OPEN);
    expect(socket.protocol).toBe("t3.v1");
    expect(events).toEqual(["onopen", "listener-open"]);
    // Outer connectUrl never receives the inner wsTicket or path.
    expect(host.peers[0]!.socket.url).not.toContain("secret-ticket");
    expect(host.peers[0]!.socket.url).not.toContain("/ws");

    // Default binaryType is "blob"; switch to "arraybuffer" on second binary message.
    const received: Array<unknown> = [];
    const twoMessages = new Promise<void>((resolve) => {
      socket.addEventListener("message", (ev) => {
        received.push(ev.data);
        if (received.length === 2) resolve();
      });
    });
    socket.send("echo-text");
    socket.send("echo-binary");
    await twoMessages;
    expect(received[0]).toBe("pong");
    expect(received[1]).toBeInstanceOf(Blob);
    expect(new Uint8Array(await (received[1] as Blob).arrayBuffer())).toEqual(bigBinary);

    socket.binaryType = "arraybuffer";
    const abMessage = new Promise<ArrayBuffer>((resolve) => {
      socket.addEventListener("message", (ev) => resolve(ev.data as ArrayBuffer), { once: true });
    });
    socket.send("echo-binary");
    expect(new Uint8Array(await abMessage)).toEqual(bigBinary);

    // Queue a Blob followed synchronously by text, binary, and close: FIFO order must hold.
    const closed = new Promise<CloseEvent>((resolve) => {
      socket.onclose = (ev) => resolve(ev);
    });
    socket.send(new Blob([new Uint8Array([9, 8, 7])]));
    expect(socket.bufferedAmount).toBe(3);
    socket.send("after-blob");
    socket.send(new Uint8Array([4, 5]));
    socket.close(1000, "done");
    const closeEvent = await closed;

    expect(closeEvent.code).toBe(1000);
    expect(closeEvent.reason).toBe("done");
    expect(closeEvent.wasClean).toBe(true);
    expect(socket.readyState).toBe(PavraWebSocket.CLOSED);
    expect(socket.bufferedAmount).toBe(0);

    const trailing = host.peers[0]!.receivedPackets.slice(-4);
    expect(trailing).toEqual([
      { type: "binary", data: new Uint8Array([9, 8, 7]) },
      { type: "text", data: "after-blob" },
      { type: "binary", data: new Uint8Array([4, 5]) },
      { type: "close", code: 1000, reason: "done" },
    ]);
  });

  it("rejects unexpected packets, host errors, wrong subprotocol, and enforces openTimeoutMs", async () => {
    const { secretKey, publicKey } = makeHostKeys(43);
    const origin = pavraRelayOrigin("https://relay.example.test", publicKey);
    const wsUrl = `${origin.replace("https://", "wss://")}/ws`;

    const badProtocolHost = createMockRelayHost({
      secretKey,
      onPacket(peer, packet) {
        if (packet.type === "ws") {
          peer.sendPacket({ type: "ready", protocol: "unexpected" });
        }
      },
    });
    const s1 = new PavraWebSocket(wsUrl, ["expected"], {
      WebSocket: badProtocolHost.WebSocketClass,
      randomBytes: deterministicRandom(44),
    });
    const s1Events: Array<string> = [];
    const s1Closed = new Promise<CloseEvent>((resolve) => {
      s1.onerror = () => s1Events.push("error");
      s1.onclose = (ev) => {
        s1Events.push("close");
        resolve(ev);
      };
    });
    const s1Close = await s1Closed;
    expect(s1Events).toEqual(["error", "close"]);
    expect(s1Close.code).toBe(1006);
    expect(s1Close.wasClean).toBe(false);

    const unknownPacketHost = createMockRelayHost({
      secretKey,
      onPacket(peer, packet) {
        if (packet.type === "ws") {
          peer.sendPacket({ type: "ready", protocol: "" });
          peer.sendPacket({ type: "peer", token: "x", body: "y" });
        }
      },
    });
    const s2 = new PavraWebSocket(wsUrl, undefined, {
      WebSocket: unknownPacketHost.WebSocketClass,
      randomBytes: deterministicRandom(45),
    });
    const s2Close = await new Promise<CloseEvent>((resolve) => {
      s2.onclose = (ev) => resolve(ev);
    });
    expect(s2Close.code).toBe(1006);
    expect(unknownPacketHost.peers[0]!.socket.closed).toBe(true);

    vi.useFakeTimers();
    const silentHost = createMockRelayHost({ secretKey, autoOpen: false });
    const s3 = new PavraWebSocket(wsUrl, undefined, {
      WebSocket: silentHost.WebSocketClass,
      randomBytes: deterministicRandom(46),
      openTimeoutMs: 250,
    });
    let s3Error = false;
    let s3Closed = false;
    s3.onerror = () => {
      s3Error = true;
    };
    s3.onclose = () => {
      s3Closed = true;
    };
    await vi.advanceTimersByTimeAsync(250);
    expect(s3Error).toBe(true);
    expect(s3Closed).toBe(true);
    expect(s3.readyState).toBe(PavraWebSocket.CLOSED);
  });

  it.effect("integrates with Effect Socket.makeWebSocket and layerPavraWebSocketConstructor", () =>
    Effect.gen(function* () {
      const { secretKey, publicKey } = makeHostKeys(47);
      const origin = pavraRelayOrigin("https://relay.example.test", publicKey);
      const wsUrl = `${origin.replace("https://", "wss://")}/rpc`;
      const host = createMockRelayHost({
        secretKey,
        onPacket(peer, packet) {
          if (packet.type === "ws") {
            peer.sendPacket({ type: "ready", protocol: "" });
            return;
          }
          if (packet.type === "text") {
            peer.sendPacket({ type: "text", data: `reply:${packet.data}` });
            peer.sendPacket({ type: "close", code: 1000, reason: "complete" });
          }
        },
      });

      const layer = layerPavraWebSocketConstructor({
        WebSocket: host.WebSocketClass,
        randomBytes: deterministicRandom(48),
      });

      const outcome = yield* Effect.scoped(
        Effect.gen(function* () {
          const socket = yield* Socket.makeWebSocket(wsUrl);
          const reader = yield* socket.reader;
          const writer = yield* socket.writer;
          yield* writer.write("hello");
          const first = yield* reader.pull;
          const closedError = yield* Effect.flip(reader.pull);
          return { first, closedError };
        }),
      ).pipe(Effect.provide(layer));

      expect(outcome.first).toEqual(["reply:hello"]);
      expect(outcome.closedError.reason).toMatchObject({
        _tag: "SocketCloseError",
        code: 1000,
        closeReason: "complete",
      });
    }),
  );
});

describe("React Native compatibility, chunked randomBytes, and global installer", () => {
  it("chunks randomBytes at 1024 bytes like expo-crypto and rejects missing WebCrypto", () => {
    const calls: Array<number> = [];
    const expoLike = createChunkedRandomBytes((size) => {
      if (size < 0 || size > 1024) throw new TypeError("expo-crypto cap");
      calls.push(size);
      return new Uint8Array(size).fill(7);
    }, 1024);

    const bytes = expoLike(2_500);
    expect(bytes.byteLength).toBe(2_500);
    expect(calls).toEqual([1024, 1024, 452]);

    vi.stubGlobal("crypto", undefined);
    expect(() => defaultPavraRandomBytes(32)).toThrow(/unavailable/i);
  });

  it("reads form data once when a native Response lacks a usable parser", async () => {
    vi.stubGlobal(
      "Response",
      class {
        async formData() {
          return undefined;
        }
      },
    );
    const response = createPavraResponse({
      status: 200,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      url: "https://host.pavra.invalid/fields",
      body: new TextEncoder().encode("file=build.log&file=report.txt&note=%E5%B7%B2%E8%AF%BB"),
    });
    const form = await response.formData();
    expect(form.getAll("file")).toEqual(["build.log", "report.txt"]);
    expect(form.getAll("note")).toEqual(["已读"]);
    expect(response.bodyUsed).toBe(true);
    await expect(response.formData()).rejects.toThrow(/already been consumed/);
  });

  it("provides working Response body.getReader() and WebSocket events when RN lacks ReadableStream/Event constructors", async () => {
    vi.stubGlobal("ReadableStream", undefined);
    vi.stubGlobal("Response", undefined);
    vi.stubGlobal("Event", undefined);
    vi.stubGlobal("MessageEvent", undefined);
    vi.stubGlobal("CloseEvent", undefined);
    vi.stubGlobal("ErrorEvent", undefined);

    const response = createPavraResponse({
      status: 200,
      headers: { "content-type": "text/plain" },
      body: new TextEncoder().encode("hello rn preview"),
      url: "https://host.pavra.invalid/file.txt",
    });
    expect(response.ok).toBe(true);
    expect(response.url).toBe("https://host.pavra.invalid/file.txt");
    const cloned = response.clone();
    const preview = await readFilePreviewResponse(response, new AbortController().signal);
    expect(preview).toEqual({ text: "hello rn preview", truncated: false });
    expect(response.bodyUsed).toBe(true);
    expect(await cloned.text()).toBe("hello rn preview");
    await expect(cloned.text()).rejects.toThrow(/consumed/i);

    const { secretKey, publicKey } = makeHostKeys(51);
    const origin = pavraRelayOrigin("https://relay.example.test", publicKey);
    const host = createMockRelayHost({
      secretKey,
      onPacket(peer, packet) {
        if (packet.type === "ws") {
          peer.sendPacket({ type: "ready", protocol: "" });
          peer.sendPacket({ type: "text", data: "rn-msg" });
          peer.sendPacket({ type: "close", code: 1000, reason: "rn-bye" });
        }
      },
    });
    const ws = new PavraWebSocket(`${origin.replace("https://", "wss://")}/ws`, undefined, {
      WebSocket: host.WebSocketClass,
      randomBytes: deterministicRandom(52),
    });
    const log: Array<unknown> = [];
    const done = new Promise<void>((resolve) => {
      ws.onopen = () => log.push("open");
      ws.onmessage = (ev) => log.push(ev.data);
      ws.onclose = (ev) => {
        log.push({ code: ev.code, reason: ev.reason, wasClean: ev.wasClean });
        resolve();
      };
    });
    await done;
    expect(log).toEqual(["open", "rn-msg", { code: 1000, reason: "rn-bye", wasClean: true }]);
  });

  it("installs idempotent special-URL-only global fetch/WebSocket proxies and restores cleanly", async () => {
    const { secretKey, publicKey } = makeHostKeys(61);
    const origin = pavraRelayOrigin("https://relay.example.test", publicKey);
    const nativeFetch = vi.fn<typeof fetch>(async () => new Response("plain", { status: 200 }));
    const nativeWsUrls: Array<string> = [];
    class NativeWsMock extends MockOuterWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        nativeWsUrls.push(String(url));
      }
    }

    const host = createMockRelayHost({
      secretKey,
      onPacket(peer, packet) {
        if (packet.type === "http") {
          const data = new TextEncoder().encode("pavra-global");
          peer.sendPacket({ type: "response", status: 200, headers: {}, size: data.byteLength });
          peer.sendPacket({ type: "binary", data });
        } else if (packet.type === "ws") {
          peer.sendPacket({ type: "ready", protocol: "" });
        }
      },
    });

    vi.stubGlobal("fetch", nativeFetch);
    vi.stubGlobal("WebSocket", NativeWsMock);

    const uninstallFirst = installPavraGlobalTransport({
      WebSocket: host.WebSocketClass,
      randomBytes: deterministicRandom(62),
    });
    // Re-installing does not double-wrap.
    const uninstallSecond = installPavraGlobalTransport({
      WebSocket: host.WebSocketClass,
      randomBytes: deterministicRandom(63),
    });

    const plainRes = await globalThis.fetch("https://normal.example.test/ok");
    expect(await plainRes.text()).toBe("plain");
    expect(nativeFetch).toHaveBeenCalledOnce();

    const pavraRes = await globalThis.fetch(`${origin}/global-check`);
    expect(await pavraRes.text()).toBe("pavra-global");
    expect(nativeFetch).toHaveBeenCalledOnce();

    const plainWs = new globalThis.WebSocket("wss://normal.example.test/ws");
    expect(plainWs instanceof globalThis.WebSocket).toBe(true);
    expect(nativeWsUrls).toEqual(["wss://normal.example.test/ws"]);

    const pavraWs = new globalThis.WebSocket(`${origin.replace("https://", "wss://")}/ws`);
    expect(pavraWs instanceof globalThis.WebSocket).toBe(true);
    expect(pavraWs instanceof PavraWebSocket).toBe(true);
    await new Promise<void>((resolve) => {
      pavraWs.onopen = () => resolve();
    });
    pavraWs.close();

    // Also verify createPavraWebSocketClass rejects invalid virtual URLs without hitting fallback.
    const WrappedWs = createPavraWebSocketClass({
      fallbackWebSocket: NativeWsMock,
      WebSocket: host.WebSocketClass,
    });
    expect(() => new WrappedWs("wss://bad.pavra.invalid/ws")).toThrow(TypeError);
    expect(nativeWsUrls).toEqual(["wss://normal.example.test/ws"]);

    uninstallFirst();
    uninstallSecond();
    expect(globalThis.fetch).toBe(nativeFetch);
    expect(globalThis.WebSocket).toBe(NativeWsMock);
  });

  it("handles wrong host keys, tampered ciphertext, concurrent independent tunnels, and CONNECTING close", async () => {
    const clientPinned = makeHostKeys(71);
    const wrongHost = makeHostKeys(72);
    const origin = pavraRelayOrigin("https://relay.example.test", clientPinned.publicKey);
    const wsUrl = `${origin.replace("https://", "wss://")}/ws`;

    const wrongKeyHost = createMockRelayHost({
      secretKey: wrongHost.secretKey,
    });
    const wrongKeyFetch = createPavraFetch({
      WebSocket: wrongKeyHost.WebSocketClass,
      randomBytes: deterministicRandom(73),
    });
    await expect(wrongKeyFetch(`${origin}/api/auth`)).rejects.toThrow();
    expect(wrongKeyHost.peers[0]!.socket.closed).toBe(true);

    // Tampered encrypted frame mid-session fails closed and ignores later frames.
    const tamperHost = createMockRelayHost({
      secretKey: clientPinned.secretKey,
      onPacket(peer, packet) {
        if (packet.type === "ws") {
          peer.sendPacket({ type: "ready", protocol: "" });
          peer.sendRawFrame(new Uint8Array(32).fill(0xaa));
          peer.sendPacket({ type: "text", data: "must-not-arrive" });
        }
      },
    });
    const tamperWs = new PavraWebSocket(wsUrl, undefined, {
      WebSocket: tamperHost.WebSocketClass,
      randomBytes: deterministicRandom(74),
    });
    const seenMessages: Array<unknown> = [];
    const tamperClosed = new Promise<CloseEvent>((resolve) => {
      tamperWs.onmessage = (ev) => seenMessages.push(ev.data);
      tamperWs.onclose = (ev) => resolve(ev);
    });
    expect((await tamperClosed).code).toBe(1006);
    expect(seenMessages).toEqual([]);
    expect(tamperHost.peers[0]!.socket.closed).toBe(true);

    // Two concurrent HTTP requests open two independent outer WebSockets.
    const concurrentHost = createMockRelayHost({
      secretKey: clientPinned.secretKey,
      onPacket(peer, packet) {
        if (packet.type === "http") {
          const body = new TextEncoder().encode(packet.path);
          peer.sendPacket({ type: "response", status: 200, headers: {}, size: body.byteLength });
          peer.sendPacket({ type: "binary", data: body });
        }
      },
    });
    const concurrentFetch = createPavraFetch({
      WebSocket: concurrentHost.WebSocketClass,
      randomBytes: deterministicRandom(75),
    });
    const [r1, r2] = await Promise.all([
      concurrentFetch(`${origin}/one`).then((r) => r.text()),
      concurrentFetch(`${origin}/two`).then((r) => r.text()),
    ]);
    expect([r1, r2]).toEqual(["/one", "/two"]);
    expect(concurrentHost.peers).toHaveLength(2);
    expect(concurrentHost.peers[0]!.socket.closed).toBe(true);
    expect(concurrentHost.peers[1]!.socket.closed).toBe(true);

    // Closing while CONNECTING never emits open and emits close with wasClean=false.
    const heldHost = createMockRelayHost({
      secretKey: clientPinned.secretKey,
      autoOpen: false,
    });
    const earlyWs = new PavraWebSocket(wsUrl, undefined, {
      WebSocket: heldHost.WebSocketClass,
      randomBytes: deterministicRandom(76),
    });
    let openedEarly = false;
    earlyWs.onopen = () => {
      openedEarly = true;
    };
    const earlyClose = new Promise<CloseEvent>((resolve) => {
      earlyWs.onclose = (ev) => resolve(ev);
    });
    earlyWs.close(1000, "cancel");
    const ev = await earlyClose;
    expect(openedEarly).toBe(false);
    expect(ev.code).toBe(1000);
    expect(ev.reason).toBe("cancel");
    expect(ev.wasClean).toBe(false);
  });

  it("validates WebSocket protocols/close args, EventTarget options, outer bufferedAmount, and Socket constructor options", async () => {
    const { secretKey, publicKey } = makeHostKeys(81);
    const origin = pavraRelayOrigin("https://relay.example.test", publicKey);
    const wsUrl = `${origin.replace("https://", "wss://")}/ws`;
    const host = createMockRelayHost({
      secretKey,
      onPacket(peer, packet) {
        if (packet.type === "ws") {
          peer.sendPacket({ type: "ready", protocol: "" });
        }
      },
    });

    expect(
      () => new PavraWebSocket(wsUrl, ["dup", "dup"], { WebSocket: host.WebSocketClass }),
    ).toThrow();
    expect(
      () => new PavraWebSocket(wsUrl, ["bad protocol"], { WebSocket: host.WebSocketClass }),
    ).toThrow();

    const ws = new PavraWebSocket(wsUrl, undefined, {
      WebSocket: host.WebSocketClass,
      randomBytes: deterministicRandom(82),
    });
    expect(() => ws.close(1008)).toThrow();
    expect(() => ws.close(1000, "x".repeat(124))).toThrow();

    const listenerAbort = new AbortController();
    const calls: Array<string> = [];
    const objListener = {
      handleEvent() {
        calls.push("obj");
      },
    };
    ws.addEventListener("open", objListener);
    ws.addEventListener("open", objListener);
    ws.addEventListener("open", () => calls.push("aborted"), { signal: listenerAbort.signal });
    listenerAbort.abort();
    await new Promise<void>((resolve) => {
      ws.addEventListener("open", () => resolve(), { once: true });
    });
    expect(calls).toEqual(["obj"]);

    host.peers[0]!.socket.bufferedAmount = 4_096;
    expect(ws.bufferedAmount).toBe(4_096);
    ws.close(1000);

    const fallbackCalls: Array<string> = [];
    const ctor = createPavraWebSocketConstructor({
      WebSocket: host.WebSocketClass,
      fallbackConstructor: (url) => {
        fallbackCalls.push(url);
        return new MockOuterWebSocket(url) as unknown as Socket.WebSocketLike;
      },
    });
    expect(() => ctor(wsUrl, { headers: { authorization: "Bearer x" } })).toThrow(TypeError);
    ctor("wss://ordinary.example.test/ws");
    expect(fallbackCalls).toEqual(["wss://ordinary.example.test/ws"]);
  });

  it("handles React Native whatwg-fetch Response without body, FileReader Blob fallback, manual FormData, and default randomBytes", async () => {
    const { secretKey, publicKey } = makeHostKeys(91);
    const origin = pavraRelayOrigin("https://relay.example.test", publicKey);
    const randomCalls: Array<number> = [];
    setDefaultPavraRandomBytes((size) => {
      randomCalls.push(size);
      return deterministicRandom(92)(size);
    });

    // Simulate whatwg-fetch Response returning body: undefined and lacking FormData serialization.
    class WhatwgFetchLikeResponse {
      readonly status: number;
      readonly body = undefined;
      readonly headers = new Headers();
      constructor(_body: unknown, init?: ResponseInit) {
        this.status = init?.status ?? 200;
      }
      arrayBuffer(): Promise<ArrayBuffer> {
        return Promise.reject(new TypeError("not supported"));
      }
    }
    vi.stubGlobal("Response", WhatwgFetchLikeResponse);

    class MockFileReader {
      result: ArrayBuffer | null = null;
      error: Error | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsArrayBuffer(blob: { readonly __raw?: Uint8Array }) {
        queueMicrotask(() => {
          const bytes = blob.__raw ?? new Uint8Array(0);
          const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
          copy.set(bytes);
          this.result = copy.buffer;
          this.onload?.();
        });
      }
    }
    vi.stubGlobal("FileReader", MockFileReader);

    let capturedBody = "";
    let capturedContentType = "";
    let pendingHttp: Extract<PavraPacket, { readonly type: "http" }> | null = null;
    const host = createMockRelayHost({
      secretKey,
      onPacket(peer, packet) {
        if (packet.type === "http") {
          pendingHttp = packet;
          return;
        }
        if (packet.type === "binary" && pendingHttp !== null) {
          capturedContentType = pendingHttp.headers["content-type"] ?? "";
          capturedBody = new TextDecoder().decode(packet.data);
          pendingHttp = null;
          const reply = new TextEncoder().encode("rn-stream-ok");
          peer.sendPacket({
            type: "response",
            status: 200,
            headers: { "content-type": "text/plain" },
            size: reply.byteLength,
          });
          peer.sendPacket({ type: "binary", data: reply });
        }
      },
    });

    const fakeBlob = Object.defineProperties(Object.create(Blob.prototype) as File, {
      name: { value: "upload.txt", enumerable: true },
      size: { value: 4, enumerable: true },
      type: { value: "text/plain", enumerable: true },
      __raw: { value: new TextEncoder().encode("file"), enumerable: true },
      arrayBuffer: { value: undefined, enumerable: true },
    });
    const form = new FormData();
    form.append("note", "rn-field");
    const origForEach = form.forEach.bind(form);
    form.forEach = (cb) => {
      origForEach(cb);
      cb(fakeBlob, "upload", form);
    };

    const pavraFetch = createPavraFetch({ WebSocket: host.WebSocketClass });
    const res = await pavraFetch(`${origin}/rn-upload`, { method: "POST", body: form });
    expect(capturedContentType).toMatch(/^multipart\/form-data; boundary=----PavraFormBoundary/);
    expect(capturedBody).toContain('name="note"');
    expect(capturedBody).toContain("rn-field");
    expect(capturedBody).toContain('name="upload"');
    expect(capturedBody).toContain("file");
    expect(randomCalls.length).toBeGreaterThanOrEqual(2);

    const preview = await readFilePreviewResponse(res, new AbortController().signal);
    expect(preview).toEqual({ text: "rn-stream-ok", truncated: false });
  });
});
