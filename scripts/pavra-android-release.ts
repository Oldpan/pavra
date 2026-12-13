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
import { Command, Flag } from "effect/cli";
import * as Digest from "effect/crypto/Digest";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

// Android only accepts an in-place update from the same signer. This is the public certificate digest.
const certificate = "e8983937884511959ee0e77e1230daaf831af84658986da66e55a0c7046638dd";
const encodeManifest = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));

class InvalidApk extends Schema.TaggedError<InvalidApk>()("InvalidApk", {
  message: Schema.String,
}) {}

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
  const { tag, page, url } = pavraAndroidRelease(version);
  const bytes = yield* fs.readFile(apk);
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
