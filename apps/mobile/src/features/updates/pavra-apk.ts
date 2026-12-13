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
        size: Schema.Int.check(Schema.isGreaterThan(0)),
        sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
      }),
    }),
  }),
);

/** Only an explicit check contacts GitHub. Android verifies the signer when the user installs. */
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
    return { version: release.version, url };
  } finally {
    clearTimeout(timeout);
  }
}
