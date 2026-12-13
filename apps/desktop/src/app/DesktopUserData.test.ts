import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  clearStaleGpuCaches,
  resolveSessionDataPath,
  resolveUserDataPath,
} from "./DesktopUserData.ts";

it.effect.each(["t3code", "T3 Code (Alpha)", "T3 Code (Dev)", "Pavra"])(
  "isolates Pavra userData and sessionData without importing %s profile files",
  (foreignName) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-next-profile-" });
      const foreign = path.join(directory, foreignName);
      const state = '{"os_crypt":{"encrypted_key":"foreign-key"}}';
      yield* fs.makeDirectory(foreign, { recursive: true });
      yield* fs.writeFileString(path.join(foreign, "Local State"), state);

      const prodPath = yield* resolveUserDataPath({
        appDataDirectory: directory,
        isDevelopment: false,
        platform: "win32",
      });
      const devPath = yield* resolveUserDataPath({
        appDataDirectory: directory,
        isDevelopment: true,
        platform: "darwin",
      });
      const prodSessionPath = yield* resolveSessionDataPath(prodPath);
      const devSessionPath = yield* resolveSessionDataPath(devPath);

      assert.equal(prodPath, path.join(directory, "pavra-next"));
      assert.equal(devPath, path.join(directory, "pavra-next-dev"));
      assert.equal(prodSessionPath, path.join(prodPath, "session-data"));
      assert.equal(devSessionPath, path.join(devPath, "session-data"));
      assert.isFalse(yield* fs.exists(path.join(prodPath, "Local State")));
      assert.equal(yield* fs.readFileString(path.join(foreign, "Local State")), state);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses userData nested under a foreign profile directory", () =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(
      resolveUserDataPath({
        appDataDirectory: "/tmp/.t3/app-data",
        isDevelopment: false,
        platform: "darwin",
      }),
    );
    assert.isTrue(Exit.isFailure(exit));
  }).pipe(Effect.provide(NodeServices.layer)),
);

const gpuCacheDirectories = [
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GPUPersistentCache",
];

it.effect.each([{ profile: "written by Electron 44.10.0", marker: "44.10.0" }])(
  "clears GPU caches $profile once when Electron 44.10.1 starts",
  ({ marker }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const userDataPath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-gpu-cache-" });
      for (const name of gpuCacheDirectories) {
        yield* fs.makeDirectory(path.join(userDataPath, name), { recursive: true });
        yield* fs.writeFileString(path.join(userDataPath, name, "data_0"), "44.10.0 shaders");
      }
      yield* fs.makeDirectory(path.join(userDataPath, "Local Storage"), { recursive: true });
      yield* fs.writeFileString(path.join(userDataPath, "Local Storage", "LOCK"), "profile");
      yield* fs.writeFileString(path.join(userDataPath, "Local State"), "profile");
      if (marker !== undefined) {
        yield* fs.writeFileString(path.join(userDataPath, "gpu-cache-electron-version"), marker);
      }

      yield* clearStaleGpuCaches({ userDataPath, electronVersion: "44.10.1" });

      const survivingCaches: Array<string> = [];
      for (const name of gpuCacheDirectories) {
        if (yield* fs.exists(path.join(userDataPath, name))) survivingCaches.push(name);
      }
      assert.deepStrictEqual(survivingCaches, []);
      assert.equal(
        yield* fs.readFileString(path.join(userDataPath, "Local Storage", "LOCK")),
        "profile",
      );
      assert.equal(yield* fs.readFileString(path.join(userDataPath, "Local State")), "profile");

      yield* fs.makeDirectory(path.join(userDataPath, "GPUCache"));
      yield* fs.writeFileString(path.join(userDataPath, "GPUCache", "data_0"), "44.10.1 shaders");
      yield* clearStaleGpuCaches({ userDataPath, electronVersion: "44.10.1" });
      assert.equal(
        yield* fs.readFileString(path.join(userDataPath, "GPUCache", "data_0")),
        "44.10.1 shaders",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
