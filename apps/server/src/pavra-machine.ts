// oxlint-disable effecttsgo/node-builtin-import -- Standalone, offline administration of an explicitly named Pavra profile.
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  isPavraMachineAdminAction,
  isPavraMachineAdminError,
  PAVRA_MACHINE_ADMIN_ERROR_MESSAGE,
  runPavraMachineAdmin,
} from "./pavra/machineAdmin.ts";

const args = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    home: { type: "string" },
    name: { type: "string" },
    role: { type: "string" },
    relay: { type: "string" },
    project: { type: "string", multiple: true },
    grant: { type: "string" },
    machine: { type: "string" },
  },
});
const [action] = args.positionals;
const options = args.values;
const usage =
  "Use pavra-machine init|show|invite|link|revoke|projects --home /absolute/pavra-profile. Stop this Pavra host before editing its binding.";
if (
  !action ||
  args.positionals.length !== 1 ||
  !isPavraMachineAdminAction(action) ||
  !options.home ||
  !NodePath.isAbsolute(options.home)
) {
  throw new Error(usage);
}

try {
  const summary = runPavraMachineAdmin({
    action,
    home: options.home,
    name: options.name,
    role: options.role,
    relay: options.relay,
    projects: options.project,
    grant: options.grant,
    machine: options.machine,
  });
  process.stdout.write(JSON.stringify(summary) + "\n");
} catch (error) {
  // A schema failure may carry raw input, including private keys.
  const message = isPavraMachineAdminError(error)
    ? error.message
    : PAVRA_MACHINE_ADMIN_ERROR_MESSAGE;
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
