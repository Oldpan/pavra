// oxlint-disable effecttsgo/node-builtin-import -- Standalone, offline administration of an explicitly named Pavra profile.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { checkPavraDirectory, checkPavraProfile } from "@t3tools/shared/pavraProfile";
import * as Schema from "effect/Schema";
import { parseNetwork, type PavraNetwork } from "./network.ts";
import { registrationPublicKey } from "./registration.ts";

const PAVRA_MACHINE_ADMIN_ACTIONS = [
  "init",
  "show",
  "invite",
  "link",
  "revoke",
  "projects",
] as const;

export type PavraMachineAdminAction = (typeof PAVRA_MACHINE_ADMIN_ACTIONS)[number];

export const isPavraMachineAdminAction = (value: string): value is PavraMachineAdminAction =>
  (PAVRA_MACHINE_ADMIN_ACTIONS as ReadonlyArray<string>).includes(value);

export const PAVRA_MACHINE_ADMIN_ERROR_MESSAGE =
  "Pavra could not apply that machine configuration. Only members accept project grants. Verify the role, relay address, unique names, private grant and profile permissions. Existing identities cannot be overwritten.";

const PAVRA_MACHINE_NOT_BOUND_MESSAGE =
  "No Pavra machine binding found in this profile. Run `pavra machine init` to bind this machine.";

export class PavraMachineAdminError extends Schema.TaggedError<PavraMachineAdminError>()(
  "PavraMachineAdminError",
  { message: Schema.String },
) {}

export const isPavraMachineAdminError = Schema.is(PavraMachineAdminError);

export interface PavraMachineAdminInput {
  readonly action: PavraMachineAdminAction;
  readonly home: string;
  readonly name?: string | undefined;
  readonly role?: string | undefined;
  readonly relay?: string | undefined;
  readonly projects?: ReadonlyArray<string> | undefined;
  readonly grant?: string | undefined;
  readonly machine?: string | undefined;
}

export interface PavraMachineSummary {
  readonly name: string;
  readonly role: "coordinator" | "member";
  readonly id: string;
  readonly origin: string;
  readonly registrationPublicKey: string;
  readonly projects: ReadonlyArray<string>;
  readonly linked: boolean | ReadonlyArray<{ readonly name: string; readonly id: string }>;
}

const randomHex32 = () => NodeCrypto.randomBytes(32).toString("hex");

const grantSchema = Schema.Struct({
  name: Schema.String,
  origin: Schema.String,
  token: Schema.String,
});
const decodeGrant = Schema.decodeUnknownSync(Schema.fromJsonString(grantSchema));

const isEnoent = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

const readPrivateFile = (filePath: string): string => {
  const fd = NodeFS.openSync(
    filePath,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const info = NodeFS.fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > 65536 ||
      (process.getuid !== undefined && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
    ) {
      throw new Error("Insecure file.");
    }
    return NodeFS.readFileSync(fd, "utf8");
  } finally {
    NodeFS.closeSync(fd);
  }
};

const writePrivateFile = (filePath: string, value: unknown): void => {
  const contents = JSON.stringify(value) + "\n";
  if (Buffer.byteLength(contents) > 65536) throw new Error("File too large.");
  NodeFS.writeFileSync(filePath, contents, { mode: 0o600, flag: "wx", flush: true });
};

const summarizeNetwork = (config: PavraNetwork): PavraMachineSummary => ({
  name: config.name,
  role: config.role,
  id: config.id,
  origin: config.origin,
  registrationPublicKey: registrationPublicKey(config.registrationKey),
  projects: config.projects,
  linked:
    config.role === "member"
      ? Boolean(config.coordinatorDigest)
      : config.members.map(({ name, id }) => ({ name, id })),
});

export function runPavraMachineAdmin(input: PavraMachineAdminInput): PavraMachineSummary {
  try {
    if (!input.home || !NodePath.isAbsolute(input.home)) {
      throw new Error("Profile path must be absolute.");
    }
    const home = NodePath.resolve(input.home);
    const dir = NodePath.join(home, "userdata", "secrets");
    const file = NodePath.join(dir, "pavra-network.json");

    checkPavraProfile(home, input.action === "init");
    checkPavraDirectory(dir);

    if (input.action === "init") {
      if (input.role !== "member" && input.projects && input.projects.length > 0) {
        throw new Error("Only members accept project grants.");
      }
      if (!input.name || !input.relay || !input.role) {
        throw new Error("Missing required init options.");
      }
      const fresh = {
        version: 1,
        name: input.name,
        role: input.role,
        relayUrl: input.relay,
        secretKey: randomHex32(),
        registrationKey: randomHex32(),
        projects: input.projects ? [...input.projects] : [],
        members: [],
      };
      parseNetwork(JSON.stringify(fresh));
      NodeFS.mkdirSync(dir, { mode: 0o700, recursive: true });
      writePrivateFile(file, fresh);
    }

    let original: string;
    try {
      original = readPrivateFile(file);
    } catch (error) {
      if (input.action === "show" && isEnoent(error)) {
        throw new PavraMachineAdminError({ message: PAVRA_MACHINE_NOT_BOUND_MESSAGE });
      }
      throw error;
    }
    const config = parseNetwork(original);
    if (input.action === "init" || input.action === "show") {
      return summarizeNetwork(config);
    }

    const next = JSON.parse(original) as Record<string, unknown>;
    if (input.action === "projects" && config.role === "member") {
      next.projects = input.projects ? [...input.projects] : [];
    } else if (
      input.action === "invite" &&
      config.role === "member" &&
      input.grant &&
      NodePath.isAbsolute(input.grant)
    ) {
      // The transport of this file must already be authenticated. It authorizes task delivery,
      // not an environment login. A new invitation supersedes the previous coordinator.
      const token = randomHex32();
      next.coordinatorDigest = NodeCrypto.createHash("sha256").update(token).digest("hex");
      checkPavraDirectory(NodePath.dirname(input.grant));
      writePrivateFile(input.grant, { name: config.name, origin: config.origin, token });
    } else if (
      input.action === "link" &&
      config.role === "coordinator" &&
      input.grant &&
      NodePath.isAbsolute(input.grant)
    ) {
      const grant = decodeGrant(readPrivateFile(input.grant));
      next.members = [
        ...config.members
          .filter((member) => member.origin !== grant.origin)
          .map(({ name, origin, token }) => ({ name, origin, token })),
        grant,
      ];
    } else if (input.action === "revoke" && config.role === "member") {
      if (input.machine !== undefined) {
        throw new Error("Member revoke does not accept --machine.");
      }
      delete next.coordinatorDigest;
    } else if (
      input.action === "revoke" &&
      config.role === "coordinator" &&
      input.machine &&
      config.members.some((member) => member.id === input.machine)
    ) {
      next.members = config.members
        .filter((member) => member.id !== input.machine)
        .map(({ name, origin, token }) => ({ name, origin, token }));
    } else {
      throw new Error("Unsupported machine action or role.");
    }

    const validated = parseNetwork(JSON.stringify(next));
    const temp = `${file}.${NodeCrypto.randomUUID()}.tmp`;
    try {
      writePrivateFile(temp, next);
      NodeFS.renameSync(temp, file);
    } finally {
      NodeFS.rmSync(temp, { force: true });
    }
    return summarizeNetwork(validated);
  } catch (error) {
    if (isPavraMachineAdminError(error)) {
      throw error;
    }
    // A schema failure may carry raw input, including private keys.
    throw new PavraMachineAdminError({ message: PAVRA_MACHINE_ADMIN_ERROR_MESSAGE });
  }
}
