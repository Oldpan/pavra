// oxlint-disable effecttsgo/node-builtin-import -- Standalone, offline administration of an explicitly named Pavra profile.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { checkPavraDirectory, checkPavraProfile } from "@t3tools/shared/pavraProfile";
import * as Schema from "effect/Schema";
import { parseNetwork } from "./pavra/network.ts";
import { registrationPublicKey } from "./pavra/registration.ts";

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
if (!action || args.positionals.length !== 1 || !options.home || !NodePath.isAbsolute(options.home))
  throw new Error(usage);
const home = NodePath.resolve(options.home);
const dir = NodePath.join(home, "userdata", "secrets");
const file = NodePath.join(dir, "pavra-network.json");
const random = () => NodeCrypto.randomBytes(32).toString("hex");
const grantSchema = Schema.Struct({
  name: Schema.String,
  origin: Schema.String,
  token: Schema.String,
});
const decodeGrant = Schema.decodeUnknownSync(Schema.fromJsonString(grantSchema));
const raw = (path: string) => {
  const fd = NodeFS.openSync(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const info = NodeFS.fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > 65536 ||
      (process.getuid !== undefined && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
    )
      throw new Error("Insecure file.");
    return NodeFS.readFileSync(fd, "utf8");
  } finally {
    NodeFS.closeSync(fd);
  }
};
function privateFile(path: string, value: unknown) {
  const contents = JSON.stringify(value) + "\n";
  if (Buffer.byteLength(contents) > 65536) throw new Error("File too large.");
  NodeFS.writeFileSync(path, contents, { mode: 0o600, flag: "wx", flush: true });
}
function change() {
  checkPavraProfile(home, action === "init");
  checkPavraDirectory(dir);
  if (action === "init") {
    if (options.role !== "member" && options.project?.length) throw new Error(usage);
    if (!options.name || !options.relay || !options.role) throw new Error(usage);
    const fresh = {
      version: 1,
      name: options.name,
      role: options.role,
      relayUrl: options.relay,
      secretKey: random(),
      registrationKey: random(),
      projects: options.project ?? [],
      members: [],
    };
    parseNetwork(JSON.stringify(fresh));
    NodeFS.mkdirSync(dir, { mode: 0o700, recursive: true });
    privateFile(file, fresh);
  }
  const original = raw(file);
  const config = parseNetwork(original);
  if (action === "init" || action === "show") return config;
  const next = JSON.parse(original);
  if (action === "projects" && config.role === "member") {
    next.projects = options.project ?? [];
  } else if (
    action === "invite" &&
    config.role === "member" &&
    options.grant &&
    NodePath.isAbsolute(options.grant)
  ) {
    // The transport of this file must already be authenticated. It authorizes task delivery,
    // not an environment login. A new invitation supersedes the previous coordinator.
    const token = random();
    next.coordinatorDigest = NodeCrypto.createHash("sha256").update(token).digest("hex");
    checkPavraDirectory(NodePath.dirname(options.grant));
    privateFile(options.grant, { name: config.name, origin: config.origin, token });
  } else if (
    action === "link" &&
    config.role === "coordinator" &&
    options.grant &&
    NodePath.isAbsolute(options.grant)
  ) {
    const grant = decodeGrant(raw(options.grant));
    next.members = [
      ...config.members
        .filter((m) => m.origin !== grant.origin)
        .map(({ name, origin, token }) => ({ name, origin, token })),
      grant,
    ];
  } else if (action === "revoke" && config.role === "member") {
    delete next.coordinatorDigest;
  } else if (
    action === "revoke" &&
    config.role === "coordinator" &&
    options.machine &&
    config.members.some((m) => m.id === options.machine)
  ) {
    next.members = config.members
      .filter((m) => m.id !== options.machine)
      .map(({ name, origin, token }) => ({ name, origin, token }));
  } else throw new Error(usage);
  const validated = parseNetwork(JSON.stringify(next));
  const temp = file + "." + NodeCrypto.randomUUID() + ".tmp";
  try {
    privateFile(temp, next);
    NodeFS.renameSync(temp, file);
  } finally {
    NodeFS.rmSync(temp, { force: true });
  }
  return validated;
}
try {
  const config = change();
  process.stdout.write(
    JSON.stringify({
      name: config.name,
      role: config.role,
      id: config.id,
      origin: config.origin,
      registrationPublicKey: registrationPublicKey(config.registrationKey),
      projects: config.projects,
      linked:
        config.role === "member"
          ? !!config.coordinatorDigest
          : config.members.map(({ name, id }) => ({ name, id })),
    }) + "\n",
  );
} catch {
  // A schema failure may carry raw input, including private keys.
  process.stderr.write(
    "Pavra could not apply that machine configuration. Only members accept project grants. Verify the role, relay address, unique names, private grant and profile permissions. Existing identities cannot be overwritten.\n",
  );
  process.exitCode = 1;
}
