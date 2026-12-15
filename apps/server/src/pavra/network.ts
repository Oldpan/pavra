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
  // A member accepts only messages authenticated by its coordinator. A relay credential
  // has no authority to deliver work or to access any T3 environment.
  coordinatorDigest: Schema.optionalKey(secret),
  members: Schema.Array(Schema.Struct({ name, origin: Schema.String, token: secret })),
});
const decodeNetwork = Schema.decodeUnknownSync(Schema.fromJsonString(NetworkFile), {
  errors: "first",
  onExcessProperty: "error",
});

export function parseNetwork(contents: string) {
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
  // Older profiles could name local projects on a coordinator. Such entries
  // confer no authority on the personal assistant, even after a host upgrade.
  const projects = config.role === "member" ? config.projects : [];
  return { ...config, projects, id, secretKey, members, origin, relayUrl: route.relayUrl };
}
export type PavraNetwork = ReturnType<typeof parseNetwork>;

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
    try {
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size > 65536 ||
        (process.getuid !== undefined &&
          ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))
      ) {
        throw new TypeError();
      }
      return parseNetwork(await handle.readFile("utf8"));
    } finally {
      await handle.close();
    }
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return null;
    // oxlint-disable-next-line preserve-caught-error -- A failed schema includes the private key.
    throw new Error(
      "Invalid Pavra machine binding. Check the private network file and its permissions.",
    );
  }
}
