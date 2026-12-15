// oxlint-disable effecttsgo/global-timers -- Imperative WebSocket open timeout timers must arm and clear synchronously.
import { PAVRA_MAX_BODY, type PavraPacket } from "@t3tools/shared/pavra/relay";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

import {
  blobToBytes,
  createCloseEvent,
  createErrorEvent,
  createInvalidAccessError,
  createInvalidStateError,
  createMessageEvent,
  createSimpleEvent,
  createSyntaxError,
  createTimeoutError,
  encodeUtf8,
  isBlob,
  PAVRA_ORIGINAL_WEBSOCKET,
  type PavraOuterWebSocketConstructor,
  toExactArrayBuffer,
  toOwnedUint8Array,
  unwrapNativeWebSocket,
} from "./compat.ts";
import { type PavraRandomBytes, resolvePavraRandomBytes } from "./random.ts";
import { openPavraTunnel, type PavraTunnelHandle } from "./session.ts";
import { resolvePavraRelayUrl } from "./url.ts";

const PROTOCOL_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export interface PavraWebSocketOptions {
  readonly WebSocket?: PavraOuterWebSocketConstructor | undefined;
  readonly fallbackWebSocket?: PavraOuterWebSocketConstructor | undefined;
  readonly randomBytes?: PavraRandomBytes | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly openTimeoutMs?: number | undefined;
}

export interface PavraWebSocketConstructorOptions extends PavraWebSocketOptions {
  readonly fallbackConstructor?: (
    url: string,
    options?: Socket.WebSocketConstructorOptions,
  ) => Socket.WebSocketLike;
}

type ListenerRecord = {
  readonly type: string;
  readonly listener: EventListenerOrEventListenerObject;
  readonly capture: boolean;
  readonly once: boolean;
  readonly attribute: boolean;
  readonly removeAbortListener: (() => void) | null;
};

type OutboundItem =
  | { readonly kind: "text"; readonly data: string; readonly size: number }
  | { readonly kind: "binary"; readonly data: Uint8Array<ArrayBuffer>; readonly size: number }
  | { readonly kind: "blob"; readonly blob: Blob; readonly size: number }
  | { readonly kind: "close"; readonly code: number; readonly reason: string };

function normalizeProtocols(protocols?: string | ReadonlyArray<string>): Array<string> {
  if (protocols === undefined) return [];
  const list = typeof protocols === "string" ? [protocols] : Array.from(protocols, String);
  const seen = new Set<string>();
  for (const item of list) {
    if (!PROTOCOL_TOKEN_PATTERN.test(item)) {
      throw createSyntaxError("Invalid WebSocket subprotocol.");
    }
    if (seen.has(item)) {
      throw createSyntaxError("Duplicate WebSocket subprotocol.");
    }
    seen.add(item);
  }
  return list;
}

function normalizeRemoteCloseCode(code: number): number {
  if (Number.isInteger(code) && code >= 1000 && code <= 4999) {
    return code;
  }
  return 1005;
}

function invokeEventListener(
  target: unknown,
  listener: EventListenerOrEventListenerObject,
  event: Event,
): void {
  if (typeof listener === "function") {
    listener.call(target, event);
  } else {
    listener.handleEvent(event);
  }
}

// React Native adds ping() to the ambient WebSocket interface. Control frames
// belong to the underlying connection, outside this browser-compatible stream.
export class PavraWebSocket implements Omit<WebSocket, "ping">, Socket.WebSocketLike {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readonly extensions = "";

