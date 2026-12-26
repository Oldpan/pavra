#!/usr/bin/env node
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PAVRA, pavraAndroidRelease } from "@t3tools/shared/pavraIdentity";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Digest from "effect/crypto/Digest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import JSZip from "jszip";

// Android only accepts an in-place update from the same signer. This is the public certificate digest.
const certificate = "e8983937884511959ee0e77e1230daaf831af84658986da66e55a0c7046638dd";
// The fork's mirror can lag the upstream merge. Pin the reviewed T3 parent so every
// Pavra commit on every branch, including the merge itself, stays in the audit.
const upstreamBaseline = "c7e124f5df2ea46e7032f09b65728307ac2ee634";
const encodeManifest = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));

class InvalidApk extends Schema.TaggedError<InvalidApk>()("InvalidApk", {
  message: Schema.String,
}) {}

export function hasPrivateGitIdentities(log: string): boolean {
  const noreply = /^(?:\d+\+)?[\w-]+(?:\[bot\])?@users\.noreply\.github\.com$/i;
  return log
    .trimEnd()
    .split("\n")
    .some((line) => {
      const emails = line.split("\0");
      return emails.length !== 2 || emails.some((email) => !noreply.test(email));
    });
}

// aapt prints a "spec resource" declaration followed by a resource per configuration.
// Check each actual value, including localized overrides, without logging the address.
export function hasLocalDevServer(resources: string): boolean {
  const lines = resources.split(/\r?\n/);
  let found = false;
  for (const [index, line] of lines.entries()) {
    if (!line.includes(":string/react_native_dev_server_ip:") || /^\s*spec resource /.test(line)) {
      continue;
    }
    if (
      !/^\s*resource 0x\w+ /.test(line) ||
      !/^\(string(?:8|16)\) "localhost"$/.test(lines[index + 1]?.trim() ?? "")
    ) {
      return false;
    }
    found = true;
  }
  return found;
}

const privateFilename =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|auth\.json|pavra-tasks\.json|id_(?:rsa|ed25519)|[^/]+\.(?:jks|p12|pfx|keystore|sqlite3?|key))$/i;
const privateKey =
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-(?:proj-|ant-))[A-Za-z0-9_-]{24,}|\bsk-[A-Za-z0-9_-]{32,}|AKIA[A-Z0-9]{16}/;
const privateData =
  /(?:\/Users\/|\/home\/)[^/\s]{1,80}\/(?:\.pavra-next|\.codex|\.gradle|Documents)\/|\/pair[?#]token=[\w-]{12,}/i;
const contactOrAddress = /[\w.+-]{1,64}@[\w.-]+\.\w+|\b(?:\d{1,3}\.){3}\d{1,3}\b/;

// Only inspect the private copy that already passed signature verification.
export const checkReleasePrivacy = Effect.fn("pavra.checkReleasePrivacy")(function* (
  bytes: Uint8Array,
  notes: string,
) {
  if (privateKey.test(notes) || privateData.test(notes) || contactOrAddress.test(notes)) {
    return yield* new InvalidApk({
      message: "Remove personal details or credentials from the release notes.",
    });
  }
  const unreadable = () => new InvalidApk({ message: "Could not inspect APK contents." });
  const archive = yield* Effect.tryPromise({
    try: () => JSZip.loadAsync(bytes),
    catch: unreadable,
  });
  const decoder = new TextDecoder("latin1");
  for (const entry of Object.values(archive.files)) {
    if (entry.dir) continue;
    if (privateFilename.test(entry.name) || privateData.test(entry.name)) {
      return yield* new InvalidApk({
        message: "The APK contains a private configuration or key file.",
      });
    }
    const data = yield* Effect.tryPromise({
      try: () => entry.async("uint8array"),
      catch: unreadable,
    });
    const content = decoder.decode(data);
    // Dependency notices include public contact information and the app ships demo addresses.
    // Restrict the broader contact and address check to our own Expo config and release notes.
    if (
      privateKey.test(content) ||
      privateData.test(content) ||
      (entry.name === "assets/app.config" &&
        (contactOrAddress.test(content) || /"tracesToken"\s*:\s*"[^"]+"/.test(content)))
    ) {
      return yield* new InvalidApk({
        message: "The APK contains a possible credential or personal detail.",
      });
    }
  }
});

const inspect = Effect.fn("pavra.inspectApk")(function* (bin: string, args: string[]) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(bin, args, { stdin: "ignore", stderr: "inherit" }),
  );
  const [text, code] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
    { concurrency: "unbounded" },
  );
  if (code !== 0) return yield* new InvalidApk({ message: `${bin} exited with ${code}` });
  return text;
}, Effect.scoped);

