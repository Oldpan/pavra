import { requireOptionalNativeModule } from "expo";
import { Directory, File, Paths } from "expo-file-system";
import { Platform } from "react-native";

import { flushPendingAppUpdateWrites } from "./app-updates";
import {
  createPavraApkUpdater,
  pavraReleaseApi,
  type PavraApkUpdate,
  type PavraInstallResult,
} from "./pavra-apk";

interface Installer {
  verify(version: string, code: number, size: number, sha256: string): Promise<boolean>;
  requestPermission(): Promise<boolean>;
  install(version: string, code: number, size: number, sha256: string): Promise<PavraInstallResult>;
}

const installer =
  Platform.OS === "android" ? requireOptionalNativeModule<Installer>("PavraApkInstaller") : null;

function cachedApk(apk: PavraApkUpdate) {
  return new File(Paths.cache, "pavra-update", `${apk.versionCode}-${apk.sha256}.apk`);
}

export const pavraApkUpdater = createPavraApkUpdater({
  async download(apk, signal, progress) {
    if (!installer) throw new Error("Android installer unavailable");
    const directory = new Directory(Paths.cache, "pavra-update");
    directory.create({ idempotent: true });
    const target = cachedApk(apk);
    for (const entry of directory.list()) {
      if (entry instanceof File && entry.name !== target.name) entry.delete();
    }
    // Android checks the signer and hashes the entire cached file again before each commit.
    if (target.exists && target.size === apk.size) return;
    if (target.exists) target.delete();
    if (Paths.availableDiskSpace < apk.size * 2) return "storage";

    const partial = new File(directory, "download.part");
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener("abort", cancel, { once: true });
    let invalid = false;
    let moved = false;
    let started = false;
    const onProgress = ({
      bytesWritten,
      totalBytes,
    }: {
      bytesWritten: number;
      totalBytes: number;
    }) => {
      if (bytesWritten > apk.size || (totalBytes > 0 && totalBytes !== apk.size)) {
        invalid = true;
        cancel();
      } else {
        if (bytesWritten > 0) started = true;
        progress(bytesWritten);
      }
    };
    try {
      // API assets and versioned release URLs identify the same APK. Only fail over before
      // receiving bytes, never after a cancellation or an integrity failure.
      if (apk.githubAssetId !== undefined) {
        try {
          await File.downloadFileAsync(`${pavraReleaseApi}/assets/${apk.githubAssetId}`, partial, {
            headers: { Accept: "application/octet-stream" },
            signal: controller.signal,
            onProgress,
          });
        } catch (error) {
          if (controller.signal.aborted || started) throw error;
          if (partial.exists) partial.delete();
          await File.downloadFileAsync(apk.url, partial, { signal: controller.signal, onProgress });
        }
      } else {
        await File.downloadFileAsync(apk.url, partial, { signal: controller.signal, onProgress });
      }
      if (signal.aborted) return;
      if (invalid || partial.size !== apk.size) return "invalid";
      partial.move(target);
      moved = true;
    } catch (error) {
      if (invalid) return "invalid";
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
      // File.move mutates the source object's URI on success.
      if (!moved && partial.exists) partial.delete();
    }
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
