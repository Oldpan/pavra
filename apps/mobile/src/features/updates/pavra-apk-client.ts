import { requireOptionalNativeModule } from "expo";
import Constants from "expo-constants";
import { Directory, File, Paths } from "expo-file-system";
import { Platform } from "react-native";

import { flushPendingAppUpdateWrites } from "./app-updates";
import { createPavraApkUpdater, type PavraApkUpdate, type PavraInstallResult } from "./pavra-apk";
import { downloadPavraApk, type PartFetchStep } from "./pavra-apk-download";
import { buildPavraUpdateMirrors, type PavraUpdateMirror } from "./pavra-apk-sources";

interface DownloadProgressEvent {
  readonly bytesWritten: number;
  readonly totalBytes: number;
}

interface Installer {
  verify(version: string, code: number, size: number, sha256: string): Promise<boolean>;
  requestPermission(): Promise<boolean>;
  install(version: string, code: number, size: number, sha256: string): Promise<PavraInstallResult>;
  downloadToPart?(
    url: string,
    partName: string,
    expectedSize: number,
    headers: Record<string, string>,
    allowSlowBailout: boolean,
  ): Promise<PartFetchStep>;
  cancelDownload?(): Promise<void>;
  addListener?(
    eventName: "onDownloadProgress",
    listener: (event: DownloadProgressEvent) => void,
  ): { remove(): void };
}

interface ExtraPavraUpdatesConfig {
  readonly mirrorOrigin?: unknown;
  readonly accelerators?: unknown;
}

const installer =
  Platform.OS === "android" ? requireOptionalNativeModule<Installer>("PavraApkInstaller") : null;

const PREFERRED_MIRROR_FILENAME = "pavra-update-mirror.txt";

function configuredMirrors(): ReadonlyArray<PavraUpdateMirror> {
  const extra = Constants.expoConfig?.extra?.pavraUpdates as ExtraPavraUpdatesConfig | undefined;
  return buildPavraUpdateMirrors({
    mirrorOrigin: typeof extra?.mirrorOrigin === "string" ? extra.mirrorOrigin : null,
    accelerators: typeof extra?.accelerators === "string" ? extra.accelerators : null,
  });
}

function preferredMirrorFile(): File {
  return new File(Paths.document, PREFERRED_MIRROR_FILENAME);
}

function readPreferredMirrorId(): string | null {
  try {
    const file = preferredMirrorFile();
    if (!file.exists) return null;
    const value = file.textSync().trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function savePreferredMirrorId(mirrorId: string): void {
  try {
    const file = preferredMirrorFile();
    file.write(mirrorId);
  } catch {
    // Non-critical optimization; ignore storage errors.
  }
}

function cachedApk(apk: PavraApkUpdate) {
  return new File(Paths.cache, "pavra-update", `${apk.versionCode}-${apk.sha256}.apk`);
}

function cachedPart(apk: PavraApkUpdate) {
  return new File(Paths.cache, "pavra-update", `${apk.versionCode}-${apk.sha256}.part`);
}

export const pavraApkUpdater = createPavraApkUpdater({
  checkOptions() {
    return {
      mirrors: configuredMirrors(),
      preferredMirrorId: readPreferredMirrorId(),
    };
  },
  async download(apk, signal, progress) {
    if (!installer) throw new Error("Android installer unavailable");
    const directory = new Directory(Paths.cache, "pavra-update");
    directory.create({ idempotent: true });
    const target = cachedApk(apk);
    const part = cachedPart(apk);
    for (const entry of directory.list()) {
      if (entry instanceof File && entry.name !== target.name && entry.name !== part.name) {
        entry.delete();
      }
    }
    // Android checks the signer and hashes the entire cached file again before each commit.
    if (target.exists && target.size === apk.size) return;
    if (target.exists) target.delete();

    const existingPartSize = part.exists ? part.size : 0;
    const remainingBytes = Math.max(0, apk.size - existingPartSize);
    if (Paths.availableDiskSpace < remainingBytes + apk.size) return "storage";

    const mirrors = configuredMirrors();
    const preferredMirrorId = readPreferredMirrorId();

    return downloadPavraApk(
      apk,
      signal,
      progress,
      {
        get partSize() {
          return part.exists ? part.size : 0;
        },
        async fetchToPart(candidate, options) {
          if (installer.downloadToPart && installer.addListener) {
            const subscription = installer.addListener("onDownloadProgress", (event) => {
              options.onProgress(event);
            });
            const onAbort = () => {
              void installer.cancelDownload?.();
            };
            if (options.signal.aborted) {
              subscription.remove();
              return "cancelled";
            }
            options.signal.addEventListener("abort", onAbort, { once: true });
            try {
              const headers: Record<string, string> = candidate.headers
                ? { ...candidate.headers }
                : {};
              return await installer.downloadToPart(
                candidate.url,
                part.name,
                apk.size,
                headers,
                options.allowSlowBailout,
              );
            } finally {
              options.signal.removeEventListener("abort", onAbort);
              subscription.remove();
            }
          }

          // Fallback for environments without the native resumable downloader.
          if (part.exists) part.delete();
          try {
            await File.downloadFileAsync(candidate.url, part, {
              signal: options.signal,
              ...(candidate.headers ? { headers: { ...candidate.headers } } : {}),
              onProgress: options.onProgress,
            });
            return options.signal.aborted ? "cancelled" : "complete";
          } catch {
            return options.signal.aborted ? "cancelled" : "unreachable";
          }
        },
        async moveToCache() {
          if (target.exists) target.delete();
          await part.move(target);
        },
        verifyTarget: () => installer.verify(apk.version, apk.versionCode, apk.size, apk.sha256),
        discardPart() {
          if (part.exists) part.delete();
        },
        discardTarget() {
          if (target.exists) target.delete();
        },
      },
      {
        mirrors,
        preferredMirrorId,
        onMirrorVerified: savePreferredMirrorId,
      },
    );
  },
  async verify(apk) {
    if (!installer) throw new Error("Android installer unavailable");
    const valid = await installer.verify(apk.version, apk.versionCode, apk.size, apk.sha256);
    if (!valid) {
      const file = cachedApk(apk);
      if (file.exists) file.delete();
    }
    return valid;
  },
  flush: flushPendingAppUpdateWrites,
  async requestPermission() {
    return (await installer?.requestPermission()) ?? false;
  },
  async install(apk) {
    if (!installer) return "installFailed";
    const status = await installer.install(apk.version, apk.versionCode, apk.size, apk.sha256);
    if (status === "invalid" || status === "current") {
      const file = cachedApk(apk);
      if (file.exists) file.delete();
    }
    return status;
  },
});
