import { isPavraVirtualUrl } from "@t3tools/client-runtime/pavra";
import { useEffect, useState } from "react";
import { AppState } from "react-native";

import {
  acquirePavraCachedFile,
  evictIdlePavraMediaCache,
  type PavraCachedFile,
  type PavraMediaCacheLimits,
} from "./pavraMedia";

let backgroundCleanupRegistered = false;

function ensureBackgroundCacheEviction(): void {
  if (backgroundCleanupRegistered) return;
  try {
    if (typeof AppState?.addEventListener !== "function") return;
    backgroundCleanupRegistered = true;
    AppState.addEventListener("change", (state) => {
      if (state === "background") {
        evictIdlePavraMediaCache();
      }
    });
  } catch {
    // Partial React Native test mocks may omit AppState.
  }
}

export interface ResolvedPavraMediaUri {
  readonly uri: string | null;
  readonly loading: boolean;
  readonly error: Error | null;
  readonly isPavra: boolean;
}

export function usePavraMediaUri(
  uri: string | null,
  options?: {
    readonly cacheKey?: string | undefined;
    readonly mimeType?: string | undefined;
    readonly ephemeral?: boolean | undefined;
    readonly limits?: PavraMediaCacheLimits | undefined;
    readonly retryKey?: number | undefined;
  },
): ResolvedPavraMediaUri {
  const isPavra = uri !== null && isPavraVirtualUrl(uri);
  const cacheKey = options?.cacheKey;
  const mimeType = options?.mimeType;
  const ephemeral = options?.ephemeral;
  const maxItemBytes = options?.limits?.maxItemBytes;
  const maxTotalBytes = options?.limits?.maxTotalBytes;
  const maxEntries = options?.limits?.maxEntries;
  const ttlMs = options?.limits?.ttlMs;
  const retryKey = options?.retryKey ?? 0;

  const [settled, setSettled] = useState<
    | {
        readonly sourceUri: string;
        readonly retryKey: number;
        readonly localUri: string;
        readonly error: null;
      }
    | {
        readonly sourceUri: string;
        readonly retryKey: number;
        readonly localUri: null;
        readonly error: Error;
      }
    | null
  >(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches *.pavra.invalid media into a bounded local cache file and releases its lease on cleanup
  useEffect(() => {
    if (!isPavra || uri === null) return;
    ensureBackgroundCacheEviction();
    const controller = new AbortController();
    let lease: PavraCachedFile | null = null;
    const limits: PavraMediaCacheLimits | undefined =
      maxItemBytes !== undefined ||
      maxTotalBytes !== undefined ||
      maxEntries !== undefined ||
      ttlMs !== undefined
        ? { maxItemBytes, maxTotalBytes, maxEntries, ttlMs }
        : undefined;
    void acquirePavraCachedFile({
      url: uri,
      signal: controller.signal,
      cacheKey,
      mimeType,
      ephemeral,
      limits,
    }).then(
      (file) => {
        if (controller.signal.aborted) {
          file?.dispose();
          return;
        }
        if (file === null) return;
        lease = file;
        setSettled({ sourceUri: uri, retryKey, localUri: file.uri, error: null });
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        setSettled({
          sourceUri: uri,
          retryKey,
          localUri: null,
          error: cause instanceof Error ? cause : new Error(String(cause)),
        });
      },
    );
    return () => {
      controller.abort();
      lease?.dispose();
      lease = null;
    };
  }, [
    isPavra,
    uri,
    cacheKey,
    mimeType,
    ephemeral,
    maxItemBytes,
    maxTotalBytes,
    maxEntries,
    ttlMs,
    retryKey,
  ]);

  if (!isPavra) {
    return { uri, loading: false, error: null, isPavra: false };
  }
  if (settled !== null && settled.sourceUri === uri && settled.retryKey === retryKey) {
    return {
      uri: settled.localUri,
      loading: false,
      error: settled.error,
      isPavra: true,
    };
  }
  return { uri: null, loading: true, error: null, isPavra: true };
}
