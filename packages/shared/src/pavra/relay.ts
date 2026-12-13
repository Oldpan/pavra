import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import * as Schema from "effect/Schema";
import type { PavraCipher } from "./noise/index.ts";

// T3 normalizes saved environment addresses to origins. Encode both the pinned host key and
// relay address there, with a non-resolving suffix. Only the outer WS dials a real hostname.
const suffix = ".pavra.invalid";
const utf8 = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function invalid(): never {
  throw new TypeError("Invalid Pavra relay address or frame.");
}

function relayEndpoint(input: string): URL {
  const url = new URL(input);
  if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol === "http:") url.protocol = "ws:";
  if (
    (url.protocol !== "wss:" &&
      !(url.protocol === "ws:" && url.hostname === "127.0.0.1" && url.port)) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.hostname.endsWith(".") ||
    url.hostname.endsWith(".invalid") ||
    !url.hostname
  )
    invalid();
  return url;
}

export function pavraHostId(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) invalid();
  return bytesToHex(sha256(publicKey));
}

export function pavraRelayOrigin(relayUrl: string, publicKey: Uint8Array): string {
  const relay = relayEndpoint(relayUrl);
  if (publicKey.length !== 32) invalid();
  const key = bytesToHex(publicKey);
  const endpoint = bytesToHex(utf8.encode((relay.protocol === "ws:" ? "0" : "1") + relay.host));
  const labels = endpoint.match(/.{1,60}/g);
  const host = key.slice(0, 32) + "." + key.slice(32) + "." + labels?.join(".") + suffix;
  if (host.length > 253) invalid();
  return "https://" + host;
}

export function parsePavraRelayUrl(input: string | URL) {
  const url = typeof input === "string" ? new URL(input) : input;
  const hostname = url.hostname.toLowerCase();
  if (!hostname.replace(/\.+$/, "").endsWith(suffix)) return null;
  if (
    !hostname.endsWith(suffix) ||
    url.username ||
    url.password ||
    url.port ||
    (url.protocol !== "https:" && url.protocol !== "wss:") ||
    hostname.length > 253
  )
    invalid();
  const labels = hostname.slice(0, -suffix.length).split(".");
  if (labels.length < 3 || labels.some((label) => !/^[a-f0-9]{2,60}$/.test(label))) invalid();
  const publicKey = hexToBytes(labels.slice(0, 2).join(""));
  const endpoint = decoder.decode(hexToBytes(labels.slice(2).join("")));
  const relay = relayEndpoint((endpoint[0] === "1" ? "wss://" : "ws://") + endpoint.slice(1));
  const relayUrl = relay.origin;
  const origin = pavraRelayOrigin(relayUrl, publicKey);
  if (origin !== "https://" + hostname) invalid();
  return {
    origin,
    publicKey,
    relayUrl,
    connectUrl: relayUrl + "/v1/connect/" + pavraHostId(publicKey),
    path: url.pathname + url.search,
  };
}

export const PAVRA_MAX_BODY = 32 * 1024 * 1024;
const CHUNK_SIZE = 60 * 1024;
const MAX_CONTROL = 64 * 1024;
const headers = Schema.Record(Schema.String, Schema.String);
const size = Schema.Number.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 0, maximum: PAVRA_MAX_BODY }),
);
const Control = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("http"),
    method: Schema.String,
    path: Schema.String,
    headers,
    size,
  }),
  Schema.Struct({ type: Schema.Literal("response"), status: Schema.Number, headers, size }),
  Schema.Struct({
    type: Schema.Literal("ws"),
    path: Schema.String,
    protocols: Schema.Array(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("ready"), protocol: Schema.String }),
  Schema.Struct({ type: Schema.Literal("close"), code: Schema.Number, reason: Schema.String }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
  Schema.Struct({ type: Schema.Literal("peer"), token: Schema.String, body: Schema.String }),
  Schema.Struct({ type: Schema.Literal("peerResult"), body: Schema.String }),
]);
const fromControl = Schema.decodeUnknownSync(Schema.fromJsonString(Control));
const toControl = Schema.encodeSync(Schema.fromJsonString(Control));
export type PavraPacket =
  | typeof Control.Type
  | { readonly type: "binary"; readonly data: Uint8Array }
  | { readonly type: "text"; readonly data: string };

// Each encrypted record carries its kind and a final flag. All intermediate records must be
// full length. This bounds allocation count and prevents mixing two messages on one channel.
export function createPavraCodec(
  cipher: PavraCipher,
  receiveLimit: () => number = () => PAVRA_MAX_BODY,
) {
  let received = 0;
  const parts: Uint8Array[] = [];
  let incomingKind: number | undefined;
  function* encode(packet: PavraPacket): Iterable<Uint8Array> {
    const kind = packet.type === "binary" ? 1 : packet.type === "text" ? 2 : 0;
    const payload =
      packet.type === "binary"
        ? packet.data
        : utf8.encode(packet.type === "text" ? packet.data : toControl(packet));
    if (payload.length > (kind === 0 ? MAX_CONTROL : PAVRA_MAX_BODY)) invalid();
    let offset = 0;
    do {
      const data = payload.subarray(offset, offset + CHUNK_SIZE);
      offset += data.length;
      const chunk = new Uint8Array(1 + data.length);
      chunk[0] = kind | (offset === payload.length ? 128 : 0);
      chunk.set(data, 1);
      yield cipher.seal(chunk);
    } while (offset < payload.length);
  }
  function push(encrypted: Uint8Array): PavraPacket | null {
    try {
      const record = cipher.open(encrypted);
      const flag = record[0];
      if (flag === undefined) invalid();
      const kind = flag & 127;
      const final = (flag & 128) !== 0;
      const data = record.subarray(1);
      if (
        kind > 2 ||
        (incomingKind !== undefined && kind !== incomingKind) ||
        data.length > CHUNK_SIZE ||
        (!final && data.length !== CHUNK_SIZE) ||
        (data.length === 0 && received !== 0)
      )
        invalid();
      received += data.length;
      if (received > Math.min(receiveLimit(), kind === 0 ? MAX_CONTROL : PAVRA_MAX_BODY)) invalid();
      incomingKind = kind;
      if (!final) {
        parts.push(data);
        return null;
      }
      let payload = data;
      if (parts.length > 0) {
        payload = new Uint8Array(received);
        let offset = 0;
        for (const part of parts) {
          payload.set(part, offset);
          offset += part.length;
        }
        payload.set(data, offset);
      }
      parts.length = 0;
      received = 0;
      incomingKind = undefined;
      if (kind === 1) return { type: "binary", data: payload };
      const text = decoder.decode(payload);
      return kind === 2 ? { type: "text", data: text } : fromControl(text);
    } catch (cause) {
      parts.length = 0;
      cipher.destroy();
      throw cause;
    }
  }
  return { encode, push };
}
