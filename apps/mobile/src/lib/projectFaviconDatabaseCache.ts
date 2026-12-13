import { isPavraVirtualUrl, resolvePavraRelayUrl } from "@t3tools/client-runtime/pavra";
import {
  createProjectFaviconCache as createSharedProjectFaviconCache,
  createProjectFaviconImageLoader,
  PROJECT_FAVICON_MAX_DATA_URL_LENGTH,
  PROJECT_FAVICON_THUMBNAIL_SIZE,
  type ProjectFaviconEntry,
} from "@t3tools/client-runtime/project-favicon-cache";
import * as Effect from "effect/Effect";

import * as MobileDatabase from "../persistence/mobile-database";
import { pavraFetchWithFallback } from "./pavraMedia";

const CACHE_KIND = "project-favicon";
const CACHE_SCHEMA_VERSION = 1;

let database: MobileDatabase.MobileDatabase["Service"] | undefined;

export function attachProjectFaviconDatabase(service: MobileDatabase.MobileDatabase["Service"]) {
  database = service;
}

const runDatabase = <A, E>(
  use: (database: MobileDatabase.MobileDatabase["Service"]) => Effect.Effect<A, E>,
) =>
  database
    ? Effect.runPromise(use(database))
    : Promise.reject(new Error("Project icon storage is not attached."));

/** expo-image encodes only through disk cache; remove the temporary frame after reading bytes. */
export async function downscaleProjectFavicon(
  image: {
    readonly url: string;
    readonly bytes?: Uint8Array | undefined;
    readonly mimeType?: string | undefined;
  },
  signal: AbortSignal,
) {
  const [{ Image }, fileSystem] = await Promise.all([
    import("expo-image"),
    import("expo-file-system"),
  ]);
  const { File } = fileSystem;
  let sourceUrl = image.url;
  let cacheNamespace = image.url;
  let tempSourceFile: InstanceType<typeof File> | null = null;
  if (isPavraVirtualUrl(image.url)) {
    resolvePavraRelayUrl(image.url, "http");
    if (image.bytes === undefined) {
      throw new Error("Project icon bytes are unavailable.");
    }
    const token = `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
    const extension = image.mimeType === "image/jpeg" ? ".jpg" : ".png";
    tempSourceFile = new File(fileSystem.Paths.cache, `pavra-favicon-${token}${extension}`);
    await tempSourceFile.write(image.bytes);
    sourceUrl = tempSourceFile.uri;
    cacheNamespace = `pavra-favicon-${token}`;
  }
  try {
    for (const size of [PROJECT_FAVICON_THUMBNAIL_SIZE, PROJECT_FAVICON_THUMBNAIL_SIZE / 2]) {
      signal.throwIfAborted();
      const decoded = await Image.loadAsync(sourceUrl, { maxWidth: size, maxHeight: size });
      const cacheKey = `t3-favicon-thumbnail:${size}:${cacheNamespace}`;
      try {
        signal.throwIfAborted();
        if (decoded.width > size || decoded.height > size) {
          throw new Error("Project icon was not resized.");
        }
        await Image.writeToCacheAsync(decoded, cacheKey);
        const path = await Image.getCachePathAsync(cacheKey);
        if (!path) throw new Error("Project icon thumbnail was not written.");
        const file = new File(path.startsWith("file:") ? path : `file://${path}`);
        try {
          if (file.size > PROJECT_FAVICON_MAX_DATA_URL_LENGTH) continue;
          const base64 = await file.base64();
          // SDWebImage chooses JPEG for opaque images and PNG for transparency; Glide always writes PNG.
          const mimeType = base64.startsWith("/9j/")
            ? "image/jpeg"
            : base64.startsWith("iVBORw0KGgo")
              ? "image/png"
              : null;
          if (!mimeType) throw new Error("Unsupported project icon thumbnail encoding.");
          const dataUrl = `data:${mimeType};base64,${base64}`;
          if (dataUrl.length <= PROJECT_FAVICON_MAX_DATA_URL_LENGTH) return dataUrl;
        } finally {
          file.delete();
        }
      } finally {
        decoded.release();
      }
    }
    throw new Error("Project icon thumbnail exceeds the cache limit.");
  } finally {
    if (tempSourceFile !== null) {
      try {
        if (tempSourceFile.exists !== false) tempSourceFile.delete();
      } catch {
        // Ignore cleanup failures if the OS already cleared the temporary cache file.
      }
    }
  }
}

export const projectFaviconDatabaseCache = createSharedProjectFaviconCache({
  storage: {
    list: () =>
      runDatabase((database) =>
        database.listCache(CACHE_KIND).pipe(
          Effect.map((payloads) =>
            payloads.flatMap((payload): Array<unknown> => {
              try {
                return [JSON.parse(payload)];
              } catch {
                return [];
              }
            }),
          ),
        ),
      ),
    put: (key, entry: ProjectFaviconEntry) =>
      runDatabase((database) =>
        database.saveCache(
          entry.environmentId,
          CACHE_KIND,
          key,
          CACHE_SCHEMA_VERSION,
          JSON.stringify(entry),
        ),
      ),
    remove: (key, entry) =>
      runDatabase((database) => database.removeCache(entry.environmentId, CACHE_KIND, key)),
  },
  load: createProjectFaviconImageLoader({
    fetch: (input, init) =>
      pavraFetchWithFallback(
        typeof input === "string" || input instanceof URL ? String(input) : input.url,
        init,
        (url, requestInit) => globalThis.fetch(url, requestInit),
      ),
    downscale: downscaleProjectFavicon,
  }),
});
