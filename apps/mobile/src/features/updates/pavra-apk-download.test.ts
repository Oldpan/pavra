import { expect, it } from "vite-plus/test";

import { downloadPavraApk } from "./pavra-apk-download";

const apk = {
  version: "2.7.1",
  versionCode: 6,
  size: 100,
  sha256: "a".repeat(64),
  githubAssetId: 42,
  url: "https://github.com/Oldpan/pavra/releases/download/pavra-v2.7.1/pavra-arm64.apk",
};

it("makes the entire APK readable before verification, including after an API fallback", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const events: string[] = [];
  const transfer = downloadPavraApk(apk, new AbortController().signal, () => {}, {
    size: apk.size,
    async download(url, options) {
      events.push(url);
      if (options.headers?.Accept === "application/octet-stream") throw new Error("rate limit");
    },
    discard() {
      events.push("discard");
    },
    async moveToCache() {
      started.resolve();
      await finish.promise;
      events.push("moved");
    },
  }).then(() => events.push("verify"));
  await started.promise;
  finish.resolve();
  await transfer;
  expect(events).toEqual([
    "https://api.github.com/repos/Oldpan/pavra/releases/assets/42",
    "discard",
    apk.url,
    "moved",
    "verify",
  ]);
});

it("discards an oversized response without starting a second download", async () => {
  const actions: string[] = [];
  const result = await downloadPavraApk(apk, new AbortController().signal, () => {}, {
    size: apk.size,
    async download(_url, options) {
      actions.push("download");
      options.onProgress({ bytesWritten: 1, totalBytes: apk.size + 1 });
      options.signal.throwIfAborted();
    },
    discard() {
      actions.push("discard");
    },
    async moveToCache() {
      actions.push("moved");
    },
  });
  expect(result).toBe("invalid");
  expect(actions).toEqual(["download", "discard"]);
});
