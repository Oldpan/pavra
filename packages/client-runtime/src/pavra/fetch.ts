// oxlint-disable effecttsgo/global-timers -- Imperative fetch timeout timers must arm and clear synchronously.
import { PAVRA_MAX_BODY, type PavraPacket } from "@t3tools/shared/pavra/relay";

import {
  createAbortError,
  createPavraResponse,
  createTimeoutError,
  extractRequestBody,
  isRequestLike,
  normalizeHeaders,
  PAVRA_ORIGINAL_FETCH,
  type PavraOuterWebSocketConstructor,
  unwrapNativeFetch,
} from "./compat.ts";
import { type PavraRandomBytes, resolvePavraRandomBytes } from "./random.ts";
import { openPavraTunnel, type PavraTunnelHandle } from "./session.ts";
import { resolvePavraRelayUrl } from "./url.ts";

const STANDARD_HTTP_METHODS = new Set(["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]);
const EMPTY_BYTES = new Uint8Array(new ArrayBuffer(0));

export interface PavraFetchOptions {
  readonly fallbackFetch?: typeof globalThis.fetch | undefined;
  readonly WebSocket?: PavraOuterWebSocketConstructor | undefined;
  readonly randomBytes?: PavraRandomBytes | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

function normalizeMethod(rawMethod: string): string {
  const upper = rawMethod.toUpperCase();
  return STANDARD_HTTP_METHODS.has(upper) ? upper : rawMethod;
}

function readInputUrl(input: RequestInfo | URL): string | URL {
  if (typeof input === "string" || input instanceof URL) return input;
  if (isRequestLike(input)) return input.url;
  return String(input);
}

function resolveRequestSignal(input: RequestInfo | URL, init?: RequestInit): AbortSignal | null {
  if (init !== undefined && "signal" in init) {
    return init.signal ?? null;
  }
  if (isRequestLike(input)) {
    return input.signal ?? null;
  }
  return null;
}

export function createPavraFetch(options: PavraFetchOptions = {}): typeof globalThis.fetch {
  const pavraFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = readInputUrl(input);
    const resolved = resolvePavraRelayUrl(rawUrl, "http");
    if (resolved === null) {
      const nativeFetch = unwrapNativeFetch(options.fallbackFetch);
      return nativeFetch(input, init);
    }

    const signal = resolveRequestSignal(input, init);
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }

    const method = normalizeMethod(
      init?.method ?? (isRequestLike(input) ? input.method : undefined) ?? "GET",
    );
    const headers =
      init?.headers !== undefined
        ? normalizeHeaders(init.headers)
        : isRequestLike(input)
          ? normalizeHeaders(input.headers)
          : {};

    const randomBytes = resolvePavraRandomBytes(options.randomBytes);
    const bodyResult = await extractRequestBody({
      input,
      init,
      method,
      signal,
      randomBytes,
    });

    if (bodyResult.bytes.byteLength > PAVRA_MAX_BODY) {
      throw new TypeError("Pavra HTTP request body exceeds maximum size.");
    }
    if (bodyResult.contentType !== null && headers["content-type"] === undefined) {
      headers["content-type"] = bodyResult.contentType;
    }

    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      let tunnel: PavraTunnelHandle | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let pendingResponse: {
        readonly status: number;
        readonly headers: Record<string, string>;
        readonly size: number;
      } | null = null;

      const clearTimersAndAbort = () => {
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        signal?.removeEventListener("abort", onAbort);
      };

      const finishResolve = (response: Response) => {
        if (settled) return;
        settled = true;
        clearTimersAndAbort();
        tunnel?.destroy();
        tunnel = null;
        resolve(response);
      };

      const finishReject = (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimersAndAbort();
        tunnel?.destroy();
        tunnel = null;
        reject(
          error instanceof Error ? error : new Error("pavra http request failed", { cause: error }),
        );
      };

      const onAbort = () => {
        finishReject(createAbortError(signal?.reason));
      };

      if (signal !== null) {
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
          return;
        }
      }

      if (
        options.timeoutMs !== undefined &&
        Number.isFinite(options.timeoutMs) &&
        options.timeoutMs > 0
      ) {
        timeoutTimer = setTimeout(() => {
          finishReject(createTimeoutError("pavra http request timed out"));
        }, options.timeoutMs);
      }

      const handlePacket = (packet: PavraPacket) => {
        if (settled) return;
        if (pendingResponse === null) {
          if (packet.type === "error") {
            finishReject(new Error(packet.message || "pavra relay error"));
            return;
          }
          if (packet.type !== "response") {
            finishReject(new TypeError("Unexpected Pavra HTTP response packet."));
            return;
          }
          if (
            !Number.isInteger(packet.status) ||
            packet.status < 200 ||
            packet.status > 599 ||
            !Number.isSafeInteger(packet.size) ||
            packet.size < 0 ||
            packet.size > PAVRA_MAX_BODY
          ) {
            finishReject(new TypeError("Invalid Pavra HTTP response metadata."));
            return;
          }
          if (packet.size === 0) {
            finishResolve(
              createPavraResponse({
                status: packet.status,
                headers: packet.headers,
                body: EMPTY_BYTES,
                url: resolved.url,
              }),
            );
            return;
          }
          pendingResponse = {
            status: packet.status,
            headers: packet.headers,
            size: packet.size,
          };
          return;
        }

        if (packet.type === "error") {
          finishReject(new Error(packet.message || "pavra relay error"));
          return;
        }
        if (packet.type !== "binary") {
          finishReject(new TypeError("Unexpected Pavra HTTP response body packet."));
          return;
        }
        if (packet.data.byteLength !== pendingResponse.size) {
          finishReject(new TypeError("Pavra HTTP response body size mismatch."));
          return;
        }
        const meta = pendingResponse;
        pendingResponse = null;
        finishResolve(
          createPavraResponse({
            status: meta.status,
            headers: meta.headers,
            body: packet.data,
            url: resolved.url,
          }),
        );
      };

      try {
        const openedTunnel = openPavraTunnel({
          connectUrl: resolved.connectUrl,
          publicKey: resolved.publicKey,
          randomBytes,
          WebSocket: options.WebSocket,
          handshakeTimeoutMs: options.handshakeTimeoutMs,
          callbacks: {
            onReady(activeTunnel) {
              if (settled) {
                activeTunnel.destroy();
                return;
              }
              tunnel = activeTunnel;
              const packets: Array<PavraPacket> = [
                {
                  type: "http",
                  method,
                  path: resolved.path,
                  headers,
                  size: bodyResult.bytes.byteLength,
                },
              ];
              if (bodyResult.bytes.byteLength > 0) {
                packets.push({ type: "binary", data: bodyResult.bytes });
              }
              try {
                activeTunnel.sendPackets(packets);
              } catch (cause) {
                finishReject(cause);
              }
            },
            onPacket: handlePacket,
            onError(error) {
              finishReject(error);
            },
            onClose() {
              finishReject(new Error("pavra relay closed before HTTP response completed"));
            },
          },
        });
        if (settled) {
          openedTunnel.destroy();
        } else {
          tunnel = openedTunnel;
        }
      } catch (cause) {
        finishReject(cause);
      }
    });
  }) as typeof globalThis.fetch;

  if (options.fallbackFetch !== undefined) {
    Object.defineProperty(pavraFetch, PAVRA_ORIGINAL_FETCH, {
      value: unwrapNativeFetch(options.fallbackFetch),
      configurable: true,
    });
  }

  return pavraFetch;
}
