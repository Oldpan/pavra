// oxlint-disable effecttsgo/node-builtin-import -- Spawns a real process that holds the ownership lock.
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";

import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopHomeOwner from "./DesktopHomeOwner.ts";

const withTempHome = <A, E>(
  run: (
    userdata: string,
  ) => Effect.Effect<
    A,
    E,
    DesktopEnvironment.DesktopEnvironment | FileSystem.FileSystem | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-home-owner-" });
    yield* fs.makeDirectory(`${home}/userdata`, { recursive: true });
    return yield* run(`${home}/userdata`).pipe(
      Effect.provide(
        DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory: home,
          platform: "linux",
          processArch: "x64",
          appVersion: "0.0.0",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ PAVRA_HOME: home })),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

describe("DesktopHomeOwner.awaitHomeOwnershipRelease", () => {
  it.effect("waits for a shutting-down owner to release the lock, then gives up", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        assert.isTrue(yield* DesktopHomeOwner.awaitHomeOwnershipRelease());

        const lock = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        lock.exec("BEGIN EXCLUSIVE;");
        const released = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeOwnershipRelease());
        yield* TestClock.adjust("5 seconds");
        lock.close();
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* Fiber.join(released));

        const held = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        held.exec("BEGIN EXCLUSIVE;");
        const owned = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeOwnershipRelease());
        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* Fiber.join(owned));
        held.close();
      }),
    ),
  );
});

// A process holding the ownership lock with the command line the SSH launch script starts.
const spawnSshLaunchedOwner = (userdata: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        [
          "-e",
          `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(`${userdata}/server-owner.sqlite`)}); db.exec("BEGIN EXCLUSIVE"); console.log("held"); setInterval(() => {}, 1000);`,
          "serve",
          "--host",
          "127.0.0.1",
          "--port",
          "3999",
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      await new Promise((resolve) => child.stdout.once("data", resolve));
      return child;
    }),
    (child) => Effect.sync(() => child.kill("SIGKILL")),
  );

describe("DesktopHomeOwner.reclaimHomeFromSshServer", () => {
  it.effect("refuses to reclaim a foreign T3 Code or legacy Pavra profile directory", () =>
    Effect.forEach(["/tmp/.t3", "/tmp/.pavra", "/tmp/.paseo"], (foreignBaseDir) =>
      Effect.gen(function* () {
        const reclaimed = yield* DesktopHomeOwner.reclaimHomeFromSshServer().pipe(
          Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
            baseDir: foreignBaseDir,
            stateDir: `${foreignBaseDir}/userdata`,
            appVersion: "0.0.0",
            platform: "darwin",
            path: yield* Path.Path,
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
          Effect.provide(
            FileSystem.layerNoop({
              exists: () => Effect.die("must not inspect foreign profile directory"),
              readDirectory: () => Effect.die("must not inspect foreign profile directory"),
            }),
          ),
        );
        assert.isFalse(reclaimed);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("leaves SSH owners of every version and their launch locks alone", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = userdata.slice(0, -"/userdata".length);
        const owner = yield* spawnSshLaunchedOwner(userdata);
        const writeRuntime = (serverVersion: string) =>
          fs.writeFileString(
            `${userdata}/server-runtime.json`,
            JSON.stringify({ version: 1, pid: owner.pid, port: 3999, serverVersion }),
          );
        yield* writeRuntime("0.0.0");
        assert.isFalse(yield* DesktopHomeOwner.reclaimHomeFromSshServer());

        yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
        yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
        yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
        yield* writeRuntime("0.0.1");
        assert.isFalse(yield* DesktopHomeOwner.reclaimHomeFromSshServer());
        assert.isNull(owner.exitCode ?? owner.signalCode);

        yield* writeRuntime("0.0.0");
        const launchLock = `${home}/ssh-launch/.launch.lock`;
        assert.isFalse(yield* DesktopHomeOwner.reclaimHomeFromSshServer());
        assert.isFalse(yield* fs.exists(launchLock));
        assert.isNull(owner.exitCode ?? owner.signalCode);
        assert.strictEqual(
          yield* fs.readFileString(`${home}/ssh-launch/key/pid`),
          `${owner.pid}\n`,
        );
      }).pipe(Effect.scoped),
    ),
  );
});

describe("DesktopHomeOwner.awaitHomeAvailable", () => {
  it.effect("keeps waiting when an SSH owner announces itself during startup", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = userdata.slice(0, -"/userdata".length);
        const owner = yield* spawnSshLaunchedOwner(userdata);
        yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
        yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
        yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
        const waiting = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeAvailable());
        yield* TestClock.adjust("1 second");
        yield* fs.writeFileString(
          `${userdata}/server-runtime.json`,
          JSON.stringify({ version: 1, pid: owner.pid, port: 3999, serverVersion: "0.0.0" }),
        );
        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* Fiber.join(waiting));
        assert.isNull(owner.exitCode ?? owner.signalCode);
        assert.isFalse(yield* fs.exists(`${home}/ssh-launch/.launch.lock`));
      }).pipe(Effect.scoped),
    ),
  );
});

describe("DesktopHomeOwner.homeOwnedMessage", () => {
  it("identifies the Pavra background service without recommending a T3 uninstall", () => {
    assert.strictEqual(compareSemverVersions(PAVRA.version, PAVRA.version), 0);
    const message = DesktopHomeOwner.homeOwnedMessage(
      Option.some({ pid: 24684, port: 3773, serviceManaged: true, serverVersion: PAVRA.version }),
      "C:\\Users\\me\\.pavra-next",
    );
    assert.include(message, "Pavra background service");
    assert.include(message, "24684");
    assert.include(message, PAVRA.version);
    assert.include(message, "PAVRA_HOME");
    assert.notInclude(message, "t3 service");
  });

  it("names only a known home and never recommends running the upstream CLI", () => {
    const known = DesktopHomeOwner.unknownHomeOwnerMessage("/home/me/.pavra-next");
    assert.include(known, "/home/me/.pavra-next");
    assert.notInclude(known, "npx");
    assert.notInclude(known, "t3 service");
    assert.notInclude(DesktopHomeOwner.unknownHomeOwnerMessage(null), "/home/me");
  });
});
