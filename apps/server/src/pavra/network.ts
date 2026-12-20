// oxlint-disable effecttsgo/node-builtin-import -- Open the host's private key file without following links.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { parsePavraRelayUrl, pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Schema from "effect/Schema";

const secret = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const name = Schema.String.check(Schema.isPattern(/^[^\x00-\x1f\x7f]{1,64}$/));
const NetworkFile = Schema.Struct({
  version: Schema.Literal(1),
  name,
  role: Schema.Literals(["coordinator", "member"]),
  relayUrl: Schema.String,
  secretKey: secret,
  registrationKey: secret,
  projects: Schema.Array(Schema.String),
  // A member accepts only messages authenticated by its coordinator (task delivery and,
  // unless opted out via `pavra-client-pairing.json` / `pavra machine pairing off`,
  // coordinator-brokered client pairing). A relay credential has no authority to deliver
  // work or to access any T3 environment.
  coordinatorDigest: Schema.optionalKey(secret),
  members: Schema.Array(Schema.Struct({ name, origin: Schema.String, token: secret })),
});
const decodeNetwork = Schema.decodeUnknownSync(Schema.fromJsonString(NetworkFile), {
  errors: "first",
  onExcessProperty: "error",
});

// Stored separately from `pavra-network.json` so rolling back to an older Pavra server
// that rejects unknown keys in `pavra-network.json` continues to work cleanly.
export const PAVRA_CLIENT_PAIRING_POLICY_FILE = "pavra-client-pairing.json";
export const PAVRA_COORDINATOR_GRANTS_FILE = "pavra-coordinator-grants.json";

const ClientPairingPolicyFile = Schema.Struct({
  version: Schema.Literal(1),
  allowClientPairing: Schema.Boolean,
});
const decodeClientPairingPolicy = Schema.decodeUnknownSync(
  Schema.fromJsonString(ClientPairingPolicyFile),
  { errors: "first", onExcessProperty: "error" },
);

const CoordinatorGrantsMarkerFile = Schema.Struct({
  version: Schema.Literal(2),
  machineId: secret,
  projects: Schema.optionalKey(Schema.Array(Schema.String)),
});
const decodeCoordinatorGrantsMarker = Schema.decodeUnknownSync(
  Schema.fromJsonString(CoordinatorGrantsMarkerFile),
  { errors: "first", onExcessProperty: "error" },
);

