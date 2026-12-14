import { PAVRA, pavraAndroidRelease } from "@t3tools/shared/pavraIdentity";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Schema from "effect/Schema";

const readRelease = Schema.decodeUnknownSync(
  Schema.Struct({
    schema: Schema.Literal(1),
    packageName: Schema.Literal(PAVRA.mobileId),
    version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/)),
    versionCode: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_100_000_000 })),
    tag: Schema.String,
    assets: Schema.Struct({
      arm64: Schema.Struct({
        name: Schema.Literal(PAVRA.androidApk),
        url: Schema.String,
        size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 512 * 1024 * 1024 })),
        sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
      }),
    }),
  }),
);

/** An explicit check pins the APK to this release even if GitHub Latest changes mid-download. */
export async function findPavraApkUpdate(version: string, versionCode: number) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(`${PAVRA.androidReleases}/latest/download/update.json`, {
      signal: controller.signal,
      credentials: "omit",
      cache: "no-store",
    });
    if (!response.ok) throw new Error("Pavra release unavailable");
    const release = readRelease(await response.json());
    const { tag, url } = pavraAndroidRelease(release.version);
    if (release.tag !== tag || release.assets.arm64.url !== url) {
      throw new Error("Inconsistent Pavra release");
    }
    if (
      release.versionCode <= versionCode ||
      compareSemverVersions(release.version, version) <= 0
    ) {
      return null;
    }
    const { size, sha256 } = release.assets.arm64;
    return { version: release.version, versionCode: release.versionCode, url, size, sha256 };
  } finally {
    clearTimeout(timeout);
  }
}

export type PavraApkUpdate = NonNullable<Awaited<ReturnType<typeof findPavraApkUpdate>>>;

export type PavraInstallResult =
  | "permission"
  | "ready"
  | "invalid"
  | "storage"
  | "installFailed"
  | "current";

interface ApkClient {
  download(
    apk: PavraApkUpdate,
    signal: AbortSignal,
    progress: (bytes: number) => void,
  ): Promise<void | "storage" | "invalid">;
  requestPermission(): Promise<boolean>;
  flush(): Promise<void>;
  install(apk: PavraApkUpdate): Promise<PavraInstallResult>;
}

type ApkState =
  | { readonly status: "idle" | "checking" | "checkFailed" | "current" }
  | { readonly status: "downloading"; readonly apk: PavraApkUpdate; readonly bytes: number }
  | {
      readonly status:
        | "available"
        | "authorizing"
        | "installing"
        | "downloadFailed"
        | "saveFailed"
        | Exclude<PavraInstallResult, "current">;
      readonly apk: PavraApkUpdate;
    };

/** The same transfer survives leaving About and opening it again. */
export function createPavraApkUpdater(client: ApkClient) {
  const listeners = new Set<() => void>();
  let state: ApkState = { status: "idle" };
  let transfer: AbortController | undefined;

  function publish(next: ApkState) {
    state = next;
    for (const notify of listeners) notify();
  }

  function busy() {
    return state.status === "checking" || transfer !== undefined;
  }

  return {
    snapshot: () => state,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    async check(version: string, versionCode: number) {
      if (busy()) return;
      publish({ status: "checking" });
      try {
        const apk = await findPavraApkUpdate(version, versionCode);
        publish(apk ? { status: "available", apk } : { status: "current" });
      } catch {
        publish({ status: "checkFailed" });
      }
    },
    cancel() {
      if (state.status === "downloading") transfer?.abort();
    },
    async update() {
      if (busy() || !("apk" in state)) return;
      const { apk, status } = state;
      const controller = new AbortController();
      transfer = controller;
      const { signal } = controller;
      let failure: "downloadFailed" | "installFailed" | "saveFailed" = "installFailed";
      try {
        if (status === "permission") {
          publish({ status: "authorizing", apk });
          if (!(await client.requestPermission())) return publish({ status: "permission", apk });
        }
        failure = "downloadFailed";
        publish({ status: "downloading", apk, bytes: 0 });
        const error = await client.download(apk, signal, (bytes) => {
          if (!signal.aborted && transfer === controller)
            publish({ status: "downloading", apk, bytes });
        });
        if (signal.aborted) return publish({ status: "available", apk });
        if (error) return publish({ status: error, apk });
        publish({ status: "installing", apk });
        failure = "saveFailed";
        await client.flush();
        failure = "installFailed";
        const result = await client.install(apk);
        publish(result === "current" ? { status: result } : { status: result, apk });
      } catch {
        publish({ status: signal.aborted ? "available" : failure, apk });
      } finally {
        transfer = undefined;
      }
    },
  };
}
