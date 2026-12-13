import {
  PAVRA_ORIGINAL_FETCH,
  PAVRA_ORIGINAL_WEBSOCKET,
  type PavraOuterWebSocketConstructor,
  unwrapNativeFetch,
  unwrapNativeWebSocket,
} from "./compat.ts";
import { createPavraFetch } from "./fetch.ts";
import {
  getDefaultPavraRandomBytes,
  type PavraRandomBytes,
  setDefaultPavraRandomBytes,
} from "./random.ts";
import { isPavraVirtualUrl } from "./url.ts";
import { createPavraWebSocketClass } from "./webSocket.ts";

export interface PavraGlobalTransportOptions {
  readonly randomBytes?: PavraRandomBytes | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly fetchTimeoutMs?: number | undefined;
  readonly wsOpenTimeoutMs?: number | undefined;
  readonly fallbackFetch?: typeof globalThis.fetch | undefined;
  readonly fallbackWebSocket?: PavraOuterWebSocketConstructor | undefined;
  readonly WebSocket?: PavraOuterWebSocketConstructor | undefined;
}

/**
 * Installs `*.pavra.invalid` proxy wrappers on `globalThis.fetch` and `globalThis.WebSocket`.
 * Ordinary URLs pass straight through to the captured native implementations.
 */
export function installPavraGlobalTransport(options: PavraGlobalTransportOptions = {}): () => void {
  const originalFetch = unwrapNativeFetch(options.fallbackFetch);
  const originalWebSocket = unwrapNativeWebSocket(options.fallbackWebSocket);
  const outerWebSocket = options.WebSocket ?? originalWebSocket;

  const previousRandomBytes = getDefaultPavraRandomBytes();
  if (options.randomBytes !== undefined) {
    setDefaultPavraRandomBytes(options.randomBytes);
  }

  const wrappedFetch = createPavraFetch({
    fallbackFetch: originalFetch,
    WebSocket: outerWebSocket,
    randomBytes: options.randomBytes,
    handshakeTimeoutMs: options.handshakeTimeoutMs,
    timeoutMs: options.fetchTimeoutMs,
  });
  Object.defineProperty(wrappedFetch, PAVRA_ORIGINAL_FETCH, {
    value: originalFetch,
    configurable: true,
  });
  const nativePreconnect = (
    originalFetch as unknown as {
      readonly preconnect?: (url: string | URL, init?: unknown) => void;
    }
  ).preconnect;
  if (typeof nativePreconnect === "function") {
    Object.defineProperty(wrappedFetch, "preconnect", {
      value(url: string | URL, init?: unknown) {
        if (isPavraVirtualUrl(url)) return;
        return nativePreconnect.call(originalFetch, url, init);
      },
      configurable: true,
    });
  }

  const wrappedWebSocket = createPavraWebSocketClass({
    fallbackWebSocket: originalWebSocket,
    WebSocket: outerWebSocket,
    randomBytes: options.randomBytes,
    handshakeTimeoutMs: options.handshakeTimeoutMs,
    openTimeoutMs: options.wsOpenTimeoutMs,
  });
  Object.defineProperty(wrappedWebSocket, PAVRA_ORIGINAL_WEBSOCKET, {
    value: originalWebSocket,
    configurable: true,
  });

  globalThis.fetch = wrappedFetch;
  globalThis.WebSocket = wrappedWebSocket;

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    if (globalThis.fetch === wrappedFetch) {
      globalThis.fetch = originalFetch;
    }
    if (globalThis.WebSocket === wrappedWebSocket) {
      globalThis.WebSocket = originalWebSocket as unknown as typeof globalThis.WebSocket;
    }
    if (options.randomBytes !== undefined && getDefaultPavraRandomBytes() === options.randomBytes) {
      setDefaultPavraRandomBytes(previousRandomBytes);
    }
  };
}
