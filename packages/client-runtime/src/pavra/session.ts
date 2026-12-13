// oxlint-disable effecttsgo/global-timers -- Imperative WebSocket handshake timeouts must arm and clear synchronously.
import { createClientHandshake, type PavraCipher } from "@t3tools/shared/pavra/noise";
import { createPavraCodec, type PavraPacket } from "@t3tools/shared/pavra/relay";

import {
  createTimeoutError,
  type PavraOuterWebSocket,
  type PavraOuterWebSocketConstructor,
  toOuterBinaryPayload,
  unwrapNativeWebSocket,
} from "./compat.ts";
import type { PavraRandomBytes } from "./random.ts";

export interface PavraTunnelCallbacks {
  readonly onReady: (tunnel: PavraTunnelHandle) => void;
  readonly onPacket: (packet: PavraPacket) => void;
  readonly onError: (error: Error) => void;
  readonly onClose: (event: {
    readonly code: number;
    readonly reason: string;
    readonly wasClean: boolean;
  }) => void;
}

export interface PavraTunnelHandle {
  readonly sendPacket: (packet: PavraPacket) => void;
  readonly sendPackets: (packets: ReadonlyArray<PavraPacket>) => void;
  readonly bufferedAmount: () => number;
  readonly close: () => void;
  readonly destroy: () => void;
}

type InboundItem =
  | { readonly kind: "message"; readonly data: unknown }
  | { readonly kind: "error"; readonly error: unknown }
  | {
      readonly kind: "close";
      readonly code: number;
      readonly reason: string;
      readonly wasClean: boolean;
    };

function safeCloseOuter(outer: PavraOuterWebSocket): void {
  if (outer.readyState >= 2) return;
  try {
    outer.close(1000);
  } catch {
    try {
      outer.close();
    } catch {
      // Outer socket is already closed or tearing down.
    }
  }
}

function toError(cause: unknown, fallback: string): Error {
  if (cause instanceof Error) return cause;
  return new Error(fallback, { cause });
}