export const preparePavraRelease = Effect.fn("pavra.prepareRelease")(function* (options: {
  readonly apk: string;
  readonly output: string;
  readonly notes: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  // Verify a private copy so a concurrent build cannot replace the inspected bytes.
  const dir = yield* fs.makeTempDirectoryScoped();
  const apk = path.join(dir, PAVRA.androidApk);
  yield* fs.copyFile(options.apk, apk);
  const signature = yield* inspect("apksigner", ["verify", "--verbose", "--print-certs", apk]);
  // Build Tools 37 labels a signer by its signature scheme instead of an ordinal.
  const signers = Array.from(
    signature.matchAll(/^(?:Signer #\d+|V\d+\.\d+ Signer:) certificate SHA-256 digest: (\S+)$/gm),
  );
  if (
    !/^Number of signers: 1$/m.test(signature) ||
    signers.length !== 1 ||
    signers[0]?.[1] !== certificate
  ) {
    return yield* new InvalidApk({ message: "Expected the Pavra Android release certificate." });
  }
  yield* inspect("zipalign", ["-c", "-P", "16", "4", apk]);
  const info = yield* inspect("aapt", ["dump", "badging", apk]);
  const [, id, code, version] =
    /^package: name='([^']+)' versionCode='(\d+)' versionName='(\d+\.\d+\.\d+)'/m.exec(info) ?? [];
  if (
    !version ||
    id !== PAVRA.mobileId ||
    !/^native-code: 'arm64-v8a'$/m.test(info) ||
    /^application-debuggable/m.test(info) ||
    !(Number(code) > 0 && Number(code) <= 2_100_000_000)
  ) {
    return yield* new InvalidApk({
      message: "Expected a production Pavra ARM64 APK with a stable version.",
    });
  }
  const resources = yield* inspect("aapt", ["dump", "--values", "resources", apk]);
  if (!hasLocalDevServer(resources)) {
    return yield* new InvalidApk({
      message:
        "Expected localhost for every React Native developer server resource. Use scripts/pavra-apk.gradle.",
    });
  }
  const shallow = yield* inspect("git", ["rev-parse", "--is-shallow-repository"]);
  const base = yield* inspect("git", [
    "--no-replace-objects",
    "merge-base",
    upstreamBaseline,
    "HEAD",
  ]);
  if (base.trim() !== upstreamBaseline) {
    return yield* new InvalidApk({ message: "The release must include the reviewed T3 baseline." });
  }
  const identities = yield* inspect("git", [
    "--no-replace-objects",
    "log",
    "--no-show-signature",
    "--format=%ae%x00%ce",
    `${upstreamBaseline}..HEAD`,
    "--",
  ]);
  if (shallow.trim() !== "false" || hasPrivateGitIdentities(identities)) {
    return yield* new InvalidApk({
      message:
        "Use a complete Pavra checkout and GitHub noreply addresses for all product authors and committers.",
    });
  }
  const { tag, page, url } = pavraAndroidRelease(version);
  const bytes = yield* fs.readFile(apk);
  yield* checkReleasePrivacy(bytes, options.notes);
  const sha256 = yield* digest.digestHex(Digest.sha256, bytes);
  const manifest = yield* encodeManifest({
    schema: 1,
    packageName: id,
    version,
    versionCode: Number(code),
    tag,
    title: `Pavra v${version} for Android`,
    publishedAt: DateTime.formatIso(yield* DateTime.now),
    notes: options.notes,
    page,
    signingCertificateSha256: certificate,
    assets: { arm64: { name: PAVRA.androidApk, size: bytes.length, sha256, url } },
  });
  yield* fs.makeDirectory(options.output);
  yield* fs.copyFile(apk, path.join(options.output, PAVRA.androidApk));
  yield* fs.writeFileString(
    path.join(options.output, "SHA256SUMS"),
    `${sha256}  ${PAVRA.androidApk}\n`,
  );
  yield* fs.writeFileString(path.join(options.output, "update.json"), `${manifest}\n`);
  yield* Console.log(`Prepared ${tag} (build ${code}) in ${options.output}`);
}, Effect.scoped);

const command = Command.make(
  "pavra-android-release",
  {
    apk: Flag.String("apk").pipe(Flag.withDescription("Signed APK to verify.")),
    output: Flag.String("output").pipe(
      Flag.withDescription("New directory for the three release assets."),
    ),
    notes: Flag.String("notes").pipe(Flag.withDescription("Public release summary.")),
  },
  preparePavraRelease,
);

if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    NodeRuntime.runMain,
  );
}
