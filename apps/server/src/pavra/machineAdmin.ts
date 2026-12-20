// oxlint-disable effecttsgo/node-builtin-import -- Standalone, offline administration of an explicitly named Pavra profile.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { checkPavraDirectory, checkPavraProfile } from "@t3tools/shared/pavraProfile";
import * as Schema from "effect/Schema";
import {
  normalizeCoordinatorGrantProjects,
  parseNetwork,
  PAVRA_CLIENT_PAIRING_POLICY_FILE,
  PAVRA_COORDINATOR_GRANTS_FILE,
  readClientPairingPolicySync,
  readCoordinatorGrantsMarkerSync,
  type PavraNetwork,
} from "./network.ts";
import { registrationPublicKey } from "./registration.ts";

const PAVRA_MACHINE_ADMIN_ACTIONS = [
  "init",
  "show",
  "invite",
  "link",
  "revoke",
  "projects",
  "pairing",
] as const;

export type PavraMachineAdminAction = (typeof PAVRA_MACHINE_ADMIN_ACTIONS)[number];

export const isPavraMachineAdminAction = (value: string): value is PavraMachineAdminAction =>
  (PAVRA_MACHINE_ADMIN_ACTIONS as ReadonlyArray<string>).includes(value);

export const PAVRA_MACHINE_ADMIN_ERROR_MESSAGE =
  "Pavra could not apply that machine configuration. Verify the role, relay address, unique names, private grant and profile permissions. Existing identities cannot be overwritten.";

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
  readonly allowClientPairing?: boolean | undefined;
}

export interface PavraMachineSummary {
  readonly name: string;
  readonly role: "coordinator" | "member";
  readonly id: string;
  readonly origin: string;
  readonly registrationPublicKey: string;
  readonly projects: ReadonlyArray<string>;
  readonly allowClientPairing?: boolean | undefined;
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

const writeCoordinatorGrantsMarkerSync = (
  secretsDir: string,
  machineId: string,
  projects: readonly string[],
): void => {
  const markerFile = NodePath.join(secretsDir, PAVRA_COORDINATOR_GRANTS_FILE);
  try {
    const stat = NodeFS.lstatSync(markerFile);
    if (stat.isDirectory()) {
      throw new Error("Invalid coordinator grants marker path.");
    }
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }
  const temp = `${markerFile}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    writePrivateFile(temp, {
      version: 2,
      machineId,
      projects: normalizeCoordinatorGrantProjects(projects),
    });
    NodeFS.renameSync(temp, markerFile);
  } finally {
    NodeFS.rmSync(temp, { force: true });
  }
};

const summarizeNetwork = (config: PavraNetwork): PavraMachineSummary => ({
  name: config.name,
  role: config.role,
  id: config.id,
  origin: config.origin,
  registrationPublicKey: registrationPublicKey(config.registrationKey),
  projects: config.projects,
  ...(config.role === "member" ? { allowClientPairing: config.allowClientPairing } : {}),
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
      if (!input.name || !input.relay || !input.role) {
        throw new Error("Missing required init options.");
      }
      const projects = input.projects ? [...input.projects] : [];
      const fresh = {
        version: 1,
        name: input.name,
        role: input.role,
        relayUrl: input.relay,
        secretKey: randomHex32(),
        registrationKey: randomHex32(),
        projects,
        members: [],
      };
      const initialized = parseNetwork(JSON.stringify(fresh));
      NodeFS.mkdirSync(dir, { mode: 0o700, recursive: true });
      writePrivateFile(file, fresh);
      if (initialized.role === "coordinator" && projects.length > 0) {
        writeCoordinatorGrantsMarkerSync(dir, initialized.id, projects);
      }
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
    const rawConfig = parseNetwork(original, { coordinatorGrantsV2: true });
    const allowClientPairing =
      rawConfig.role === "member" ? readClientPairingPolicySync(dir) : false;
    const coordinatorGrantsV2 =
      rawConfig.role === "coordinator"
        ? readCoordinatorGrantsMarkerSync(dir, rawConfig.id, rawConfig.projects)
        : false;
    const config = parseNetwork(original, { allowClientPairing, coordinatorGrantsV2 });
    if (input.action === "init" || input.action === "show") {
      return summarizeNetwork(config);
    }

    // Pairing policy lives in its own sibling private file so `pavra-network.json`
    // stays unchanged and rollback-compatible with older Pavra releases.
    if (
      input.action === "pairing" &&
      config.role === "member" &&
      typeof input.allowClientPairing === "boolean"
    ) {
      const policyFile = NodePath.join(dir, PAVRA_CLIENT_PAIRING_POLICY_FILE);
      if (input.allowClientPairing) {
        try {
          const stat = NodeFS.lstatSync(policyFile);
          if (stat.isDirectory()) {
            throw new Error("Invalid client pairing policy path.");
          }
          NodeFS.unlinkSync(policyFile);
        } catch (error) {
          if (!isEnoent(error)) throw error;
        }
      } else {
        const temp = `${policyFile}.${NodeCrypto.randomUUID()}.tmp`;
        try {
          writePrivateFile(temp, { version: 1, allowClientPairing: false });
          NodeFS.renameSync(temp, policyFile);
        } finally {
          NodeFS.rmSync(temp, { force: true });
        }
      }
      const nextAllow = readClientPairingPolicySync(dir);
      return summarizeNetwork(parseNetwork(original, { allowClientPairing: nextAllow }));
    }

    const next = JSON.parse(original) as Record<string, unknown>;
    if (input.action === "projects") {
      next.projects = input.projects ? [...input.projects] : [];
    } else if (
      input.action === "invite" &&
      config.role === "member" &&
      input.grant &&
      NodePath.isAbsolute(input.grant)
    ) {
      // The transport of this file must already be authenticated. It authorizes task delivery
      // and, unless `pavra machine pairing off` is set on this member, coordinator-brokered
      // client pairing. A new invitation supersedes the previous coordinator.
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

    const nextCoordinatorGrantsV2 =
      config.role === "coordinator" ? input.action === "projects" || coordinatorGrantsV2 : false;
    const validated = parseNetwork(JSON.stringify(next), {
      allowClientPairing,
      coordinatorGrantsV2: nextCoordinatorGrantsV2,
    });
    const temp = `${file}.${NodeCrypto.randomUUID()}.tmp`;
    try {
      writePrivateFile(temp, next);
      NodeFS.renameSync(temp, file);
    } finally {
      NodeFS.rmSync(temp, { force: true });
    }
    if (config.role === "coordinator" && input.action === "projects") {
      writeCoordinatorGrantsMarkerSync(dir, validated.id, validated.projects);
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