  #readyState: 0 | 1 | 2 | 3 = PavraWebSocket.CONNECTING;
  #protocol = "";
  #binaryType: BinaryType = "blob";
  #origin: string;
  #requestedProtocols: Array<string>;
  #wsReady = false;
  #emittedError = false;
  #localClose: { readonly code: number; readonly reason: string } | null = null;
  #pendingBufferedBytes = 0;
  #drainingOutbound = false;
  #outboundQueue: Array<OutboundItem> = [];
  #listeners: Array<ListenerRecord> = [];
  #tunnel: PavraTunnelHandle | null = null;
  #openTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    url: string | URL,
    protocols?: string | ReadonlyArray<string>,
    options: PavraWebSocketOptions = {},
  ) {
    const resolved = resolvePavraRelayUrl(url, "ws");
    if (resolved === null) {
      throw new TypeError("PavraWebSocket only accepts *.pavra.invalid URLs.");
    }
    this.#requestedProtocols = normalizeProtocols(protocols);
    this.url = resolved.url;
    this.#origin = resolved.origin;

    const randomBytes = resolvePavraRandomBytes(options.randomBytes);

    if (
      options.openTimeoutMs !== undefined &&
      Number.isFinite(options.openTimeoutMs) &&
      options.openTimeoutMs > 0
    ) {
      this.#openTimer = setTimeout(() => {
        if (this.#readyState === PavraWebSocket.CONNECTING) {
          this.#failClosed(createTimeoutError("pavra websocket open timed out"));
        }
      }, options.openTimeoutMs);
    }

    try {
      const openedTunnel = openPavraTunnel({
        connectUrl: resolved.connectUrl,
        publicKey: resolved.publicKey,
        randomBytes,
        WebSocket: options.WebSocket,
        handshakeTimeoutMs: options.handshakeTimeoutMs,
        callbacks: {
          onReady: (activeTunnel) => {
            this.#tunnel = activeTunnel;
            if (this.#readyState !== PavraWebSocket.CONNECTING) {
              activeTunnel.close();
              return;
            }
            try {
              activeTunnel.sendPacket({
                type: "ws",
                path: resolved.path,
                protocols: [...this.#requestedProtocols],
              });
            } catch (cause) {
              this.#failClosed(cause);
            }
          },
          onPacket: (packet) => this.#handlePacket(packet),
          onError: (error) => {
            if (this.#readyState === PavraWebSocket.CLOSED) return;
            this.#emitErrorOnce(error.message || "pavra websocket error", error);
          },
          onClose: (outerClose) => this.#handleTunnelClose(outerClose),
        },
      });
      if (this.#readyState === PavraWebSocket.CLOSED) {
        openedTunnel.destroy();
      } else {
        this.#tunnel = openedTunnel;
      }
    } catch (cause) {
      this.#clearOpenTimer();
      this.#readyState = PavraWebSocket.CLOSED;
      throw cause;
    }
  }

  get readyState(): 0 | 1 | 2 | 3 {
    return this.#readyState;
  }

  get protocol(): string {
    return this.#protocol;
  }

  get binaryType(): BinaryType {
    return this.#binaryType;
  }

  set binaryType(value: BinaryType) {
    if (value === "blob" || value === "arraybuffer") {
      this.#binaryType = value;
    }
  }

  get bufferedAmount(): number {
    const outerBuffered = this.#tunnel?.bufferedAmount() ?? 0;
    return this.#pendingBufferedBytes + outerBuffered;
  }

  get onopen(): ((this: WebSocket, ev: Event) => unknown) | null {
    return this.#getAttributeHandler("open") as ((this: WebSocket, ev: Event) => unknown) | null;
  }

  set onopen(handler: ((this: WebSocket, ev: Event) => unknown) | null) {
    this.#setAttributeHandler("open", handler);
  }

  get onmessage(): ((this: WebSocket, ev: MessageEvent) => unknown) | null {
    return this.#getAttributeHandler("message") as
      | ((this: WebSocket, ev: MessageEvent) => unknown)
      | null;
  }

  set onmessage(handler: ((this: WebSocket, ev: MessageEvent) => unknown) | null) {
    this.#setAttributeHandler("message", handler);
  }

  get onerror(): ((this: WebSocket, ev: Event) => unknown) | null {
    return this.#getAttributeHandler("error") as ((this: WebSocket, ev: Event) => unknown) | null;
  }

  set onerror(handler: ((this: WebSocket, ev: Event) => unknown) | null) {
    this.#setAttributeHandler("error", handler);
  }

  get onclose(): ((this: WebSocket, ev: CloseEvent) => unknown) | null {
    return this.#getAttributeHandler("close") as
      | ((this: WebSocket, ev: CloseEvent) => unknown)
      | null;
  }

  set onclose(handler: ((this: WebSocket, ev: CloseEvent) => unknown) | null) {
    this.#setAttributeHandler("close", handler);
  }

  addEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: (this: WebSocket, ev: WebSocketEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (listener === null || listener === undefined) return;
    const capture = typeof options === "boolean" ? options : options?.capture === true;
    const once = typeof options === "object" && options !== null && options.once === true;
    const signal = typeof options === "object" && options !== null ? options.signal : undefined;
    if (signal?.aborted) return;

    const duplicate = this.#listeners.some(
      (entry) =>
        !entry.attribute &&
        entry.type === type &&
        entry.listener === listener &&
        entry.capture === capture,
    );
    if (duplicate) return;

    let removeAbortListener: (() => void) | null = null;
    if (signal !== undefined) {
      const onAbort = () => {
        this.removeEventListener(type, listener, capture);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => signal.removeEventListener("abort", onAbort);
    }

    this.#listeners.push({
      type,
      listener,
      capture,
      once,
      attribute: false,
      removeAbortListener,
    });
  }

  removeEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: (this: WebSocket, ev: WebSocketEventMap[K]) => unknown,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    if (listener === null || listener === undefined) return;
    const capture = typeof options === "boolean" ? options : options?.capture === true;
    const index = this.#listeners.findIndex(
      (entry) =>
        !entry.attribute &&
        entry.type === type &&
        entry.listener === listener &&
        entry.capture === capture,
    );
    if (index === -1) return;
    const [removed] = this.#listeners.splice(index, 1);
    removed?.removeAbortListener?.();
  }

  dispatchEvent(event: Event): boolean {
    const snapshot = this.#listeners.filter((entry) => entry.type === event.type);
    for (const entry of snapshot) {
      if (!this.#listeners.includes(entry)) continue;
      if (entry.once) {
        const index = this.#listeners.indexOf(entry);
        if (index !== -1) this.#listeners.splice(index, 1);
        entry.removeAbortListener?.();
      }
      invokeEventListener(this, entry.listener, event);
    }
    return !event.defaultPrevented;
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.#readyState === PavraWebSocket.CONNECTING) {
      throw createInvalidStateError("WebSocket is still in CONNECTING state.");
    }
    if (this.#readyState !== PavraWebSocket.OPEN || this.#tunnel === null) {
      return;
    }

    if (isBlob(data)) {
      if (data.size > PAVRA_MAX_BODY) {
        throw new TypeError("Pavra WebSocket message exceeds maximum size.");
      }
      this.#pendingBufferedBytes += data.size;
      this.#outboundQueue.push({ kind: "blob", blob: data, size: data.size });
      this.#drainOutbound();
      return;
    }

    if (typeof data === "string") {
      const byteLength = encodeUtf8(data).byteLength;
      if (byteLength > PAVRA_MAX_BODY) {
        throw new TypeError("Pavra WebSocket message exceeds maximum size.");
      }
      if (!this.#drainingOutbound && this.#outboundQueue.length === 0) {
        this.#sendPacketOrFail({ type: "text", data });
        return;
      }
      this.#pendingBufferedBytes += byteLength;
      this.#outboundQueue.push({ kind: "text", data, size: byteLength });
      this.#drainOutbound();
      return;
    }

    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      const copy = toOwnedUint8Array(data);
      if (copy.byteLength > PAVRA_MAX_BODY) {
        throw new TypeError("Pavra WebSocket message exceeds maximum size.");
      }
      if (!this.#drainingOutbound && this.#outboundQueue.length === 0) {
        this.#sendPacketOrFail({ type: "binary", data: copy });
        return;
      }
      this.#pendingBufferedBytes += copy.byteLength;
      this.#outboundQueue.push({ kind: "binary", data: copy, size: copy.byteLength });
      this.#drainOutbound();
      return;
    }

    const fallbackText = String(data);
    const fallbackBytes = encodeUtf8(fallbackText).byteLength;
    if (fallbackBytes > PAVRA_MAX_BODY) {
      throw new TypeError("Pavra WebSocket message exceeds maximum size.");
    }
    if (!this.#drainingOutbound && this.#outboundQueue.length === 0) {
      this.#sendPacketOrFail({ type: "text", data: fallbackText });
      return;
    }
    this.#pendingBufferedBytes += fallbackBytes;
    this.#outboundQueue.push({ kind: "text", data: fallbackText, size: fallbackBytes });
    this.#drainOutbound();
  }

  close(code?: number, reason?: string): void {
    if (
      code !== undefined &&
      (!Number.isInteger(code) || (code !== 1000 && (code < 3000 || code > 4999)))
    ) {
      throw createInvalidAccessError("WebSocket close code must be 1000 or in 3000-4999.");
    }
    const closeReason = reason === undefined ? "" : String(reason);
    if (encodeUtf8(closeReason).byteLength > 123) {
      throw createSyntaxError("WebSocket close reason exceeds 123 UTF-8 bytes.");
    }
    if (this.#readyState === PavraWebSocket.CLOSING || this.#readyState === PavraWebSocket.CLOSED) {
      return;
    }

    const closeCode = code ?? 1000;
    const wasConnecting = this.#readyState === PavraWebSocket.CONNECTING;
    this.#localClose = { code: closeCode, reason: closeReason };
    this.#readyState = PavraWebSocket.CLOSING;
    this.#clearOpenTimer();

    if (wasConnecting || !this.#wsReady) {
      this.#clearOutboundQueue();
      this.#tunnel?.close();
      return;
    }

    if (this.#drainingOutbound || this.#outboundQueue.length > 0) {
      this.#outboundQueue.push({ kind: "close", code: closeCode, reason: closeReason });
      this.#drainOutbound();
      return;
    }

    this.#finishLocalClose(closeCode, closeReason);
  }

  #getAttributeHandler(type: string): EventListener | null {
    const entry = this.#listeners.find((item) => item.attribute && item.type === type);
    return entry && typeof entry.listener === "function" ? entry.listener : null;
  }

  #setAttributeHandler(type: string, handler: unknown): void {
    const index = this.#listeners.findIndex((item) => item.attribute && item.type === type);
    if (typeof handler !== "function") {
      if (index !== -1) this.#listeners.splice(index, 1);
      return;
    }
    const record: ListenerRecord = {
      type,
      listener: handler as EventListener,
      capture: false,
      once: false,
      attribute: true,
      removeAbortListener: null,
    };
    if (index !== -1) {
      this.#listeners[index] = record;
    } else {
      this.#listeners.push(record);
    }
  }

  #clearOpenTimer(): void {
    if (this.#openTimer !== null) {
      clearTimeout(this.#openTimer);
      this.#openTimer = null;
    }
  }

  #clearOutboundQueue(): void {
    this.#outboundQueue.length = 0;
    this.#pendingBufferedBytes = 0;
    this.#drainingOutbound = false;
  }

  #sendPacketOrFail(packet: PavraPacket): boolean {
    if (this.#tunnel === null) return false;
    try {
      this.#tunnel.sendPacket(packet);
      return true;
    } catch (cause) {
      this.#failClosed(cause);
      return false;
    }
  }

  #finishLocalClose(code: number, reason: string): void {
    const tunnel = this.#tunnel;
    if (tunnel === null) {
      this.#finalizeClosed(code, reason, false);
      return;
    }
    try {
      tunnel.sendPacket({ type: "close", code, reason });
    } catch {
      // Outer socket may already be closing; still close outer and destroy cipher.
    }
    tunnel.close();
  }

  #drainOutbound(): void {
    if (this.#drainingOutbound) return;
    this.#drainingOutbound = true;

    const pump = () => {
      while (this.#outboundQueue.length > 0) {
        if (this.#readyState === PavraWebSocket.CLOSED || this.#tunnel === null) {
          this.#clearOutboundQueue();
          return;
        }
        const item = this.#outboundQueue.shift()!;
        if (item.kind === "close") {
          this.#drainingOutbound = false;
          this.#finishLocalClose(item.code, item.reason);
          return;
        }
        if (item.kind === "text") {
          this.#pendingBufferedBytes = Math.max(0, this.#pendingBufferedBytes - item.size);
          if (!this.#sendPacketOrFail({ type: "text", data: item.data })) {
            this.#clearOutboundQueue();
            return;
          }
          continue;
        }
        if (item.kind === "binary") {
          this.#pendingBufferedBytes = Math.max(0, this.#pendingBufferedBytes - item.size);
          if (!this.#sendPacketOrFail({ type: "binary", data: item.data })) {
            this.#clearOutboundQueue();
            return;
          }
          continue;
        }
        void blobToBytes(item.blob).then(
          (bytes) => {
            this.#pendingBufferedBytes = Math.max(0, this.#pendingBufferedBytes - item.size);
            if (this.#readyState === PavraWebSocket.CLOSED || this.#tunnel === null) {
              this.#clearOutboundQueue();
              return;
            }
            if (bytes.byteLength > PAVRA_MAX_BODY) {
              this.#failClosed(new TypeError("Pavra WebSocket message exceeds maximum size."));
              return;
            }
            if (!this.#sendPacketOrFail({ type: "binary", data: bytes })) {
              this.#clearOutboundQueue();
              return;
            }
            pump();
          },
          (cause) => {
            this.#pendingBufferedBytes = Math.max(0, this.#pendingBufferedBytes - item.size);
            this.#failClosed(cause);
          },
        );
        return;
      }
      this.#drainingOutbound = false;
    };

    pump();
  }

  #emitErrorOnce(detail: string, error: unknown): void {
    if (this.#emittedError) return;
    this.#emittedError = true;
    this.dispatchEvent(createErrorEvent(detail, error, this));
  }

  #finalizeClosed(code: number, reason: string, wasClean: boolean): void {
    if (this.#readyState === PavraWebSocket.CLOSED) return;
    this.#clearOpenTimer();
    this.#clearOutboundQueue();
    this.#tunnel = null;
    this.#readyState = PavraWebSocket.CLOSED;
    this.dispatchEvent(createCloseEvent(code, reason, wasClean, this));
  }

  #failClosed(cause: unknown, reason = ""): void {
    if (this.#readyState === PavraWebSocket.CLOSED) return;
    this.#clearOpenTimer();
    this.#clearOutboundQueue();
    const tunnel = this.#tunnel;
    this.#tunnel = null;
    tunnel?.destroy();
    const error = cause instanceof Error ? cause : new Error("pavra websocket error", { cause });
    this.#emitErrorOnce(error.message || "pavra websocket error", error);
    this.#finalizeClosed(1006, reason, false);
  }

  #handleTunnelClose(outerClose: {
    readonly code: number;
    readonly reason: string;
    readonly wasClean: boolean;
  }): void {
    if (this.#readyState === PavraWebSocket.CLOSED) return;
    if (this.#localClose !== null) {
      const { code, reason } = this.#localClose;
      this.#finalizeClosed(code, reason, this.#wsReady && outerClose.wasClean);
      return;
    }
    this.#emitErrorOnce(
      "pavra relay closed unexpectedly",
      new Error("pavra relay closed unexpectedly"),
    );
    this.#finalizeClosed(1006, "", false);
  }

  #handlePacket(packet: PavraPacket): void {
    if (this.#readyState === PavraWebSocket.CLOSED) return;

    if (!this.#wsReady) {
      if (packet.type === "ready") {
        if (packet.protocol !== "" && !this.#requestedProtocols.includes(packet.protocol)) {
          this.#failClosed(
            new TypeError("Pavra WebSocket server selected unexpected subprotocol."),
          );
          return;
        }
        this.#wsReady = true;
        this.#clearOpenTimer();
        if (this.#localClose !== null) {
          this.#finishLocalClose(this.#localClose.code, this.#localClose.reason);
          return;
        }
        this.#protocol = packet.protocol;
        this.#readyState = PavraWebSocket.OPEN;
        this.dispatchEvent(createSimpleEvent("open", this));
        return;
      }
      if (packet.type === "error") {
        this.#failClosed(new Error(packet.message || "pavra relay error"), packet.message);
        return;
      }
      if (packet.type === "close") {
        const tunnel = this.#tunnel;
        this.#tunnel = null;
        tunnel?.destroy();
        this.#finalizeClosed(normalizeRemoteCloseCode(packet.code), packet.reason, false);
        return;
      }
      this.#failClosed(new TypeError("Unexpected Pavra WebSocket handshake packet."));
      return;
    }

    if (packet.type === "text") {
      if (this.#readyState !== PavraWebSocket.OPEN) return;
      this.dispatchEvent(createMessageEvent(packet.data, this.#origin, this));
      return;
    }

    if (packet.type === "binary") {
      if (this.#readyState !== PavraWebSocket.OPEN) return;
      const buffer = toExactArrayBuffer(packet.data);
      const payload =
        this.#binaryType === "blob" && typeof Blob === "function" ? new Blob([buffer]) : buffer;
      this.dispatchEvent(createMessageEvent(payload, this.#origin, this));
      return;
    }

    if (packet.type === "close") {
      const code = normalizeRemoteCloseCode(packet.code);
      const reason = packet.reason;
      const tunnel = this.#tunnel;
      this.#clearOutboundQueue();
      if (tunnel !== null && this.#localClose === null) {
        try {
          tunnel.sendPacket({ type: "close", code, reason });
        } catch {
          // Best-effort close acknowledgement before destroying the cipher.
        }
      }
      this.#tunnel = null;
      tunnel?.destroy();
      this.#finalizeClosed(code, reason, true);
      return;
    }

    if (packet.type === "error") {
      this.#failClosed(new Error(packet.message || "pavra relay error"), packet.message);
      return;
    }

    this.#failClosed(new TypeError("Unexpected Pavra WebSocket packet."));
  }
}

export function createPavraWebSocketClass(
  options: PavraWebSocketOptions = {},
): typeof globalThis.WebSocket {
  const resolveFallback = () => unwrapNativeWebSocket(options.fallbackWebSocket);

  const PavraAwareWebSocket = function PavraAwareWebSocket(
    url: string | URL,
    protocols?: string | string[],
  ) {
    if (!new.target) {
      throw new TypeError("WebSocket constructor cannot be invoked without 'new'.");
    }
    const resolved = resolvePavraRelayUrl(url, "ws");
    if (resolved !== null) {
      return new PavraWebSocket(url, protocols, {
        ...options,
        WebSocket: options.WebSocket ?? resolveFallback(),
      });
    }
    const NativeWebSocket = resolveFallback();
    return protocols === undefined ? new NativeWebSocket(url) : new NativeWebSocket(url, protocols);
  } as unknown as typeof globalThis.WebSocket;

  Object.defineProperties(PavraAwareWebSocket, {
    CONNECTING: { value: 0, enumerable: true },
    OPEN: { value: 1, enumerable: true },
    CLOSING: { value: 2, enumerable: true },
    CLOSED: { value: 3, enumerable: true },
    [Symbol.hasInstance]: {
      value(instance: unknown): boolean {
        if (instance instanceof PavraWebSocket) return true;
        try {
          const NativeWebSocket = resolveFallback();
          return instance instanceof NativeWebSocket;
        } catch {
          return false;
        }
      },
      configurable: true,
    },
  });

  if (options.fallbackWebSocket !== undefined) {
    Object.defineProperty(PavraAwareWebSocket, PAVRA_ORIGINAL_WEBSOCKET, {
      value: unwrapNativeWebSocket(options.fallbackWebSocket),
      configurable: true,
    });
  }

  return PavraAwareWebSocket;
}

export function createPavraWebSocketConstructor(
  options: PavraWebSocketConstructorOptions = {},
): (url: string, wsOptions?: Socket.WebSocketConstructorOptions) => Socket.WebSocketLike {
  return (url, wsOptions) => {
    const resolved = resolvePavraRelayUrl(url, "ws");
    if (resolved !== null) {
      if (wsOptions !== undefined && typeof wsOptions !== "string" && !Array.isArray(wsOptions)) {
        throw new TypeError(
          "WebSocket client options are not supported by the Pavra relay WebSocket constructor.",
        );
      }
      return new PavraWebSocket(url, wsOptions, options);
    }
    if (options.fallbackConstructor !== undefined) {
      return options.fallbackConstructor(url, wsOptions);
    }
    if (wsOptions !== undefined && typeof wsOptions !== "string" && !Array.isArray(wsOptions)) {
      throw new TypeError(
        "WebSocket client options are not supported by the global WebSocket constructor",
      );
    }
    const NativeWebSocket = unwrapNativeWebSocket(options.fallbackWebSocket);
    return (wsOptions === undefined
      ? new NativeWebSocket(url)
      : new NativeWebSocket(url, wsOptions)) as unknown as Socket.WebSocketLike;
  };
}

export function layerPavraWebSocketConstructor(
  options: PavraWebSocketConstructorOptions = {},
): Layer.Layer<Socket.WebSocketConstructor> {
  return Layer.succeed(Socket.WebSocketConstructor)(createPavraWebSocketConstructor(options));
}
