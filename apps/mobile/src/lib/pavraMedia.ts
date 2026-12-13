import {
  createChunkedRandomBytes,
  createPavraFetch,
  defaultPavraRandomBytes,
  getDefaultPavraRandomBytes,
  isPavraVirtualUrl,
  resolvePavraRelayUrl,
  type PavraRandomBytes,
} from "@t3tools/client-runtime/pavra";
import { PAVRA_MAX_BODY } from "@t3tools/shared/pavra/relay";
import type { Directory, File } from "expo-file-system";

const PAVRA_MEDIA_CACHE_DIRECTORY = "pavra-media-cache";
export const PAVRA_IMAGE_CACHE_MAX_ITEM_BYTES = 16 * 1024 * 1024;
export const PAVRA_WEB_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;
export const PAVRA_MEDIA_CACHE_MAX_TOTAL_BYTES = 48 * 1024 * 1024;
export const PAVRA_MEDIA_CACHE_MAX_ENTRIES = 64;
export const PAVRA_MEDIA_CACHE_TTL_MS = 15 * 60_000;

const EXTENSION_BY_MIME_TYPE: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "image/x-icon": ".ico",
  "image/vnd.microsoft.icon": ".ico",
  "image/bmp": ".bmp",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/x-m4v": ".m4v",
  "video/webm": ".webm",
  "video/x-matroska": ".mkv",
  "video/3gpp": ".3gp",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/webm": ".webm",
  "audio/aac": ".aac",
  "audio/flac": ".flac",
  "application/pdf": ".pdf",
};

interface PavraCacheStoredFile {
  readonly uri: string;
  readonly exists?: boolean | undefined;
  write(bytes: Uint8Array): Promise<void>;
  delete(): void;
}

export interface PavraMediaCacheStorage {
  readonly sweepOnStartup: () => Promise<void>;
  readonly createFile: (name: string) => Promise<PavraCacheStoredFile>;
}

interface CachedMediaEntry {
  readonly key: string;
  readonly file: PavraCacheStoredFile;
  readonly uri: string;
  readonly sizeBytes: number;
  lastUsedAt: number;
  refCount: number;
  evicted: boolean;
}

interface InFlightCacheEntry {
  readonly controller: AbortController;
  readonly promise: Promise<CachedMediaEntry>;
  waiters: number;
}

export interface PavraCachedFile {
  readonly uri: string;
  readonly dispose: () => void;
}

export interface PavraMediaCacheLimits {
  readonly maxItemBytes?: number | undefined;
  readonly maxTotalBytes?: number | undefined;
  readonly maxEntries?: number | undefined;
  readonly ttlMs?: number | undefined;
}

let expoRandomBytesPromise: Promise<PavraRandomBytes> | null = null;

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error(
    typeof reason === "string" && reason.length > 0 ? reason : "Pavra media request aborted.",
  );
  error.name = "AbortError";
  return error;
}

function loadExpoChunkedRandomBytes(): Promise<PavraRandomBytes> {
  expoRandomBytesPromise ??= import("expo-crypto")
    .then((ExpoCrypto) =>
      createChunkedRandomBytes(
        (size) =>
          typeof ExpoCrypto.getRandomBytes === "function"
            ? ExpoCrypto.getRandomBytes(size)
            : defaultPavraRandomBytes(size),
        1024,
      ),
    )
    .catch(() => defaultPavraRandomBytes);
  return expoRandomBytesPromise;
}

async function resolveMobilePavraRandomBytes(): Promise<PavraRandomBytes> {
  return getDefaultPavraRandomBytes() ?? loadExpoChunkedRandomBytes();
}

