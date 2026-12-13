# `@pavra/relay`

Lightweight standalone binary WebSocket relay for Pavra Noise sessions. Runs on Node 26 ESM using only Node built-ins and `ws@8.22.0`. The relay authenticates hosts via an in-band Ed25519 challenge-response (no `Authorization` header or static Bearer secrets sent to TLS-terminating proxies), forwards opaque binary ciphertexts without inspecting or decrypting payloads, and never logs keys or ciphertext.

## Protocol

### HTTP

- `GET /healthz` returns `200 OK` with plain-text body `ready` (`Cache-Control: no-store`, no secrets or host metadata).
- Non-`GET` requests to `/healthz` return `405 Method Not Allowed`; all other HTTP paths return `404 Not Found`.

### WebSocket Upgrades

WebSocket compression (`permessage-deflate`) is disabled on both host and client sockets.

- **Host:** `GET /v1/host/<id>`
  - `<id>` is exact 64-character lowercase hex (`sha256` of the host's Noise public key).
  - No `Authorization` header is required or accepted as authentication.
  - Authorized via synchronous `authorizeHost(id) => string | undefined`, returning the host's raw 32-byte Ed25519 public key as 64-character lowercase hex, or `undefined` if unregistered.
  - Unknown `<id>` returns `401 Unauthorized`; already-online `<id>` returns `409 Conflict`; host or pending-handshake capacity exhaustion returns `503 Service Unavailable`.
  - Unverified pending handshakes do not occupy the online host slot or `maxHosts` capacity and cannot block a legitimate host from coming online.
- **Client:** `GET /v1/connect/<id>`
  - Unchanged: requires no host credentials and never exposes host keys.
  - Rejects offline, pending-unverified, or unregistered `<id>` with `503 Service Unavailable`.

### Host Registration Handshake

Immediately after upgrading `GET /v1/host/<id>`, the relay performs a one-shot binary Ed25519 challenge-response before registering the host:

1. **Challenge (relay -> host):** 33-byte binary frame `[0x10][32-byte CSPRNG nonce]`.
2. **Proof (host -> relay):** 65-byte binary frame `[0x11][64-byte Ed25519 signature]`, signed with `crypto.sign(null, payload, privateKey)` over:
   ```js
   Buffer.concat([Buffer.from("pavra-registration-v1", "ascii"), Buffer.from(id, "hex"), nonce]);
   ```
   The relay re-queries `authorizeHost(id)`, imports the raw 32-byte Ed25519 public key, and verifies with `crypto.verify(null, payload, publicKey, signature)`.
3. **Ack (relay -> host):** 1-byte binary frame `[0x12]`, sent only after signature verification passes and the host is registered online. Other pending handshakes for the same `<id>` are closed immediately.

Invalid, forged, replayed, text, malformed, or timed-out proofs close the socket without registering the host. After `[0x12]`, the connection switches to the `1/2/3` multiplexing protocol (replaying `0x11` after registration closes the host with `1002`).

### Binary Framing (Post-Registration)

All host <-> relay messages after `[0x12]` are binary WebSocket frames with a 5-byte header:

```
[1 byte opcode][4 bytes uint32 big-endian non-zero channelId][payload]
```

| Opcode | Name    | Direction          | Payload                             |
| ------ | ------- | ------------------ | ----------------------------------- |
| `1`    | `OPEN`  | relay -> host only | empty (0 bytes)                     |
| `2`    | `DATA`  | bidirectional      | `1..65535` bytes (Noise ciphertext) |
| `3`    | `CLOSE` | bidirectional      | empty (0 bytes)                     |

All client <-> relay messages are binary WebSocket frames containing the raw `1..65535`-byte Noise ciphertext payload directly (no framing header, JSON, or handshake). Text frames, empty `DATA` frames, non-empty `OPEN`/`CLOSE` frames, `channelId === 0`, host-originated `OPEN`, and oversized frames (`> 65535` payload bytes) are rejected.

Channel IDs are allocated per host session as non-zero `uint32` values (`1..0xffffffff`), strictly isolated per host. Disconnecting a client sends `CLOSE(channelId)` to its host; disconnecting a host closes all attached client channels.

## Library API (`server.mjs`)

```js
import { createPavraRelay } from "./server.mjs";

const { server, close, disconnectHost, disconnectHosts, revalidateHosts } = createPavraRelay({
  authorizeHost(id) {
    // Return 64-char lowercase hex of the raw 32-byte Ed25519 public key,
    // or undefined if the host is not registered.
    return undefined;
  },
  // Optional resource limits (defaults shown):
  // maxHosts: 64,
  // maxClientsPerHost: 64,
  // maxTotalClients: 256,
  // maxPayloadBytes: 65535,
  // maxHostBufferedBytes: 2 * 1024 * 1024,
  // maxClientBufferedBytes: 512 * 1024,
  // heartbeatIntervalMs: 30_000,
  // handshakeTimeoutMs: 5_000,
  // maxPendingHandshakes: 64,
  // maxPendingHandshakesPerHost: 8,
  // closeTimeoutMs: 2_000,
  // httpHeadersTimeoutMs: 10_000,
  // httpRequestTimeoutMs: 10_000,
  // maxFragments: 128,
  // maxBufferedChunks: 1024,
});
```

- Returns synchronously with an un-listened `http.Server` (`server`) and an idempotent async `close()` that stops listening, clears timers, and closes all active and pending sockets.
- `disconnectHost(id, code?, reason?)` and `disconnectHosts(predicate, code?, reason?)` immediately tear down matching online hosts (with their attached clients) and matching pending handshakes.
- `revalidateHosts(code?, reason?)` re-checks `authorizeHost(id)` for every online host (disconnecting any revoked or key-changed host) and clears all pending handshakes.

## Standalone CLI (`cli.mjs`)

```sh
node cli.mjs --config /absolute/path/to/relay.json
```

Config format (no default path, no default credentials):

```json
{
  "port": 24931,
  "hosts": {
    "<64-char-lowercase-hex-host-id>": "<64-char-lowercase-hex-raw-32-byte-ed25519-public-key>"
  }
}
```

Security and lifecycle behavior:

- Requires an absolute `--config` path to a regular file owned by the current user with no group/world permissions (`0600` or `0400`) and rejects symbolic links (`lstat` + `O_NOFOLLOW`).
- Binds strictly to `127.0.0.1`. If the preferred port is occupied, picks another free loopback port without touching existing processes and prints a JSON line to `stdout`:
  `{"event":"listening","host":"127.0.0.1","port":24931,"url":"http://127.0.0.1:24931"}`
- `SIGHUP` safely reloads the config file: newly added hosts can connect, removed or key-rotated online hosts are disconnected immediately (along with their clients), all pending handshakes are cleared, and unchanged online hosts stay connected. Invalid or insecure configs fail safe without dropping active hosts.
- `SIGTERM` / `SIGINT` shuts down only this relay process cleanly.

## Tests

```sh
node --test server.test.mjs
```

## Limitations

- Binds `127.0.0.1` only; place behind a TLS-terminating reverse proxy or tunnel when exposing externally.
- `SIGHUP` reloads `hosts` authorization only and does not rebind the listening port.
- In-memory single-process routing only (no cross-process clustering).
- Backpressure enforcement closes stalled channels rather than dropping individual frames, so Noise nonce counters never desynchronize.
