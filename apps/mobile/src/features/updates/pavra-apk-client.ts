import { requireOptionalNativeModule } from "expo";
import { Directory, File, Paths } from "expo-file-system";
import { Platform } from "react-native";

import { flushPendingAppUpdateWrites } from "./app-updates";
import { createPavraApkUpdater, type PavraApkUpdate, type PavraInstallResult } from "./pavra-apk";
import { downloadPavraApk } from "./pavra-apk-download";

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
    return downloadPavraApk(apk, signal, progress, {
      get size() {
        return partial.size;
      },
      download: (url, options) => File.downloadFileAsync(url, partial, options),
      moveToCache: () => partial.move(target),
      discard() {
        if (partial.exists) partial.delete();
      },
    });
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