export function openPavraTunnel(options: {
  readonly connectUrl: string;
  readonly publicKey: Uint8Array;
  readonly randomBytes: PavraRandomBytes;
  readonly WebSocket?: PavraOuterWebSocketConstructor | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly callbacks: PavraTunnelCallbacks;
}): PavraTunnelHandle {
  const handshake = createClientHandshake(options.publicKey, options.randomBytes);
  const OuterWebSocket = unwrapNativeWebSocket(options.WebSocket);
  const outer = new OuterWebSocket(options.connectUrl);
  try {
    outer.binaryType = "arraybuffer";
  } catch {
    // Some minimal socket shims expose binaryType as readonly.
  }

  let cipher: PavraCipher | null = null;
  let codec: ReturnType<typeof createPavraCodec> | null = null;
  let helloSent = false;
  let handshakeDone = false;
  let closing = false;
  let destroyed = false;
  let closeNotified = false;
  let handshakeTimer: ReturnType<typeof setTimeout> | null = null;

  const inboundQueue: Array<InboundItem> = [];
  let drainingInbound = false;

  const clearHandshakeTimer = () => {
    if (handshakeTimer !== null) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
  };

  const destroyCipher = () => {
    const active = cipher;
    cipher = null;
    codec = null;
    active?.destroy();
  };

  const detachOuter = () => {
    outer.removeEventListener("open", onOuterOpen);
    outer.removeEventListener("message", onOuterMessage);
    outer.removeEventListener("error", onOuterError);
    outer.removeEventListener("close", onOuterClose);
  };

  const destroyInternal = (closeOuter: boolean) => {
    if (destroyed) return;
    destroyed = true;
    clearHandshakeTimer();
    inboundQueue.length = 0;
    detachOuter();
    destroyCipher();
    if (closeOuter) safeCloseOuter(outer);
  };

  const failProtocol = (error: Error) => {
    if (destroyed) return;
    destroyInternal(true);
    options.callbacks.onError(error);
    if (!closeNotified) {
      closeNotified = true;
      options.callbacks.onClose({ code: 1006, reason: "", wasClean: false });
    }
  };

  const handleBinaryPayload = (bytes: Uint8Array<ArrayBuffer>) => {
    if (destroyed) return;
    if (!handshakeDone) {
      try {
        cipher = handshake.finish(bytes);
        codec = createPavraCodec(cipher);
        handshakeDone = true;
        clearHandshakeTimer();
      } catch (cause) {
        failProtocol(toError(cause, "pavra noise handshake failed"));
        return;
      }
      options.callbacks.onReady(handle);
      return;
    }
    const activeCodec = codec;
    if (activeCodec === null) {
      failProtocol(new Error("pavra codec unavailable"));
      return;
    }
    let packet: PavraPacket | null;
    try {
      packet = activeCodec.push(bytes);
    } catch (cause) {
      failProtocol(toError(cause, "pavra frame decode failed"));
      return;
    }
    if (packet !== null && !destroyed) {
      options.callbacks.onPacket(packet);
    }
  };

  const handleInboundItemSync = (item: InboundItem): Promise<void> | null => {
    if (destroyed) return null;
    if (item.kind === "error") {
      options.callbacks.onError(toError(item.error, "pavra relay transport error"));
      return null;
    }
    if (item.kind === "close") {
      destroyInternal(false);
      if (!closeNotified) {
        closeNotified = true;
        options.callbacks.onClose({
          code: item.code,
          reason: item.reason,
          wasClean: item.wasClean,
        });
      }
      return null;
    }
    const payload = toOuterBinaryPayload(item.data);
    if (payload === null) {
      failProtocol(new TypeError("pavra relay received unexpected non-binary frame"));
      return null;
    }
    if (payload instanceof Promise) {
      return payload.then(
        (bytes) => {
          handleBinaryPayload(bytes);
        },
        (cause) => {
          failProtocol(toError(cause, "pavra relay failed reading binary frame"));
        },
      );
    }
    handleBinaryPayload(payload);
    return null;
  };

  const drainInboundQueue = () => {
    if (drainingInbound) return;
    drainingInbound = true;
    const step = () => {
      while (!destroyed && inboundQueue.length > 0) {
        const next = inboundQueue.shift()!;
        const pending = handleInboundItemSync(next);
        if (pending !== null) {
          void pending.then(step);
          return;
        }
      }
      drainingInbound = false;
    };
    step();
  };

  const enqueueInbound = (item: InboundItem) => {
    if (destroyed) return;
    if (!drainingInbound && inboundQueue.length === 0) {
      const pending = handleInboundItemSync(item);
      if (pending !== null) {
        drainingInbound = true;
        void pending.then(() => {
          drainingInbound = false;
          if (!destroyed && inboundQueue.length > 0) {
            drainInboundQueue();
          }
        });
      }
      return;
    }
    inboundQueue.push(item);
    drainInboundQueue();
  };

  const onOuterOpen = () => {
    if (destroyed || helloSent) return;
    helloSent = true;
    try {
      outer.send(handshake.hello);
    } catch (cause) {
      failProtocol(toError(cause, "pavra handshake send failed"));
    }
  };

  const onOuterMessage = (event: unknown) => {
    if (closing || destroyed) return;
    const data =
      typeof event === "object" && event !== null && "data" in event
        ? (event as { readonly data: unknown }).data
        : undefined;
    enqueueInbound({ kind: "message", data });
  };

  const onOuterError = (event: unknown) => {
    if (closing || destroyed) return;
    const error =
      typeof event === "object" && event !== null && "error" in event
        ? (event as { readonly error: unknown }).error
        : event;
    enqueueInbound({ kind: "error", error });
  };

  const onOuterClose = (event: unknown) => {
    const record =
      typeof event === "object" && event !== null
        ? (event as {
            readonly code?: unknown;
            readonly reason?: unknown;
            readonly wasClean?: unknown;
          })
        : undefined;
    const closeInfo = {
      code: typeof record?.code === "number" ? record.code : 1006,
      reason: typeof record?.reason === "string" ? record.reason : "",
      wasClean: record?.wasClean === true,
    };
    if (closing) {
      destroyInternal(false);
      if (!closeNotified) {
        closeNotified = true;
        options.callbacks.onClose(closeInfo);
      }
      return;
    }
    enqueueInbound({ kind: "close", ...closeInfo });
  };

  const sendPackets = (packets: ReadonlyArray<PavraPacket>) => {
    if (destroyed || codec === null) {
      throw new Error("pavra tunnel is not ready for sending");
    }
    try {
      for (const packet of packets) {
        for (const encryptedChunk of codec.encode(packet)) {
          outer.send(encryptedChunk);
        }
      }
    } catch (cause) {
      destroyInternal(true);
      throw cause;
    }
  };

  const handle: PavraTunnelHandle = {
    sendPacket(packet) {
      sendPackets([packet]);
    },
    sendPackets,
    bufferedAmount() {
      return typeof outer.bufferedAmount === "number" ? outer.bufferedAmount : 0;
    },
    close() {
      if (destroyed || closing) return;
      closing = true;
      clearHandshakeTimer();
      inboundQueue.length = 0;
      outer.removeEventListener("open", onOuterOpen);
      outer.removeEventListener("message", onOuterMessage);
      outer.removeEventListener("error", onOuterError);
      destroyCipher();
      if (outer.readyState === 3) {
        destroyInternal(false);
        if (!closeNotified) {
          closeNotified = true;
          options.callbacks.onClose({ code: 1000, reason: "", wasClean: true });
        }
        return;
      }
      safeCloseOuter(outer);
    },
    destroy() {
      destroyInternal(true);
    },
  };

  outer.addEventListener("open", onOuterOpen);
  outer.addEventListener("message", onOuterMessage);
  outer.addEventListener("error", onOuterError);
  outer.addEventListener("close", onOuterClose);

  if (
    options.handshakeTimeoutMs !== undefined &&
    Number.isFinite(options.handshakeTimeoutMs) &&
    options.handshakeTimeoutMs > 0
  ) {
    handshakeTimer = setTimeout(() => {
      if (!handshakeDone && !destroyed) {
        failProtocol(createTimeoutError("pavra relay handshake timed out"));
      }
    }, options.handshakeTimeoutMs);
  }

  if (outer.readyState === 1) {
    onOuterOpen();
  }

  return handle;
}