function randomHexToken(randomBytes: PavraRandomBytes, byteLength = 12): string {
  const bytes = randomBytes(byteLength);
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

const rejectNonPavraFallbackFetch: typeof globalThis.fetch = async () => {
  throw new TypeError("Pavra relay transport only accepts *.pavra.invalid URLs.");
};

export async function pavraFetch(
  url: string | URL,
  init?: RequestInit,
  options?: { readonly randomBytes?: PavraRandomBytes | undefined },
): Promise<Response> {
  const resolved = resolvePavraRelayUrl(url, "http");
  if (resolved === null) {
    throw new TypeError("Expected a *.pavra.invalid URL.");
  }
  if (init?.signal?.aborted) {
    throw createAbortError(init.signal.reason);
  }
  const randomBytes = options?.randomBytes ?? (await resolveMobilePavraRandomBytes());
  const relayFetch = createPavraFetch({
    fallbackFetch: rejectNonPavraFallbackFetch,
    randomBytes,
  });
  return relayFetch(resolved.url, init);
}

export async function pavraFetchWithFallback<
  TInit extends RequestInit = RequestInit,
  TResponse = Response,
>(
  url: string,
  init: TInit | undefined,
  fallbackFetch: (url: string, init?: TInit) => Promise<TResponse>,
  options?: { readonly randomBytes?: PavraRandomBytes | undefined },
): Promise<Response | TResponse> {
  if (!isPavraVirtualUrl(url)) {
    return fallbackFetch(url, init);
  }
  return pavraFetch(url, init, options);
}

function normalizeMimeType(value: string | null | undefined): string {
  return value?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function inferExtension(url: string, contentType?: string, fallbackMimeType?: string): string {
  const fromResponse = EXTENSION_BY_MIME_TYPE[normalizeMimeType(contentType)];
  if (fromResponse !== undefined) return fromResponse;
  const fromFallback = EXTENSION_BY_MIME_TYPE[normalizeMimeType(fallbackMimeType)];
  if (fromFallback !== undefined) return fromFallback;
  try {
    const pathname = new URL(url).pathname;
    const match = /(\.[a-z0-9]{1,10})$/i.exec(pathname);
    if (match?.[1]) return match[1].toLowerCase();
  } catch {
    // Ignore malformed path extraction and fall back to a generic extension.
  }
  return ".bin";
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal | null,
): Promise<{ readonly bytes: Uint8Array<ArrayBuffer>; readonly contentType: string }> {
  const effectiveMax = Math.min(maxBytes, PAVRA_MAX_BODY);
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`Pavra request failed with status ${response.status}.`);
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > effectiveMax) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error("File exceeds the encrypted relay size limit.");
  }
  const buffer = await response.arrayBuffer();
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength > effectiveMax) {
    throw new Error("File exceeds the encrypted relay size limit.");
  }
  return {
    bytes,
    contentType: normalizeMimeType(response.headers.get("content-type")),
  };
}

export async function readPavraTextPreview(
  url: string,
  signal: AbortSignal,
  maxBytes = PAVRA_WEB_PREVIEW_MAX_BYTES,
): Promise<{ readonly text: string; readonly contentType: string }> {
  const response = await pavraFetch(url, { signal });
  const { bytes, contentType } = await readBoundedResponseBytes(response, maxBytes, signal);
  return {
    text: new TextDecoder().decode(bytes),
    contentType,
  };
}

export async function downloadPavraUrlToFile(
  url: string,
  targetFile: Pick<File, "write">,
  signal: AbortSignal,
  options?: { readonly maxBytes?: number | undefined },
): Promise<{ readonly sizeBytes: number; readonly contentType: string }> {
  const response = await pavraFetch(url, { signal });
  const { bytes, contentType } = await readBoundedResponseBytes(
    response,
    options?.maxBytes ?? PAVRA_MAX_BODY,
    signal,
  );
  if (signal.aborted) {
    throw createAbortError(signal.reason);
  }
  await targetFile.write(bytes);
  return { sizeBytes: bytes.byteLength, contentType };
}

function deleteEntryFileQuietly(entry: { readonly exists?: boolean; delete(): void }): void {
  try {
    if (entry.exists !== false) {
      entry.delete();
    }
  } catch {
    // Ignore cache cleanup errors when the OS has already purged the cache directory.
  }
}

function createExpoMediaCacheStorage(): PavraMediaCacheStorage {
  async function openCacheDirectory(): Promise<Directory> {
    const { Directory, Paths } = await import("expo-file-system");
    const cacheDirectory = new Directory(Paths.cache, PAVRA_MEDIA_CACHE_DIRECTORY);
    cacheDirectory.create({ idempotent: true, intermediates: true });
    return cacheDirectory;
  }
  return {
    async sweepOnStartup() {
      const cacheDirectory = await openCacheDirectory();
      try {
        for (const existing of cacheDirectory.list()) {
          deleteEntryFileQuietly(existing);
        }
      } catch {
        // Some runtimes omit directory listing; continue safely.
      }
    },
    async createFile(name: string) {
      const [{ File }, cacheDirectory] = await Promise.all([
        import("expo-file-system"),
        openCacheDirectory(),
      ]);
      return new File(cacheDirectory, name);
    },
  };
}

