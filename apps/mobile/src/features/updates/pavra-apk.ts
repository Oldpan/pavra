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

export const pavraReleaseApi = "https://api.github.com/repos/Oldpan/pavra/releases";

const readGitHubRelease = Schema.decodeUnknownSync(
  Schema.Struct({
    draft: Schema.Literal(false),
    prerelease: Schema.Literal(false),
    tag_name: Schema.String,
    assets: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        state: Schema.String,
        id: Schema.optionalKey(Schema.Int),
        label: Schema.optionalKey(Schema.NullOr(Schema.String)),
        digest: Schema.optionalKey(Schema.NullOr(Schema.String)),
        browser_download_url: Schema.optionalKey(Schema.String),
        size: Schema.optionalKey(Schema.Int),
      }),
    ),
  }),
);

function checkedApk(value: unknown) {
  const release = readRelease(value);
  const { tag, url } = pavraAndroidRelease(release.version);
  const asset = release.assets.arm64;
  if (release.tag !== tag || asset.url !== url) throw new Error("Inconsistent Pavra release");
  return {
    version: release.version,
    versionCode: release.versionCode,
    url,
    size: asset.size,
    sha256: asset.sha256,
  };
}

export type PavraApkUpdate = ReturnType<typeof checkedApk> & { readonly githubAssetId?: number };

// The update.json asset label carries the package and build. Never infer the build from a
// version number or parse release prose. An unlabelled release still works via update.json.
function checkedGitHubApk(value: unknown): PavraApkUpdate {
  const release = readGitHubRelease(value);
  const files = release.assets.filter((entry) => entry.state === "uploaded");
  const apk = files.find((entry) => entry.name === PAVRA.androidApk);
  const label = files.find((entry) => entry.name === "update.json")?.label;
  const match = /^update\.json \(([^,]+), (\d+\.\d+\.\d+)\+([1-9]\d*)\)$/.exec(label ?? "");
  if (!match || !apk?.id || apk.id < 1 || !apk.digest?.startsWith("sha256:")) {
    throw new Error("Incomplete GitHub release");
  }
  const [, packageName, version, build] = match;
  const update = checkedApk({
    schema: 1,
    packageName,
    version,
    versionCode: Number(build),
    tag: release.tag_name,
    assets: {
      arm64: {
        name: apk.name,
        url: apk.browser_download_url,
        size: apk.size,
        sha256: apk.digest.slice("sha256:".length),
      },
    },
  });
  return { ...update, githubAssetId: apk.id };
}

class CheckTimeout extends Schema.TaggedError<CheckTimeout>()("PavraCheckTimeout", {}) {}

const isCheckTimeout = Schema.is(CheckTimeout);

async function fetchRelease(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, credentials: "omit", cache: "no-store" });
  if (!response.ok) throw new Error("Pavra release unavailable");
  return response.json() as Promise<unknown>;
}

/** Manual checks only. The API avoids both download redirects. The manifest works even
 * when GitHub has rate-limited the public API on a shared network. */
export async function findPavraApkUpdate(version: string, versionCode: number) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // React Native can leave a body promise pending even after aborting the request.
    const apk = await new Promise<PavraApkUpdate>((resolve, reject) => {
      timer = setTimeout(() => reject(new CheckTimeout()), 6_000);
      let failures = 0;
      const failed = () => {
        if (++failures === 2) reject(new Error("No verified Pavra release"));
      };
      void fetchRelease(`${PAVRA.androidReleases}/latest/download/update.json`, signal)
        .then(checkedApk)
        .then(resolve, failed);
      void fetchRelease(`${pavraReleaseApi}/latest`, signal)
        .then(checkedGitHubApk)
        .then(resolve, failed);
    });
    return apk.versionCode > versionCode && compareSemverVersions(apk.version, version) > 0
      ? apk
      : null;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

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
  verify(apk: PavraApkUpdate): Promise<boolean>;
  requestPermission(): Promise<boolean>;
  flush(): Promise<void>;
  install(apk: PavraApkUpdate): Promise<PavraInstallResult>;
}

type ApkState = { readonly checkError?: "timeout" | "unavailable" } & (
  | { readonly status: "idle" | "checking" | "current" }
  | { readonly status: "downloading"; readonly apk: PavraApkUpdate; readonly bytes: number }
  | {
      readonly status:
        | "available"
        | "verifying"
        | "authorizing"
        | "installing"
        | "downloadFailed"
        | "saveFailed"
        | Exclude<PavraInstallResult, "current">;
      readonly apk: PavraApkUpdate;
    }
);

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
      const previous = state;
      publish({ status: "checking" });
      try {
        const apk = await findPavraApkUpdate(version, versionCode);
        if (!apk) return publish({ status: "current" });
        const ready =
          previous.status === "ready" &&
          previous.apk.sha256 === apk.sha256 &&
          previous.apk.versionCode === apk.versionCode &&
          previous.apk.version === apk.version &&
          previous.apk.size === apk.size;
        publish({ status: ready ? "ready" : "available", apk });
      } catch (error) {
        // A transient outage must not discard an offer or a verified download.
        const checkError = isCheckTimeout(error) ? "timeout" : "unavailable";
        publish("apk" in previous ? { ...previous, checkError } : { status: "idle", checkError });
      }
    },
    cancel() {
      if (state.status === "downloading") transfer?.abort();
    },
    async update(displayed: ApkState) {
      // One tap can only perform the action shown when it was made.
      if (displayed !== state || busy() || !("apk" in state)) return;
      const { apk, status } = state;
      const controller = new AbortController();
      transfer = controller;
      const { signal } = controller;
      let failure: "downloadFailed" | "installFailed" | "saveFailed" = "downloadFailed";
      try {
        if (
          status === "available" ||
          status === "downloadFailed" ||
          status === "invalid" ||
          status === "storage"
        ) {
          publish({ status: "downloading", apk, bytes: 0 });
          const error = await client.download(apk, signal, (bytes) => {
            if (!signal.aborted && transfer === controller && state.status === "downloading") {
              publish({ status: "downloading", apk, bytes });
            }
          });
          if (signal.aborted) return publish({ status: "available", apk });
          if (error) return publish({ status: error, apk });
          publish({ status: "verifying", apk });
          const valid = await client.verify(apk);
          return publish({ status: valid ? "ready" : "invalid", apk });
        }

        // Downloading never opens Settings or the installer, even if About is no longer visible.
        failure = "installFailed";
        publish({ status: "authorizing", apk });
        if (!(await client.requestPermission())) return publish({ status: "permission", apk });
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
