import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import * as Effect from "effect/Effect";
import type * as Command from "effect/cli/Command";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";

import { makeCli, runCliWith } from "./binCli.ts";

const CliTestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

it.effect("root help stubs register the same subcommand names as the loaded CLI", () =>
  Effect.gen(function* () {
    const names = (cli: Command.Command.Any) =>
      cli.subcommands.flatMap((group) => group.commands).map(({ name }) => name);
    const stubs = names(yield* makeCli({ args: [], cloudEnabled: true }));
    const loaded = names(yield* makeCli({ cloudEnabled: true }));
    assert.deepStrictEqual(stubs, loaded);
    assert.include(loaded, "machine");
    assert.include(loaded, "pair");
  }),
);

it.effect("makeCli eagerly loads real subcommands for --wizard=true", () =>
  Effect.gen(function* () {
    const cli = yield* makeCli({ args: ["--wizard=true"] });
    const machineSubcommand = cli.subcommands
      .flatMap((group) => group.commands)
      .find((command) => command.name === "machine");
    assert.isDefined(machineSubcommand);
    const nestedNames = machineSubcommand.subcommands.flatMap((group) =>
      group.commands.map((command) => command.name),
    );
    assert.include(nestedNames, "show");
    assert.include(nestedNames, "init");
    assert.include(nestedNames, "projects");
  }),
);

it.effect("runCliWith renders Pavra subcommand help and PAVRA.version for --version", () =>
  Effect.gen(function* () {
    yield* runCliWith(["--help", "true", "machine"]);
    const helpOutput = (yield* TestConsole.logLines).map(String).join("\n");

    assert.include(helpOutput, `${PAVRA.slug} machine`);
    assert.include(helpOutput, "init");
    assert.include(helpOutput, "projects");

    yield* runCliWith(["--version"]);
    const versionOutput = (yield* TestConsole.logLines).map(String).join("\n");
    assert.include(versionOutput, PAVRA.version);
  }).pipe(Effect.provide(Layer.merge(CliTestLayer, Layer.fresh(TestConsole.layer)))),
);
