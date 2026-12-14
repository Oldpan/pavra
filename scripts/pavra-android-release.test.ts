import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import JSZip from "jszip";
import { expect } from "vite-plus/test";

import {
  checkReleasePrivacy,
  hasLocalDevServer,
  hasPrivateGitIdentities,
} from "./pavra-android-release.ts";

it("checks both original Git identities for every product commit", () => {
  const author = "123+name@users.noreply.github.com";
  const committer = "name@users.noreply.github.com";
  const safe = [author, committer].join("\0");
  expect(hasPrivateGitIdentities(safe)).toBe(false);
  for (const pair of [
    [author, "dev@example.org"],
    ["dev@example.org", committer],
  ]) {
    expect(hasPrivateGitIdentities([safe, pair.join("\0")].join("\n"))).toBe(true);
  }
  expect(hasPrivateGitIdentities("")).toBe(true);
});

it("requires an explicit localhost value in every compiled Android configuration", () => {
  const name = "resource 0x7f130283 com.oldpan.pavranext:string/react_native_dev_server_ip:";
  const spec = "      spec " + name + " flags=0x00000000";
  const entry = "        " + name + " t=0x03 d=0x00000b06 (s=0x0008 r=0x00)";
  const safe = [spec, entry, '          (string8) "localhost"'].join("\n");
  expect(hasLocalDevServer(safe)).toBe(true);
  expect(hasLocalDevServer(spec)).toBe(false);
  expect(hasLocalDevServer([safe, entry].join("\n"))).toBe(false);
  expect(hasLocalDevServer([safe, entry, '          (string16) "192.0.2.1"'].join("\n"))).toBe(
    false,
  );
});

it.effect(
  "inspects compressed APK entries and notes without rejecting public certificate data",
  () =>
    Effect.gen(function* () {
      const archive = () =>
        new JSZip().file("assets/notice", "contact@example.org\n-----BEGIN CERTIFICATE-----");
      const rejected = Effect.fnUntraced(function* (zip: JSZip, notes = "Release") {
        const bytes = yield* Effect.promise(() =>
          zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }),
        );
        return yield* Effect.isFailure(checkReleasePrivacy(bytes, notes));
      });
      expect(yield* rejected(archive())).toBe(false);
      expect(yield* rejected(archive(), "dev@example.org")).toBe(true);
      expect(yield* rejected(archive(), "Connect to 192.0.2.1")).toBe(true);
      expect(yield* rejected(archive().file("assets/.env.local", "private"))).toBe(true);
      expect(
        yield* rejected(archive().file("assets/app.config", '{"tracesToken":"example"}')),
      ).toBe(true);
      expect(
        yield* rejected(archive().file("assets/key", ["-----BEGIN", "PRIVATE KEY-----"].join(" "))),
      ).toBe(true);
    }),
);
