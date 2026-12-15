import { PAVRA_MAX_BODY } from "@t3tools/shared/pavra/relay";

import type { PavraRandomBytes } from "./random.ts";

export const PAVRA_ORIGINAL_FETCH = Symbol.for("@t3tools/client-runtime/pavra/originalFetch");
export const PAVRA_ORIGINAL_WEBSOCKET = Symbol.for(
  "@t3tools/client-runtime/pavra/originalWebSocket",
);

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();
const EMPTY_BYTES = new Uint8Array(new ArrayBuffer(0));
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export interface PavraOuterWebSocket {
  binaryType: string;
  readonly readyState: number;
  readonly bufferedAmount?: number;
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
    options?: { readonly once?: boolean },
  ): void;
  removeEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void;
  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void;
  close(code?: number, reason?: string): void;
}

export type PavraOuterWebSocketConstructor = new (
  url: string | URL,
  protocols?: string | string[],
) => PavraOuterWebSocket;

type WrappedFetch = typeof globalThis.fetch & {
  [PAVRA_ORIGINAL_FETCH]?: typeof globalThis.fetch;
};

type WrappedWebSocket = PavraOuterWebSocketConstructor & {
  [PAVRA_ORIGINAL_WEBSOCKET]?: PavraOuterWebSocketConstructor;
};

export function unwrapNativeFetch(candidate?: typeof globalThis.fetch): typeof globalThis.fetch {
  const current = (candidate ?? globalThis.fetch) as WrappedFetch | undefined;
  if (typeof current !== "function") {
    throw new Error("fetch is unavailable in this runtime.");
  }
  return current[PAVRA_ORIGINAL_FETCH] ?? current;
}

export function unwrapNativeWebSocket(
  candidate?: PavraOuterWebSocketConstructor,
): PavraOuterWebSocketConstructor {
  const current = (candidate ??
    (globalThis.WebSocket as unknown as PavraOuterWebSocketConstructor | undefined)) as
    | WrappedWebSocket
    | undefined;
  if (typeof current !== "function") {
    throw new Error("WebSocket is unavailable in this runtime.");
  }
  return current[PAVRA_ORIGINAL_WEBSOCKET] ?? current;
}

export function isBlob(value: unknown): value is Blob {
  if (typeof Blob !== "undefined" && value instanceof Blob) return true;
  return (
    typeof value === "object" &&
    value !== null &&
    Object.prototype.toString.call(value) === "[object Blob]"
  );
}

export function isRequestLike(input: unknown): input is Request {
  if (typeof input !== "object" || input === null || input instanceof URL) return false;
  return typeof (input as { readonly url?: unknown }).url === "string";
}

function isReadableStreamLike(value: unknown): value is ReadableStream<Uint8Array> {
  if (typeof ReadableStream !== "undefined" && value instanceof ReadableStream) return true;
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { readonly getReader?: unknown }).getReader === "function"
  );
}

function isFormDataLike(value: unknown): value is FormData {
  if (typeof FormData !== "undefined" && value instanceof FormData) return true;
  return (
    typeof value === "object" &&
    value !== null &&
    Object.prototype.toString.call(value) === "[object FormData]"
  );
}

function isUrlSearchParamsLike(value: unknown): value is URLSearchParams {
  if (typeof URLSearchParams !== "undefined" && value instanceof URLSearchParams) return true;
  return (
    typeof value === "object" &&
    value !== null &&
    Object.prototype.toString.call(value) === "[object URLSearchParams]"
  );
}

export function toOwnedUint8Array(
  data: ArrayBufferLike | ArrayBufferView,
): Uint8Array<ArrayBuffer> {
  if (ArrayBuffer.isView(data)) {
    const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const copy = new Uint8Array(new ArrayBuffer(view.byteLength));
    copy.set(view);
    return copy;
  }
  const view = new Uint8Array(data);
  const copy = new Uint8Array(new ArrayBuffer(view.byteLength));
  copy.set(view);
  return copy;
}

export function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy.buffer;
}