export function createPavraMediaCache(options?: {
  readonly storage?: PavraMediaCacheStorage | undefined;
  readonly randomBytes?: PavraRandomBytes | undefined;
}) {
  const storage = options?.storage ?? createExpoMediaCacheStorage();
  const cacheEntries = new Map<string, CachedMediaEntry>();
  const inFlightEntries = new Map<string, InFlightCacheEntry>();
  let totalCachedBytes = 0;
  let sweptOnStartup = false;

  const ensureSwept = async () => {
    if (sweptOnStartup) return;
    sweptOnStartup = true;
    await storage.sweepOnStartup();
  };

  const removeCacheEntry = (entry: CachedMediaEntry): void => {
    if (cacheEntries.get(entry.key) === entry) {
      cacheEntries.delete(entry.key);
      totalCachedBytes = Math.max(0, totalCachedBytes - entry.sizeBytes);
    }
    entry.evicted = true;
    if (entry.refCount === 0) {
      deleteEntryFileQuietly(entry.file);
    }
  };

  const pruneCache = (now: number, limits?: PavraMediaCacheLimits, protectKey?: string): void => {
    const maxTotalBytes = limits?.maxTotalBytes ?? PAVRA_MEDIA_CACHE_MAX_TOTAL_BYTES;
    const maxEntries = limits?.maxEntries ?? PAVRA_MEDIA_CACHE_MAX_ENTRIES;
    const ttlMs = limits?.ttlMs ?? PAVRA_MEDIA_CACHE_TTL_MS;

    for (const entry of cacheEntries.values()) {
      if (entry.key === protectKey) continue;
      if (now - entry.lastUsedAt > ttlMs) {
        if (entry.refCount === 0) {
          removeCacheEntry(entry);
        } else {
          entry.evicted = true;
        }
      }
    }

    for (const entry of cacheEntries.values()) {
      if (totalCachedBytes <= maxTotalBytes && cacheEntries.size <= maxEntries) {
        break;
      }
      if (entry.key === protectKey) continue;
      if (entry.refCount === 0) {
        removeCacheEntry(entry);
      }
    }
  };

  const leaseCacheEntry = (
    entry: CachedMediaEntry,
    limits?: PavraMediaCacheLimits,
  ): PavraCachedFile => {
    entry.refCount += 1;
    entry.lastUsedAt = Date.now();
    let disposed = false;
    return {
      uri: entry.uri,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        entry.refCount = Math.max(0, entry.refCount - 1);
        if (entry.refCount === 0) {
          const now = Date.now();
          const ttlMs = limits?.ttlMs ?? PAVRA_MEDIA_CACHE_TTL_MS;
          if (entry.evicted || now - entry.lastUsedAt > ttlMs) {
            removeCacheEntry(entry);
          } else {
            pruneCache(now, limits);
          }
        }
      },
    };
  };

  const createEphemeralLease = (file: PavraCacheStoredFile): PavraCachedFile => {
    let disposed = false;
    return {
      uri: file.uri,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        deleteEntryFileQuietly(file);
      },
    };
  };

  const writePavraFileInCache = async (input: {
    readonly resolvedUrl: string;
    readonly signal: AbortSignal;
    readonly maxBytes: number;
    readonly mimeType?: string | undefined;
  }): Promise<{ readonly file: PavraCacheStoredFile; readonly sizeBytes: number }> => {
    const [, randomBytes] = await Promise.all([
      ensureSwept(),
      options?.randomBytes !== undefined
        ? Promise.resolve(options.randomBytes)
        : resolveMobilePavraRandomBytes(),
    ]);
    if (input.signal.aborted) {
      throw createAbortError(input.signal.reason);
    }
    const response = await pavraFetch(input.resolvedUrl, { signal: input.signal }, { randomBytes });
    const { bytes, contentType } = await readBoundedResponseBytes(
      response,
      input.maxBytes,
      input.signal,
    );
    if (input.signal.aborted) {
      throw createAbortError(input.signal.reason);
    }
    const extension = inferExtension(input.resolvedUrl, contentType, input.mimeType);
    const file = await storage.createFile(
      `${Date.now()}-${randomHexToken(randomBytes)}${extension}`,
    );
    try {
      await file.write(bytes);
      if (input.signal.aborted) {
        deleteEntryFileQuietly(file);
        throw createAbortError(input.signal.reason);
      }
      return { file, sizeBytes: bytes.byteLength };
    } catch (error) {
      deleteEntryFileQuietly(file);
      throw error;
    }
  };

  const acquire = async (input: {
    readonly url: string;
    readonly signal: AbortSignal;
    readonly cacheKey?: string | undefined;
    readonly mimeType?: string | undefined;
    readonly ephemeral?: boolean | undefined;
    readonly limits?: PavraMediaCacheLimits | undefined;
  }): Promise<PavraCachedFile | null> => {
    if (input.signal.aborted) return null;
    const resolved = resolvePavraRelayUrl(input.url, "http");
    if (resolved === null) {
      throw new TypeError("Expected a *.pavra.invalid URL.");
    }

    const maxItemBytes =
      input.limits?.maxItemBytes ??
      (input.ephemeral ? PAVRA_MAX_BODY : PAVRA_IMAGE_CACHE_MAX_ITEM_BYTES);

    if (input.ephemeral) {
      try {
        const { file } = await writePavraFileInCache({
          resolvedUrl: resolved.url,
          signal: input.signal,
          maxBytes: maxItemBytes,
          mimeType: input.mimeType,
        });
        if (input.signal.aborted) {
          deleteEntryFileQuietly(file);
          return null;
        }
        return createEphemeralLease(file);
      } catch (error) {
        if (input.signal.aborted) return null;
        throw error;
      }
    }

    const key = input.cacheKey ? `key:${input.cacheKey}` : `url:${resolved.url}`;
    const now = Date.now();
    const ttlMs = input.limits?.ttlMs ?? PAVRA_MEDIA_CACHE_TTL_MS;
    pruneCache(now, input.limits);

    const existing = cacheEntries.get(key);
    if (existing !== undefined) {
      const fileStillExists = existing.file.exists !== false;
      if (!existing.evicted && fileStillExists && now - existing.lastUsedAt <= ttlMs) {
        cacheEntries.delete(key);
        cacheEntries.set(key, existing);
        return leaseCacheEntry(existing, input.limits);
      }
      removeCacheEntry(existing);
    }

    let flight = inFlightEntries.get(key);
    if (flight === undefined) {
      const controller = new AbortController();
      const promise = (async () => {
        const { file, sizeBytes } = await writePavraFileInCache({
          resolvedUrl: resolved.url,
          signal: controller.signal,
          maxBytes: maxItemBytes,
          mimeType: input.mimeType,
        });
        const createdAt = Date.now();
        const entry: CachedMediaEntry = {
          key,
          file,
          uri: file.uri,
          sizeBytes,
          lastUsedAt: createdAt,
          refCount: 0,
          evicted: false,
        };
        const previous = cacheEntries.get(key);
        if (previous !== undefined) {
          removeCacheEntry(previous);
        }
        const maxTotalBytes = input.limits?.maxTotalBytes ?? PAVRA_MEDIA_CACHE_MAX_TOTAL_BYTES;
        if (sizeBytes > maxTotalBytes) {
          entry.evicted = true;
        } else {
          cacheEntries.set(key, entry);
          totalCachedBytes += sizeBytes;
          pruneCache(createdAt, input.limits, key);
        }
        return entry;
      })().finally(() => {
        if (inFlightEntries.get(key)?.controller === controller) {
          inFlightEntries.delete(key);
        }
      });
      // Detached waiters resolve via abort without consuming a late cancellation rejection.
      void promise.catch(() => undefined);
      flight = { controller, promise, waiters: 0 };
      inFlightEntries.set(key, flight);
    }

    const activeFlight = flight;
    activeFlight.waiters += 1;
    let detached = false;
    let onSignalAbort = () => {};
    const detachWaiter = () => {
      if (detached) return;
      detached = true;
      activeFlight.waiters = Math.max(0, activeFlight.waiters - 1);
      if (activeFlight.waiters === 0) {
        activeFlight.controller.abort();
      }
    };
    const abortedPromise = new Promise<null>((resolve) => {
      onSignalAbort = () => {
        detachWaiter();
        resolve(null);
      };
      input.signal.addEventListener("abort", onSignalAbort, { once: true });
    });

    try {
      const entry = await Promise.race([activeFlight.promise, abortedPromise]);
      input.signal.removeEventListener("abort", onSignalAbort);
      if (entry === null || input.signal.aborted) {
        if (
          entry !== null &&
          entry.refCount === 0 &&
          (entry.evicted || activeFlight.waiters === 0)
        ) {
          removeCacheEntry(entry);
        }
        return null;
      }
      return leaseCacheEntry(entry, input.limits);
    } catch (error) {
      input.signal.removeEventListener("abort", onSignalAbort);
      detachWaiter();
      if (input.signal.aborted) return null;
      throw error;
    }
  };

  const invalidate = (cacheKeyOrUrl: string): void => {
    const byKey = cacheEntries.get(`key:${cacheKeyOrUrl}`);
    if (byKey !== undefined) {
      removeCacheEntry(byKey);
    }
    const byUrl = cacheEntries.get(`url:${cacheKeyOrUrl}`);
    if (byUrl !== undefined) {
      removeCacheEntry(byUrl);
    }
  };

  const evictIdle = (): void => {
    for (const entry of cacheEntries.values()) {
      removeCacheEntry(entry);
    }
  };

  const clear = (): void => {
    for (const flight of inFlightEntries.values()) {
      flight.controller.abort();
    }
    inFlightEntries.clear();
    for (const entry of cacheEntries.values()) {
      entry.refCount = 0;
      removeCacheEntry(entry);
    }
    cacheEntries.clear();
    totalCachedBytes = 0;
    sweptOnStartup = false;
  };

  return { acquire, invalidate, evictIdle, clear };
}

const defaultPavraMediaCache = createPavraMediaCache();

export const acquirePavraCachedFile = defaultPavraMediaCache.acquire;
export const invalidatePavraCachedFile = defaultPavraMediaCache.invalidate;
export const evictIdlePavraMediaCache = defaultPavraMediaCache.evictIdle;
