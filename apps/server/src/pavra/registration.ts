// oxlint-disable effecttsgo/node-builtin-import -- Raw Ed25519 registration never sends the private seed to the TLS endpoint.
import * as NodeCrypto from "node:crypto";

export function registrationKey(seed: string) {
  if (!/^[a-f0-9]{64}$/.test(seed)) throw new TypeError("Expected an Ed25519 seed.");
  return NodeCrypto.createPrivateKey({
    key: Buffer.from("302e020100300506032b657004220420" + seed, "hex"),
    type: "pkcs8",
    format: "der",
  });
}

export function registrationPublicKey(seed: string) {
  const { x } = NodeCrypto.createPublicKey(registrationKey(seed)).export({ format: "jwk" });
  if (!x) throw new TypeError("Invalid registration key.");
  return Buffer.from(x, "base64url").toString("hex");
}

export function signChallenge(key: NodeCrypto.KeyObject, id: string, frame: Uint8Array) {
  if (frame.length !== 33 || frame[0] !== 16 || !/^[a-f0-9]{64}$/.test(id))
    throw new TypeError("Invalid Pavra challenge.");
  const data = Buffer.concat([
    Buffer.from("pavra-registration-v1", "ascii"),
    Buffer.from(id, "hex"),
    frame.subarray(1),
  ]);
  return Buffer.concat([Buffer.from([17]), NodeCrypto.sign(null, data, key)]);
}