export function normalizeCoordinatorGrantProjects(projects: readonly string[]): readonly string[] {
  return Array.from(new Set(projects)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function sameNormalizedCoordinatorProjects(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const a = normalizeCoordinatorGrantProjects(left);
  const b = normalizeCoordinatorGrantProjects(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function parseClientPairingPolicy(contents: string): boolean {
  return decodeClientPairingPolicy(contents).allowClientPairing;
}

function parseCoordinatorGrantsMarker(
  contents: string,
  expectedMachineId: string,
  expectedProjects: readonly string[],
): boolean {
  const marker = decodeCoordinatorGrantsMarker(contents);
  return (
    marker.version === 2 &&
    marker.machineId === expectedMachineId &&
    marker.projects !== undefined &&
    sameNormalizedCoordinatorProjects(marker.projects, expectedProjects)
  );
}

export function parseNetwork(
  contents: string,
  options?: {
    readonly allowClientPairing?: boolean | undefined;
    readonly coordinatorGrantsV2?: boolean | undefined;
  },
) {
  const config = decodeNetwork(contents);
  if (
    !config.name.trim() ||
    (config.role === "member" && config.members.length !== 0) ||
    (config.role === "coordinator" && config.coordinatorDigest !== undefined)
  ) {
    throw new TypeError("Invalid Pavra machine role.");
  }
  const secretKey = Uint8Array.from(Buffer.from(config.secretKey, "hex"));
  const publicKey = noisePublicKey(secretKey);
  const origin = pavraRelayOrigin(config.relayUrl, publicKey);
  const route = parsePavraRelayUrl(origin);
  if (!route) throw new TypeError("Missing Pavra route.");
  const id = pavraHostId(publicKey);
  const ids = new Set([id]);
  const names = new Set([config.name.trim().toLowerCase()]);
  const members = config.members.map((member) => {
    const endpoint = parsePavraRelayUrl(member.origin);
    if (!endpoint || endpoint.origin !== member.origin || endpoint.relayUrl !== route.relayUrl)
      throw new TypeError("Invalid member address.");
    const machineId = pavraHostId(endpoint.publicKey);
    const label = member.name.trim().toLowerCase();
    if (!label || ids.has(machineId) || names.has(label))
      throw new TypeError("Duplicate Pavra machine.");
    ids.add(machineId);
    names.add(label);
    return { ...member, id: machineId, endpoint };
  });
  // Both coordinator and member hosts enforce explicit local project grants for direct workers.
  // Legacy coordinator files without a matching sibling `pavra-coordinator-grants.json` stay
  // fail-closed (`projects: []`) until the owner explicitly runs `pavra machine projects`.
  const projects =
    config.role === "coordinator"
      ? options?.coordinatorGrantsV2 === true
        ? config.projects
        : []
      : config.projects;
  const allowClientPairing =
    config.role === "member" ? (options?.allowClientPairing ?? true) : false;
  return {
    ...config,
    projects,
    allowClientPairing,
    id,
    secretKey,
    members,
    origin,
    relayUrl: route.relayUrl,
  };
}
export type PavraNetwork = ReturnType<typeof parseNetwork>;

const isStrictPrivateRegularFile = (stat: NodeFS.Stats, maxBytes: number): boolean =>
  stat.isFile() &&
  stat.nlink === 1 &&
  stat.size <= maxBytes &&
  (process.getuid === undefined || ((stat.mode & 0o077) === 0 && stat.uid === process.getuid()));

/**
 * Reads `<secretsDir>/pavra-client-pairing.json` synchronously for offline CLI administration.
 * Absent file defaults to `true`; any unreadable, symlinked, insecure, or malformed file fails closed.
 */
export function readClientPairingPolicySync(secretsDir: string): boolean {
  const filePath = NodePath.join(secretsDir, PAVRA_CLIENT_PAIRING_POLICY_FILE);
  let fd: number;
  try {
    fd = NodeFS.openSync(
      filePath,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return true;
    throw cause;
  }
  try {
    const stat = NodeFS.fstatSync(fd);
    if (!isStrictPrivateRegularFile(stat, 4096)) {
      throw new TypeError("Insecure Pavra client pairing policy file.");
    }
    return parseClientPairingPolicy(NodeFS.readFileSync(fd, "utf8"));
  } finally {
    NodeFS.closeSync(fd);
  }
}

/**
 * Reads `<secretsDir>/pavra-coordinator-grants.json` synchronously for offline CLI administration.
 * Absent file defaults to `false` (fail-closed); any unreadable, symlinked, insecure, or malformed
 * file throws.
 */
export function readCoordinatorGrantsMarkerSync(
  secretsDir: string,
  expectedMachineId: string,
  expectedProjects: readonly string[],
): boolean {
  const filePath = NodePath.join(secretsDir, PAVRA_COORDINATOR_GRANTS_FILE);
  let fd: number;
  try {
    fd = NodeFS.openSync(
      filePath,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
    throw cause;
  }
  try {
    const stat = NodeFS.fstatSync(fd);
    if (!isStrictPrivateRegularFile(stat, 65536)) {
      throw new TypeError("Insecure Pavra coordinator grants marker file.");
    }
    return parseCoordinatorGrantsMarker(
      NodeFS.readFileSync(fd, "utf8"),
      expectedMachineId,
      expectedProjects,
    );
  } finally {
    NodeFS.closeSync(fd);
  }
}

async function readClientPairingPolicy(secretsDir: string): Promise<boolean> {
  const filePath = NodePath.join(secretsDir, PAVRA_CLIENT_PAIRING_POLICY_FILE);
  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(
      filePath,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return true;
    throw cause;
  }
  try {
    const stat = await handle.stat();
    if (!isStrictPrivateRegularFile(stat, 4096)) {
      throw new TypeError("Insecure Pavra client pairing policy file.");
    }
    return parseClientPairingPolicy(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
}

async function readCoordinatorGrantsMarker(
  secretsDir: string,
  expectedMachineId: string,
  expectedProjects: readonly string[],
): Promise<boolean> {
  const filePath = NodePath.join(secretsDir, PAVRA_COORDINATOR_GRANTS_FILE);
  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(
      filePath,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
    throw cause;
  }
  try {
    const stat = await handle.stat();
    if (!isStrictPrivateRegularFile(stat, 65536)) {
      throw new TypeError("Insecure Pavra coordinator grants marker file.");
    }
    return parseCoordinatorGrantsMarker(
      await handle.readFile("utf8"),
      expectedMachineId,
      expectedProjects,
    );
  } finally {
    await handle.close();
  }
}

// No fallback to an unbound personal assistant if a configured network file is unreadable.
// Never attach the Schema error to logs. It can include key material.
export async function readNetwork(stateDir: string): Promise<PavraNetwork | null> {
  const directory = NodePath.join(stateDir, "secrets");
  try {
    const info = await NodeFSP.lstat(directory);
    if (!info.isDirectory()) throw new TypeError();
    const handle = await NodeFSP.open(
      NodePath.join(directory, "pavra-network.json"),
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    let rawNetwork: string;
    try {
      const stat = await handle.stat();
      if (!isStrictPrivateRegularFile(stat, 65536)) {
        throw new TypeError();
      }
      rawNetwork = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
    const rawConfig = decodeNetwork(rawNetwork);
    const parsed = parseNetwork(rawNetwork);
    if (parsed.role === "coordinator") {
      const coordinatorGrantsV2 = await readCoordinatorGrantsMarker(
        directory,
        parsed.id,
        rawConfig.projects,
      );
      return coordinatorGrantsV2 ? parseNetwork(rawNetwork, { coordinatorGrantsV2: true }) : parsed;
    }
    const allowClientPairing = await readClientPairingPolicy(directory);
    return allowClientPairing === parsed.allowClientPairing
      ? parsed
      : parseNetwork(rawNetwork, { allowClientPairing });
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return null;
    // oxlint-disable-next-line preserve-caught-error -- A failed schema includes the private key.
    throw new Error(
      "Invalid Pavra machine binding. Check the private network file and its permissions.",
    );
  }
}