export async function blobToBytes(blob: Blob): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof blob.arrayBuffer === "function") {
    return toOwnedUint8Array(await blob.arrayBuffer());
  }
  if (typeof FileReader !== "undefined") {
    return new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (reader.result instanceof ArrayBuffer) {
          resolve(toOwnedUint8Array(reader.result));
        } else {
          reject(new TypeError("Failed to read Blob as ArrayBuffer."));
        }
      };
      reader.onerror = () => {
        reject(reader.error ?? new TypeError("Failed to read Blob."));
      };
      reader.readAsArrayBuffer(blob);
    });
  }
  if (typeof Response === "function") {
    return toOwnedUint8Array(await new Response(blob).arrayBuffer());
  }
  throw new TypeError("Blob reading is unavailable in this runtime.");
}

export function toOuterBinaryPayload(
  data: unknown,
): Uint8Array<ArrayBuffer> | Promise<Uint8Array<ArrayBuffer>> | null {
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    return toOwnedUint8Array(data);
  }
  if (isBlob(data)) {
    return blobToBytes(data);
  }
  return null;
}

export function encodeUtf8(value: string): Uint8Array<ArrayBuffer> {
  const encoded = utf8Encoder.encode(value);
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

function decodeUtf8(bytes: Uint8Array): string {
  return utf8Decoder.decode(bytes);
}

export function normalizeHeaders(input?: HeadersInit): Record<string, string> {
  const result: Record<string, string> = {};
  if (input === undefined) return result;
  const append = (rawKey: string, rawValue: string) => {
    const key = rawKey.toLowerCase();
    const existing = result[key];
    result[key] = existing === undefined ? rawValue : `${existing}, ${rawValue}`;
  };
  if (Array.isArray(input)) {
    for (const pair of input) {
      if (pair.length >= 2) {
        append(String(pair[0]), String(pair[1]));
      }
    }
    return result;
  }
  if (
    typeof input === "object" &&
    input !== null &&
    typeof (input as Headers).forEach === "function"
  ) {
    (input as Headers).forEach((value, key) => {
      append(String(key), String(value));
    });
    return result;
  }
  for (const [key, value] of Object.entries(input)) {
    append(key, String(value));
  }
  return result;
}

function escapeMultipartParam(value: string): string {
  return value.replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/"/g, "%22");
}

function bytesToHexLower(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

function concatBytes(
  chunks: ReadonlyArray<Uint8Array>,
  totalLength: number,
): Uint8Array<ArrayBuffer> {
  const merged = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function encodeMultipartFormData(
  formData: FormData,
  randomBytes: PavraRandomBytes,
): Promise<{ readonly bytes: Uint8Array<ArrayBuffer>; readonly contentType: string }> {
  const boundary = `----PavraFormBoundary${bytesToHexLower(randomBytes(16))}`;
  const entries: Array<[string, FormDataEntryValue]> = [];
  if (typeof formData.forEach === "function") {
    formData.forEach((value, key) => {
      entries.push([String(key), value]);
    });
  } else if (typeof formData.entries === "function") {
    for (const [key, value] of formData.entries()) {
      entries.push([String(key), value]);
    }
  } else {
    throw new TypeError("FormData serialization is unavailable in this runtime.");
  }

  const parts: Array<Uint8Array> = [];
  let totalLength = 0;
  const pushBytes = (chunk: Uint8Array) => {
    totalLength += chunk.byteLength;
    if (totalLength > PAVRA_MAX_BODY) {
      throw new TypeError("Pavra HTTP request body exceeds maximum size.");
    }
    parts.push(chunk);
  };

  for (const [name, value] of entries) {
    const safeName = escapeMultipartParam(name);
    if (typeof value === "string") {
      pushBytes(
        encodeUtf8(`--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n`),
      );
      pushBytes(encodeUtf8(value));
      pushBytes(encodeUtf8("\r\n"));
    } else if (isBlob(value)) {
      const fileName =
        typeof (value as { readonly name?: unknown }).name === "string"
          ? (value as File).name
          : "blob";
      const safeFileName = escapeMultipartParam(fileName);
      const mimeType = value.type || "application/octet-stream";
      pushBytes(
        encodeUtf8(
          `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"; filename="${safeFileName}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
        ),
      );
      pushBytes(await blobToBytes(value));
      pushBytes(encodeUtf8("\r\n"));
    } else {
      throw new TypeError("Unsupported FormData entry value for Pavra HTTP transport.");
    }
  }
  pushBytes(encodeUtf8(`--${boundary}--\r\n`));

  return {
    bytes: concatBytes(parts, totalLength),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

async function readStreamToBytes(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal | null,
): Promise<Uint8Array<ArrayBuffer>> {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }
  const reader = stream.getReader();
  const onAbort = () => {
    void reader.cancel(createAbortError(signal?.reason)).catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const chunks: Array<Uint8Array> = [];
  let totalLength = 0;
  try {
    while (true) {
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      const next = await reader.read();
      if (next.done) break;
      const chunk = toOwnedUint8Array(next.value);
      totalLength += chunk.byteLength;
      if (totalLength > PAVRA_MAX_BODY) {
        await reader.cancel().catch(() => undefined);
        throw new TypeError("Pavra HTTP request body exceeds maximum size.");
      }
      chunks.push(chunk);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Reader may already be released or canceled.
    }
  }
  return concatBytes(chunks, totalLength);
}

export async function extractRequestBody(options: {
  readonly input: RequestInfo | URL;
  readonly init?: RequestInit | undefined;
  readonly method: string;
  readonly signal?: AbortSignal | null | undefined;
  readonly randomBytes: PavraRandomBytes;
}): Promise<{ readonly bytes: Uint8Array<ArrayBuffer>; readonly contentType: string | null }> {
  const hasInitBody = options.init !== undefined && options.init.body !== undefined;
  const rawBody = hasInitBody ? options.init?.body : undefined;
  const isBodylessMethod = options.method === "GET" || options.method === "HEAD";

  if (isBodylessMethod) {
    if (rawBody !== undefined && rawBody !== null) {
      throw new TypeError("Request with GET/HEAD method cannot have body.");
    }
    return { bytes: EMPTY_BYTES, contentType: null };
  }

  if (hasInitBody) {
    if (rawBody === null || rawBody === undefined) {
      return { bytes: EMPTY_BYTES, contentType: null };
    }
    if (typeof rawBody === "string") {
      return { bytes: encodeUtf8(rawBody), contentType: "text/plain;charset=UTF-8" };
    }
    if (isUrlSearchParamsLike(rawBody)) {
      return {
        bytes: encodeUtf8(rawBody.toString()),
        contentType: "application/x-www-form-urlencoded;charset=UTF-8",
      };
    }
    if (rawBody instanceof ArrayBuffer || ArrayBuffer.isView(rawBody)) {
      return { bytes: toOwnedUint8Array(rawBody), contentType: null };
    }
    if (isBlob(rawBody)) {
      return { bytes: await blobToBytes(rawBody), contentType: rawBody.type || null };
    }
    if (isFormDataLike(rawBody)) {
      if (typeof Response === "function") {
        try {
          const temp = new Response(rawBody);
          const contentType = temp.headers.get("content-type");
          if (
            contentType !== null &&
            contentType.toLowerCase().startsWith("multipart/form-data") &&
            typeof temp.arrayBuffer === "function"
          ) {
            return { bytes: toOwnedUint8Array(await temp.arrayBuffer()), contentType };
          }
        } catch {
          // React Native's Response does not serialize FormData; fall back to manual encoding.
        }
      }
      return encodeMultipartFormData(rawBody, options.randomBytes);
    }
    if (isReadableStreamLike(rawBody)) {
      return {
        bytes: await readStreamToBytes(rawBody, options.signal),
        contentType: null,
      };
    }
    return { bytes: encodeUtf8(String(rawBody)), contentType: "text/plain;charset=UTF-8" };
  }

  if (isRequestLike(options.input)) {
    if (options.input.bodyUsed) {
      throw new TypeError("Request body has already been consumed.");
    }
    if (options.input.body === null) {
      return { bytes: EMPTY_BYTES, contentType: null };
    }
    if (typeof options.input.arrayBuffer === "function") {
      return { bytes: toOwnedUint8Array(await options.input.arrayBuffer()), contentType: null };
    }
    if (isReadableStreamLike(options.input.body)) {
      return {
        bytes: await readStreamToBytes(options.input.body, options.signal),
        contentType: null,
      };
    }
  }

  return { bytes: EMPTY_BYTES, contentType: null };
}

function createSimpleHeaders(record: Record<string, string>): Headers {
  if (typeof Headers === "function") {
    const headers = new Headers();
    for (const [key, value] of Object.entries(record)) {
      headers.append(key, value);
    }
    return headers;
  }
  const store = new Map<string, string>();
  for (const [key, value] of Object.entries(record)) {
    store.set(key.toLowerCase(), value);
  }
  const fallback = {
    append(name: string, value: string) {
      const key = name.toLowerCase();
      const prev = store.get(key);
      store.set(key, prev === undefined ? value : `${prev}, ${value}`);
    },
    delete(name: string) {
      store.delete(name.toLowerCase());
    },
    get(name: string) {
      return store.get(name.toLowerCase()) ?? null;
    },
    getSetCookie() {
      const cookie = store.get("set-cookie");
      return cookie === undefined ? [] : [cookie];
    },
    has(name: string) {
      return store.has(name.toLowerCase());
    },
    set(name: string, value: string) {
      store.set(name.toLowerCase(), value);
    },
    forEach(callback: (value: string, key: string, parent: Headers) => void, thisArg?: unknown) {
      store.forEach((value, key) => {
        callback.call(thisArg, value, key, fallback as unknown as Headers);
      });
    },
    entries() {
      return store.entries();
    },
    keys() {
      return store.keys();
    },
    values() {
      return store.values();
    },
    [Symbol.iterator]() {
      return store.entries();
    },
  };
  return fallback as unknown as Headers;
}

function createFallbackReadableStream(
  data: Uint8Array<ArrayBuffer>,
  onConsume: () => void,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  let locked = false;
  let disturbed = false;
  let sent = false;
  let canceled = false;

  const markConsumed = () => {
    disturbed = true;
    onConsume();
  };

  const stream = {
    get locked() {
      return locked;
    },
    getReader() {
      if (locked || disturbed) {
        throw new TypeError("ReadableStream is locked or already consumed.");
      }
      locked = true;
      markConsumed();
      let resolveClosed!: () => void;
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });
      return {
        closed,
        async read(): Promise<ReadableStreamReadResult<Uint8Array<ArrayBuffer>>> {
          if (canceled || sent || data.byteLength === 0) {
            sent = true;
            resolveClosed();
            return { done: true, value: undefined };
          }
          sent = true;
          const copy = toOwnedUint8Array(data);
          return { done: false, value: copy };
        },
        async cancel() {
          canceled = true;
          sent = true;
          resolveClosed();
        },
        releaseLock() {
          locked = false;
        },
      };
    },
    async cancel() {
      if (locked) {
        throw new TypeError("Cannot cancel a locked ReadableStream.");
      }
      canceled = true;
      sent = true;
      markConsumed();
    },
    tee(): [ReadableStream<Uint8Array<ArrayBuffer>>, ReadableStream<Uint8Array<ArrayBuffer>>] {
      if (locked || disturbed) {
        throw new TypeError("Cannot tee a locked or consumed ReadableStream.");
      }
      markConsumed();
      return [
        createFallbackReadableStream(toOwnedUint8Array(data), () => undefined),
        createFallbackReadableStream(toOwnedUint8Array(data), () => undefined),
      ];
    },
    async *[Symbol.asyncIterator]() {
      const reader = this.getReader();
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) return;
          yield next.value;
        }
      } finally {
        reader.releaseLock();
      }
    },
  };
  return stream as unknown as ReadableStream<Uint8Array<ArrayBuffer>>;
}

function createCompatResponse(options: {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array<ArrayBuffer>;
  readonly url: string;
}): Response {
  const isNullBody = NULL_BODY_STATUSES.has(options.status);
  const data = isNullBody ? EMPTY_BYTES : toOwnedUint8Array(options.body);
  const headers = createSimpleHeaders(options.headers);
  let used = false;

  const consumeBytes = (): Uint8Array<ArrayBuffer> => {
    if (used) {
      throw new TypeError("Body has already been consumed.");
    }
    used = true;
    return toOwnedUint8Array(data);
  };

  let bodyStream: ReadableStream<Uint8Array<ArrayBuffer>> | null = null;
  if (!isNullBody) {
    if (typeof ReadableStream === "function") {
      let emitted = false;
      const rawStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
        start(controller) {
          if (!emitted && data.byteLength > 0) {
            emitted = true;
            controller.enqueue(toOwnedUint8Array(data));
          }
          controller.close();
        },
      });
      const origGetReader = rawStream.getReader.bind(rawStream);
      const origCancel = rawStream.cancel.bind(rawStream);
      Object.defineProperties(rawStream, {
        getReader: {
          value: (...args: Parameters<typeof rawStream.getReader>) => {
            if (used) throw new TypeError("Body has already been consumed.");
            used = true;
            return origGetReader(...args);
          },
          configurable: true,
        },
        cancel: {
          value: (reason?: unknown) => {
            used = true;
            return origCancel(reason);
          },
          configurable: true,
        },
      });
      bodyStream = rawStream;
    } else {
      bodyStream = createFallbackReadableStream(data, () => {
        used = true;
      });
    }
  }

  async function readFormData() {
    const bytes = consumeBytes();
    if (typeof Response === "function") {
      try {
        const parsed = await new Response(bytes, { headers }).formData();
        if (isFormDataLike(parsed)) return parsed;
      } catch {
        // Fall through to URL-encoded fallback when native Response cannot parse FormData.
      }
    }
    if (typeof FormData !== "function") {
      throw new TypeError("FormData is unavailable in this runtime.");
    }
    const form = new FormData();
    const params = new URLSearchParams(decodeUtf8(bytes));
    params.forEach((value, key) => {
      form.append(key, value);
    });
    return form;
  }

  const response: Response = {
    headers,
    ok: options.status >= 200 && options.status < 300,
    redirected: false,
    status: options.status,
    statusText: "",
    type: "basic",
    url: options.url,
    body: bodyStream,
    get bodyUsed() {
      return used;
    },
    async arrayBuffer() {
      return consumeBytes().buffer;
    },
    async bytes() {
      return consumeBytes();
    },
    async blob() {
      const bytes = consumeBytes();
      if (typeof Blob !== "function") {
        throw new TypeError("Blob is unavailable in this runtime.");
      }
      return new Blob([bytes.buffer], { type: headers.get("content-type") ?? "" });
    },
    // Expo and lib.dom declare different overloads. At runtime the response
    // and fallback both return the current platform's FormData instance.
    formData: readFormData as Response["formData"],
    async text() {
      return decodeUtf8(consumeBytes());
    },
    async json() {
      return JSON.parse(decodeUtf8(consumeBytes()));
    },
    clone() {
      if (used) {
        throw new TypeError("Cannot clone a Response whose body has already been consumed.");
      }
      return createCompatResponse({
        status: options.status,
        headers: { ...options.headers },
        body: toOwnedUint8Array(data),
        url: options.url,
      });
    },
  };

  return response;
}

export function createPavraResponse(options: {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array;
  readonly url: string;
}): Response {
  const isNullBody = NULL_BODY_STATUSES.has(options.status);
  const ownedBody = isNullBody ? EMPTY_BYTES : toOwnedUint8Array(options.body);

  if (typeof Response === "function") {
    try {
      const nativeHeaders = createSimpleHeaders(options.headers);
      const nativeResponse = new Response(isNullBody ? null : ownedBody, {
        status: options.status,
        statusText: "",
        headers: nativeHeaders,
      });
      const hasReadableBody =
        isNullBody ||
        (nativeResponse.body !== null &&
          nativeResponse.body !== undefined &&
          typeof nativeResponse.body.getReader === "function");
      if (hasReadableBody) {
        try {
          Object.defineProperty(nativeResponse, "url", {
            value: options.url,
            configurable: true,
            enumerable: true,
          });
        } catch {
          // Some non-configurable Response implementations reject defining url.
        }
        if (typeof nativeResponse.bytes !== "function") {
          try {
            Object.defineProperty(nativeResponse, "bytes", {
              value: async () => new Uint8Array(await nativeResponse.arrayBuffer()),
              configurable: true,
            });
          } catch {
            // Leave prototype intact if non-extensible.
          }
        }
        return nativeResponse;
      }
    } catch {
      // React Native's Response can reject binary or status combinations; use compat Response.
    }
  }

  return createCompatResponse({
    status: options.status,
    headers: options.headers,
    body: ownedBody,
    url: options.url,
  });
}

function createNamedError(name: string, message: string, cause?: unknown): Error {
  if (typeof DOMException === "function") {
    try {
      const domError = new DOMException(message, name);
      if (cause !== undefined && !("cause" in domError)) {
        Object.defineProperty(domError, "cause", { value: cause, configurable: true });
      }
      return domError;
    } catch {
      // Fall back to Error when DOMException constructor is unavailable or restricted.
    }
  }
  const error = cause !== undefined ? new Error(message, { cause }) : new Error(message);
  error.name = name;
  return error;
}

export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  if (reason !== undefined && typeof reason === "string" && reason.length > 0) {
    return createNamedError("AbortError", reason);
  }
  return createNamedError("AbortError", "pavra request aborted", reason);
}

export function createTimeoutError(detail: string): Error {
  return createNamedError("TimeoutError", detail);
}

export function createInvalidStateError(detail: string): Error {
  return createNamedError("InvalidStateError", detail);
}

export function createInvalidAccessError(detail: string): Error {
  return createNamedError("InvalidAccessError", detail);
}

export function createSyntaxError(detail: string): Error {
  return createNamedError("SyntaxError", detail);
}

function attachTarget(event: object, target: unknown): void {
  try {
    Object.defineProperties(event, {
      target: { value: target, configurable: true, enumerable: true },
      currentTarget: { value: target, configurable: true, enumerable: true },
    });
  } catch {
    // Native DOM Event instances may already define non-configurable target getters.
  }
}

function makePlainEvent(type: string, target: unknown, extras?: Record<string, unknown>): Event {
  const event = {
    type,
    target,
    currentTarget: target,
    srcElement: target,
    bubbles: false,
    cancelable: false,
    composed: false,
    defaultPrevented: false,
    eventPhase: 2,
    isTrusted: false,
    timeStamp: 0,
    preventDefault() {
      // Non-cancelable synthetic event.
    },
    stopPropagation() {
      // Synthetic WebSocket events do not bubble.
    },
    stopImmediatePropagation() {
      // Handled by dispatcher if needed.
    },
    composedPath() {
      return [target];
    },
    ...extras,
  };
  return event as unknown as Event;
}

export function createSimpleEvent(type: string, target: unknown): Event {
  if (typeof Event === "function") {
    try {
      const event = new Event(type);
      attachTarget(event, target);
      return event;
    } catch {
      // React Native may throw on standard Event constructor.
    }
  }
  return makePlainEvent(type, target);
}

export function createMessageEvent(data: unknown, origin: string, target: unknown): MessageEvent {
  if (typeof MessageEvent === "function") {
    try {
      const event = new MessageEvent("message", { data, origin });
      attachTarget(event, target);
      return event;
    } catch {
      // Fall back to plain event when MessageEvent constructor is absent or incompatible.
    }
  }
  return makePlainEvent("message", target, {
    data,
    origin,
    lastEventId: "",
    source: null,
    ports: [],
  }) as unknown as MessageEvent;
}

export function createCloseEvent(
  code: number,
  reason: string,
  wasClean: boolean,
  target: unknown,
): CloseEvent {
  if (typeof CloseEvent === "function") {
    try {
      const event = new CloseEvent("close", { code, reason, wasClean });
      attachTarget(event, target);
      return event;
    } catch {
      // React Native lacks standard CloseEvent constructor.
    }
  }
  return makePlainEvent("close", target, {
    code,
    reason,
    wasClean,
  }) as unknown as CloseEvent;
}

export function createErrorEvent(detail: string, error: unknown, target: unknown): Event {
  if (typeof ErrorEvent === "function") {
    try {
      const event = new ErrorEvent("error", { message: detail, error });
      attachTarget(event, target);
      return event;
    } catch {
      // Fall back when ErrorEvent constructor is absent in React Native / Hermes.
    }
  }
  return makePlainEvent("error", target, { message: detail, error });
}
