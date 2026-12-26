import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SshAuth from "./auth.ts";
import * as SshTunnel from "./tunnel.ts";

it.effect("Pavra rejects SSH launch, pairing and connection before spawning a client", () =>
  Effect.gen(function* () {
    const target = { alias: "test", hostname: "test.invalid", username: null, port: null };
    const manager = yield* SshTunnel.SshEnvironmentManager;
    const launch = yield* Effect.flip(SshTunnel.launchOrReuseRemoteServer(target));
    const pair = yield* Effect.flip(SshTunnel.issueRemotePairingToken(target));
    const connect = yield* Effect.flip(
      manager.ensureEnvironment(target, { issuePairingToken: true }),
    );
    for (const error of [launch, pair, connect]) {
      assert.equal(error._tag, "SshInvalidTargetError");
      assert.include(error.message, "SSH deployment is disabled");
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        SshTunnel.SshEnvironmentManager.layer(),
        SshAuth.SshPasswordPrompt.disabledLayer,
        NodeCrypto.layer,
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Unexpected request")),
        ),
        NetService.layer,
        NodeServices.layer,
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("Pavra attempted to spawn ssh")),
        ),
      ),
    ),
  ),
);
