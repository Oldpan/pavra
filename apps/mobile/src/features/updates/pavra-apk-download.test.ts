import { describe, expect, it, vi } from "vite-plus/test";

import { downloadPavraApk, type PartFetchStep } from "./pavra-apk-download";
import {
  buildPavraUpdateMirrors,
  PAVRA_GITHUB_MIRROR,
  pavraReleaseApi,
  type PavraUpdateMirror,
} from "./pavra-apk-sources";

const apk = {
  version: "2.15.0",
  versionCode: 14,
  size: 100,
  sha256: "a".repeat(64),
  githubAssetId: 42,
  url: "https://github.com/Oldpan/pavra/releases/download/pavra-v2.15.0/pavra-arm64.apk",
};

const testMirrors: ReadonlyArray<PavraUpdateMirror> = [
  { id: "fast", label: "fast.example", prefix: "https://fast.example/" },
  { id: "backup", label: "backup.example", prefix: "https://backup.example/" },
  PAVRA_GITHUB_MIRROR,
];

describe("downloadPavraApk", () => {
  it("resumes across mirrors on slow bailout and records the verified winning mirror", async () => {
    let partBytes = 0;
    const events: string[] = [];
    const progressUpdates: Array<{ bytes: number; source: string | undefined }> = [];
    const verifiedMirror = vi.fn();

    const result = await downloadPavraApk(
      apk,
      new AbortController().signal,
      (bytes, source) => progressUpdates.push({ bytes, source }),
      {
        get partSize() {
          return partBytes;
        },
        async fetchToPart(candidate, options) {
          events.push(
            `${candidate.mirrorId}:offset=${partBytes}:bailout=${options.allowSlowBailout}`,
          );
          if (candidate.mirrorId === "fast") {
            partBytes = 40;
            options.onProgress({ bytesWritten: 40, totalBytes: apk.size });
            return "slow";
          }
          if (candidate.mirrorId === "backup") {
            partBytes = 100;
            options.onProgress({ bytesWritten: 100, totalBytes: apk.size });
            return "complete";
          }
          return "unreachable";
        },
        async moveToCache() {
          events.push("moved");
        },
        async verifyTarget() {
          events.push("verified");
          return true;
        },
        discardPart() {
          partBytes = 0;
          events.push("discardPart");
        },
        discardTarget() {
          events.push("discardTarget");
        },
      },
      {
        mirrors: testMirrors,
        onMirrorVerified: verifiedMirror,
      },
    );

    expect(result).toBeUndefined();
    expect(events).toEqual([
      "fast:offset=0:bailout=true",
      "backup:offset=40:bailout=true",
      "moved",
      "verified",
    ]);
    expect(verifiedMirror).toHaveBeenCalledWith("backup");
    expect(progressUpdates).toContainEqual({ bytes: 40, source: "fast.example" });
    expect(progressUpdates).toContainEqual({ bytes: 100, source: "backup.example" });
  });

  it("retries interrupted transfers on the same mirror before falling back to GitHub and API asset", async () => {
    let partBytes = 0;
    const calls: Array<{ url: string; allowSlowBailout: boolean }> = [];
    const responses: Array<PartFetchStep> = [
      "interrupted",
      "interrupted",
      "interrupted",
      "rejected",
      "unreachable",
      "complete",
    ];

    const result = await downloadPavraApk(
      apk,
      new AbortController().signal,
      () => {},
      {
        get partSize() {
          return partBytes;
        },
        async fetchToPart(candidate, options) {
          calls.push({ url: candidate.url, allowSlowBailout: options.allowSlowBailout });
          const next = responses.shift() ?? "unreachable";
          if (next === "interrupted") partBytes += 10;
          if (next === "complete") partBytes = apk.size;
          return next;
        },
        async moveToCache() {},
        discardPart() {
          partBytes = 0;
        },
      },
      { mirrors: testMirrors, retriesPerCandidate: 2 },
    );

    expect(result).toBeUndefined();
    expect(calls).toEqual([
      { url: `https://fast.example/${apk.url}`, allowSlowBailout: true },
      { url: `https://fast.example/${apk.url}`, allowSlowBailout: true },
      { url: `https://fast.example/${apk.url}`, allowSlowBailout: true },
      { url: `https://backup.example/${apk.url}`, allowSlowBailout: true },
      { url: apk.url, allowSlowBailout: true },
      { url: `${pavraReleaseApi}/assets/42`, allowSlowBailout: false },
    ]);
  });

  it("wipes corrupt bytes from a tampered mirror and seamlessly recovers from the next clean mirror", async () => {
    let partBytes = 0;
    let verifyCalls = 0;
    const actions: string[] = [];
    const verifiedMirror = vi.fn();

    const result = await downloadPavraApk(
      apk,
      new AbortController().signal,
      () => {},
      {
        get partSize() {
          return partBytes;
        },
        async fetchToPart(candidate) {
          actions.push(`fetch:${candidate.mirrorId}:offset=${partBytes}`);
          partBytes = apk.size;
          return "complete";
        },
        async moveToCache() {
          actions.push("moved");
        },
        async verifyTarget() {
          verifyCalls += 1;
          actions.push(`verify:${verifyCalls}`);
          return verifyCalls === 2;
        },
        discardPart() {
          partBytes = 0;
          actions.push("discardPart");
        },
        discardTarget() {
          actions.push("discardTarget");
        },
      },
      { mirrors: testMirrors, onMirrorVerified: verifiedMirror },
    );

    expect(result).toBeUndefined();
    expect(actions).toEqual([
      "fetch:fast:offset=0",
      "moved",
      "verify:1",
      "discardTarget",
      "discardPart",
      "fetch:backup:offset=0",
      "moved",
      "verify:2",
    ]);
    expect(verifiedMirror).toHaveBeenCalledWith("backup");
  });

  it("preserves partial bytes on user cancellation so the next tap resumes", async () => {
    let partBytes = 55;
    const controller = new AbortController();
    const discardPart = vi.fn();

    const result = await downloadPavraApk(
      apk,
      controller.signal,
      () => {},
      {
        get partSize() {
          return partBytes;
        },
        async fetchToPart(_candidate, options) {
          controller.abort();
          expect(options.signal.aborted).toBe(true);
          return "cancelled";
        },
        async moveToCache() {},
        discardPart,
      },
      { mirrors: buildPavraUpdateMirrors({ accelerators: "" }) },
    );

    expect(result).toBeUndefined();
    expect(discardPart).not.toHaveBeenCalled();
    expect(partBytes).toBe(55);
  });

  it("discards oversized responses and reports invalid when no valid mirror succeeds", async () => {
    let partBytes = 0;
    const actions: string[] = [];

    const result = await downloadPavraApk(
      apk,
      new AbortController().signal,
      () => {},
      {
        get partSize() {
          return partBytes;
        },
        async fetchToPart(_candidate, options) {
          actions.push("fetch");
          options.onProgress({ bytesWritten: 1, totalBytes: apk.size + 1 });
          expect(options.signal.aborted).toBe(true);
          return "invalid";
        },
        async moveToCache() {
          actions.push("moved");
        },
        discardPart() {
          partBytes = 0;
          actions.push("discardPart");
        },
      },
      { mirrors: [PAVRA_GITHUB_MIRROR] },
    );

    expect(result).toBe("invalid");
    expect(actions).toEqual(["fetch", "discardPart", "fetch", "discardPart"]);
  });

  it("stops immediately on storage exhaustion without trying fallback mirrors", async () => {
    const fetchToPart = vi.fn(async (): Promise<PartFetchStep> => "storage");
    const result = await downloadPavraApk(
      apk,
      new AbortController().signal,
      () => {},
      {
        partSize: 0,
        fetchToPart,
        async moveToCache() {},
        discardPart() {},
      },
      { mirrors: testMirrors },
    );

    expect(result).toBe("storage");
    expect(fetchToPart).toHaveBeenCalledOnce();
  });
});
