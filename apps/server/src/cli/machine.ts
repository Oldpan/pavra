import * as HostProcess from "@t3tools/shared/HostProcess";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { expandHomePath } from "../os-jank.ts";
import {
  isPavraMachineAdminError,
  PAVRA_MACHINE_ADMIN_ERROR_MESSAGE,
  PavraMachineAdminError,
  type PavraMachineAdminInput,
  runPavraMachineAdmin,
} from "../pavra/machineAdmin.ts";

const encodePrettyJson = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));

const machineBaseDirFlag = Flag.String("base-dir").pipe(
  Flag.withAlias("home"),
  Flag.withDescription("Pavra data directory (defaults to PAVRA_HOME or ~/.pavra-next)."),
  Flag.optional,
);

const projectFlag = Flag.String("project").pipe(
  Flag.withDescription(
    "Authorized local project ID on this machine (coordinator or member). Repeat for multiple projects or pass '*' for all active projects.",
  ),
  Flag.atLeast(0),
);

const grantFlag = Flag.String("grant").pipe(
  Flag.withDescription("Path to the private owner-only member invitation JSON file."),
);

const resolveMachineHome = Effect.fn("machine.resolveMachineHome")(function* (
  explicitBaseDir: Option.Option<string>,
) {
  const envHome = yield* Config.String("PAVRA_HOME").pipe(Config.option);
  const raw =
    Option.isSome(explicitBaseDir) && explicitBaseDir.value.trim().length > 0
      ? explicitBaseDir.value.trim()
      : Option.getOrUndefined(envHome)?.trim();
  const { join, resolve } = yield* Path.Path;
  return raw && raw.length > 0
    ? resolve(yield* expandHomePath(raw))
    : join(yield* HostProcess.HomeDirectory, PAVRA.home);
});

const resolveRequiredPath = Effect.fn("machine.resolveRequiredPath")(function* (raw: string) {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return yield* new PavraMachineAdminError({ message: PAVRA_MACHINE_ADMIN_ERROR_MESSAGE });
  }
  const { resolve } = yield* Path.Path;
  return resolve(yield* expandHomePath(trimmed));
});

const runAdminAndPrint = Effect.fn("machine.runAdminAndPrint")(function* (
  input: PavraMachineAdminInput,
) {
  const summary = yield* Effect.try({
    try: () => runPavraMachineAdmin(input),
    catch: (error) =>
      isPavraMachineAdminError(error)
        ? error
        : new PavraMachineAdminError({ message: PAVRA_MACHINE_ADMIN_ERROR_MESSAGE }),
  });
  yield* Console.log(yield* encodePrettyJson(summary));
});

const showCommand = Command.make("show", {
  baseDir: machineBaseDirFlag,
}).pipe(
  Command.withDescription(
    "Show this machine's Pavra binding, public relay identity, project grants, and linked machines.",
  ),
  Command.withHandler(
    Effect.fn("machine.show")(function* (flags) {
      const home = yield* resolveMachineHome(flags.baseDir);
      yield* runAdminAndPrint({ action: "show", home });
    }),
  ),
);

const initCommand = Command.make("init", {
  baseDir: machineBaseDirFlag,
  role: Flag.Literals("role", ["coordinator", "member"]).pipe(
    Flag.withDescription("Machine role: coordinator (assistant host) or member (execution host)."),
  ),
  name: Flag.String("name").pipe(
    Flag.withDescription("Display name for this machine in the Pavra network."),
  ),
  relay: Flag.String("relay").pipe(
    Flag.withDescription("Reserved Pavra encrypted relay endpoint URL (e.g. wss://relay.example)."),
  ),
  project: projectFlag,
}).pipe(
  Command.withDescription(
    "Initialize a machine's Pavra network binding. Stop this Pavra host before editing its binding.",
  ),
  Command.withHandler(
    Effect.fn("machine.init")(function* (flags) {
      const home = yield* resolveMachineHome(flags.baseDir);
      yield* runAdminAndPrint({
        action: "init",
        home,
        role: flags.role,
        name: flags.name,
        relay: flags.relay,
        projects: flags.project,
      });
    }),
  ),
);

const inviteCommand = Command.make("invite", {
  baseDir: machineBaseDirFlag,
  grant: grantFlag,
}).pipe(
  Command.withDescription(
    "Write a private coordinator invitation file on a member machine. Stop this Pavra host before editing its binding.",
  ),
  Command.withHandler(
    Effect.fn("machine.invite")(function* (flags) {
      const home = yield* resolveMachineHome(flags.baseDir);
      const grant = yield* resolveRequiredPath(flags.grant);
      yield* runAdminAndPrint({ action: "invite", home, grant });
    }),
  ),
);

const linkCommand = Command.make("link", {
  baseDir: machineBaseDirFlag,
  grant: grantFlag,
}).pipe(
  Command.withDescription(
    "Link a member machine on the coordinator using its private invitation file. Stop this Pavra host before editing its binding.",
  ),
  Command.withHandler(
    Effect.fn("machine.link")(function* (flags) {
      const home = yield* resolveMachineHome(flags.baseDir);
      const grant = yield* resolveRequiredPath(flags.grant);
      yield* runAdminAndPrint({ action: "link", home, grant });
    }),
  ),
);

const projectsCommand = Command.make("projects", {
  baseDir: machineBaseDirFlag,
  project: projectFlag,
}).pipe(
  Command.withDescription(
    "Replace this machine's authorized project list (repeat --project, use '*' for all active projects, or omit to clear). Works on both coordinator and member hosts. Stop this Pavra host before editing its binding.",
  ),
  Command.withHandler(
    Effect.fn("machine.projects")(function* (flags) {
      const home = yield* resolveMachineHome(flags.baseDir);
      yield* runAdminAndPrint({ action: "projects", home, projects: flags.project });
    }),
  ),
);

const revokeCommand = Command.make("revoke", {
  baseDir: machineBaseDirFlag,
  machine: Flag.String("machine").pipe(
    Flag.withDescription("Member machine ID to unlink when running on the coordinator."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Revoke a member's coordinator authorization, or remove a linked member (--machine) on the coordinator. Stop this Pavra host before editing its binding.",
  ),
  Command.withHandler(
    Effect.fn("machine.revoke")(function* (flags) {
      const home = yield* resolveMachineHome(flags.baseDir);
      yield* runAdminAndPrint({
        action: "revoke",
        home,
        machine: Option.getOrUndefined(flags.machine),
      });
    }),
  ),
);

const pairingCommand = Command.make("pairing", {
  baseDir: machineBaseDirFlag,
  state: Argument.Literals("state", ["on", "off"]).pipe(
    Argument.withDescription(
      "Allow ('on') or deny ('off') automatic client pairing brokered by the coordinator.",
    ),
  ),
}).pipe(
  Command.withDescription(
    "Enable or disable coordinator-brokered client pairing on a member machine. Stop this Pavra host before editing its binding.",
  ),
  Command.withHandler(
    Effect.fn("machine.pairing")(function* (args) {
      const home = yield* resolveMachineHome(args.baseDir);
      yield* runAdminAndPrint({
        action: "pairing",
        home,
        allowClientPairing: args.state === "on",
      });
    }),
  ),
);

export const machineCommand = Command.make("machine").pipe(
  Command.withDescription("Manage Pavra machine identities, relay bindings, and project grants."),
  Command.withSubcommands([
    showCommand,
    initCommand,
    inviteCommand,
    linkCommand,
    projectsCommand,
    pairingCommand,
    revokeCommand,
  ]),
);
