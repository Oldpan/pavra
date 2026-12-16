import { pavraReleaseApi, type PavraApkUpdate } from "./pavra-apk";

interface PartialApk {
  readonly size: number;
  download(
    url: string,
    options: {
      signal: AbortSignal;
      headers?: Record<string, string>;
      onProgress: (event: { bytesWritten: number; totalBytes: number }) => void;
    },
  ): Promise<unknown>;
  moveToCache(): Promise<void>;
  discard(): void;
}

export async function downloadPavraApk(
  apk: PavraApkUpdate,
  signal: AbortSignal,
  progress: (bytes: number) => void,
  partial: PartialApk,
): Promise<void | "invalid"> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal.aborted) return;
  signal.addEventListener("abort", cancel, { once: true });
  let invalid = false;
  let moved = false;
  let started = false;
  const options = {
    signal: controller.signal,
    onProgress({ bytesWritten, totalBytes }: { bytesWritten: number; totalBytes: number }) {
      if (bytesWritten > apk.size || (totalBytes > 0 && totalBytes !== apk.size)) {
        invalid = true;
        cancel();
        return;
      }
      if (bytesWritten > 0) started = true;
      progress(bytesWritten);
    },
  };
  try {
    // Both routes point to the same pinned file. Never restart a partial transfer or
    // retry a user cancellation or an integrity failure through the other endpoint.
    if (apk.githubAssetId !== undefined) {
      try {
        await partial.download(`${pavraReleaseApi}/assets/${apk.githubAssetId}`, {
          ...options,
          headers: { Accept: "application/octet-stream" },
        });
      } catch (error) {
        if (controller.signal.aborted || started) throw error;
        partial.discard();
        await partial.download(apk.url, options);
      }
    } else {
      await partial.download(apk.url, options);
    }
    if (signal.aborted) return;
    if (invalid || partial.size !== apk.size) return "invalid";
    // Android opens the destination for verification immediately after this returns.
    await partial.moveToCache();
    moved = true;
  } catch (error) {
    if (invalid) return "invalid";
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    // Expo updates the source object's URI after moving it. It now refers to the verified path.
    if (!moved) partial.discard();
  }
}
