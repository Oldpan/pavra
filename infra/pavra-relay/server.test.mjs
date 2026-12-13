import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import { WebSocket } from "ws";
import {
  FRAME_HEADER_BYTES,
  MAX_DATA_PAYLOAD_BYTES,
  OPCODE_CLOSE,
  OPCODE_DATA,
  OPCODE_OPEN,
  OPCODE_REGISTER_CHALLENGE,
  OPCODE_REGISTER_OK,
  OPCODE_REGISTER_PROOF,
  REGISTER_CHALLENGE_BYTES,
  REGISTER_DOMAIN_SEPARATOR,
  REGISTER_NONCE_BYTES,
  REGISTER_OK_BYTES,
  REGISTER_PROOF_BYTES,
  REGISTER_SIGNATURE_BYTES,
  createPavraRelay,
} from "./server.mjs";

// Socket and process events resolve the waiters. This deadline only rejects a stuck
// operation or reaps a test child. It must not keep an otherwise finished test alive.
const deadline = (expire, ms) => setTimeout(expire, ms).unref();

const CLI_PATH = NodePath.join(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "cli.mjs");

function makeHex64(seed) {
  return NodeCrypto.createHash("sha256").update(seed, "utf8").digest("hex");
}

function makeKeyPair() {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPublicKey = spki.subarray(spki.length - 32);
  NodeAssert.equal(rawPublicKey.length, 32);
  return {
    publicKeyHex: rawPublicKey.toString("hex"),
    privateKey,
  };
}

function makeHostIdentity(seed) {
  return {
    id: makeHex64(seed),
    ...makeKeyPair(),
  };
}

function buildRegistrationPayload(hostId, nonce, domain = REGISTER_DOMAIN_SEPARATOR) {
  return Buffer.concat([Buffer.from(domain, "ascii"), Buffer.from(hostId, "hex"), nonce]);
}

function signRegistration(hostId, nonce, privateKey, domain = REGISTER_DOMAIN_SEPARATOR) {
  const signature = NodeCrypto.sign(
    null,
    buildRegistrationPayload(hostId, nonce, domain),
    privateKey,
  );
  NodeAssert.equal(signature.length, REGISTER_SIGNATURE_BYTES);
  return signature;
}

function encodeProof(signature, opcode = OPCODE_REGISTER_PROOF) {
  const frame = Buffer.allocUnsafe(1 + signature.length);
  frame[0] = opcode;
  signature.copy(frame, 1);
  return frame;
}

function encodeFrame(opcode, channelId, payload = Buffer.alloc(0)) {
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length);
  frame[0] = opcode;
  frame.writeUInt32BE(channelId, 1);
  if (payload.length > 0) {
    payload.copy(frame, FRAME_HEADER_BYTES);
  }
  return frame;
}

function decodeFrame(buffer) {
  NodeAssert.ok(Buffer.isBuffer(buffer), "expected Buffer frame");
  NodeAssert.ok(buffer.length >= FRAME_HEADER_BYTES, `short frame: ${buffer.length}`);
  return {
    opcode: buffer[0],
    channelId: buffer.readUInt32BE(1),
    payload: buffer.subarray(FRAME_HEADER_BYTES),
  };
}

function httpRequest({ port, method = "GET", reqPath = "/", headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function createMessageQueue(ws) {
  const messages = [];
  const waiters = [];
  let closedInfo = null;
  const closeWaiters = [];

  ws.on("message", (data, isBinary) => {
    const item = {
      data: Buffer.isBuffer(data) ? data : Buffer.from(data),
      isBinary,
    };
    if (waiters.length > 0) {
      const { resolve, timer } = waiters.shift();
      clearTimeout(timer);
      resolve(item);
    } else {
      messages.push(item);
    }
  });

  ws.on("close", (code, reason) => {
    closedInfo = { code, reason: reason.toString("utf8") };
    while (waiters.length > 0) {
      const { reject, timer } = waiters.shift();
      clearTimeout(timer);
      reject(new Error(`WebSocket closed before message (code=${code})`));
    }
    while (closeWaiters.length > 0) {
      const { resolve, timer } = closeWaiters.shift();
      clearTimeout(timer);
      resolve(closedInfo);
    }
  });

  ws.on("error", () => {});

  return {
    ws,
    nextMessage(timeoutMs = 3_000) {
      if (messages.length > 0) {
        return Promise.resolve(messages.shift());
      }
      if (closedInfo !== null) {
        return Promise.reject(new Error(`WebSocket already closed (code=${closedInfo.code})`));
      }
      return new Promise((resolve, reject) => {
        const timer = deadline(() => {
          const idx = waiters.findIndex((w) => w.resolve === resolve);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for WebSocket message (${timeoutMs}ms)`));
        }, timeoutMs);
        waiters.push({ resolve, reject, timer });
      });
    },
    waitClose(timeoutMs = 3_000) {
      if (closedInfo !== null) {
        return Promise.resolve(closedInfo);
      }
      return new Promise((resolve, reject) => {
        const timer = deadline(() => {
          const idx = closeWaiters.findIndex((w) => w.resolve === resolve);
          if (idx !== -1) closeWaiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for WebSocket close (${timeoutMs}ms)`));
        }, timeoutMs);
        closeWaiters.push({ resolve, timer });
      });
    },
    get bufferedMessages() {
      return messages.length;
    },
    get closed() {
      return closedInfo;
    },
  };
}

function openWs(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    const queue = createMessageQueue(ws);
    let upgradeResponse = null;

    ws.once("upgrade", (res) => {
      upgradeResponse = res;
    });

    ws.once("open", () => {
      resolve({ ws, queue, upgradeResponse });
    });

    ws.once("unexpected-response", (_req, res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const err = new Error(`Unexpected HTTP response ${res.statusCode}`);
        err.statusCode = res.statusCode;
        err.headers = res.headers;
        err.body = Buffer.concat(chunks).toString("utf8");
        reject(err);
      });
    });

    ws.once("error", (err) => {
      reject(err);
    });
  });
}

async function openPendingHost(baseWs, hostId, wsOptions = {}) {
  const conn = await openWs(`${baseWs}/v1/host/${hostId}`, wsOptions);
  const challenge = await conn.queue.nextMessage();
  NodeAssert.equal(challenge.isBinary, true, "challenge must be binary");
  NodeAssert.equal(
    challenge.data.length,
    REGISTER_CHALLENGE_BYTES,
    `expected ${REGISTER_CHALLENGE_BYTES}-byte challenge`,
  );
  NodeAssert.equal(challenge.data[0], OPCODE_REGISTER_CHALLENGE);
  const nonce = Buffer.from(challenge.data.subarray(1));
  NodeAssert.equal(nonce.length, REGISTER_NONCE_BYTES);
  return { ...conn, nonce };
}

async function registerHost(baseWs, host, wsOptions = {}) {
  const pending = await openPendingHost(baseWs, host.id, wsOptions);
  const signature = signRegistration(host.id, pending.nonce, host.privateKey);
  const proof = encodeProof(signature);
  NodeAssert.equal(proof.length, REGISTER_PROOF_BYTES);
  pending.ws.send(proof, { binary: true });

  const ack = await pending.queue.nextMessage();
  NodeAssert.equal(ack.isBinary, true, "registration ack must be binary");
  NodeAssert.equal(ack.data.length, REGISTER_OK_BYTES);
  NodeAssert.equal(ack.data[0], OPCODE_REGISTER_OK);

  return { ...pending, signature };
}

async function expectWsRejected(url, options, expectedStatus) {
  await NodeAssert.rejects(
    () => openWs(url, options),
    (err) => {
      if (expectedStatus !== undefined) {
        NodeAssert.equal(
          err.statusCode,
          expectedStatus,
          `expected HTTP ${expectedStatus}, got ${err.statusCode} (${err.message})`,
        );
      } else {
        NodeAssert.ok(
          typeof err.statusCode === "number",
          `expected HTTP rejection, got ${err.message}`,
        );
      }
      return true;
    },
  );
}

async function startRelay(t, options) {
  const relay = createPavraRelay(options);
  NodeAssert.equal(relay.server.listening, false, "server must start un-listened");
  await new Promise((resolve, reject) => {
    relay.server.once("error", reject);
    relay.server.listen(0, "127.0.0.1", () => {
      relay.server.off("error", reject);
      resolve();
    });
  });
  const addr = relay.server.address();
  NodeAssert.ok(addr && typeof addr === "object");
  const port = addr.port;
  t.after(async () => {
    await relay.close();
  });
  return {
    relay,
    port,
    baseHttp: `http://127.0.0.1:${port}`,
    baseWs: `ws://127.0.0.1:${port}`,
  };
}

function makeTempDir(t) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pavra-relay-test-"));
  t.after(() => {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writePrivateConfig(filePath, config, mode = 0o600) {
  NodeFS.writeFileSync(filePath, JSON.stringify(config, null, 2), { mode });
  NodeFS.chmodSync(filePath, mode);
}

function spawnCli(t, args, envHome) {
  const child = NodeChildProcess.spawn(process.execPath, [CLI_PATH, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      HOME: envHome,
      TMPDIR: NodeOS.tmpdir(),
      PATH: process.env.PATH || "/usr/bin:/bin",
      CI: "1",
      VP_TELEMETRY_DISABLED: "1",
      DO_NOT_TRACK: "1",
    },
  });

  const stdoutLines = [];
  const stderrLines = [];
  const stdoutWaiters = [];
  const stderrWaiters = [];
  let stdoutBuf = "";
  let stderrBuf = "";
  let exitInfo = null;
  const exitWaiters = [];

  function flushLines(chunk, isStdout) {
    if (isStdout) {
      stdoutBuf += chunk.toString("utf8");
      const parts = stdoutBuf.split("\n");
      stdoutBuf = parts.pop();
      for (const line of parts) {
        if (!line) continue;
        if (stdoutWaiters.length > 0) {
          const { resolve, timer } = stdoutWaiters.shift();
          clearTimeout(timer);
          resolve(line);
        } else {
          stdoutLines.push(line);
        }
      }
    } else {
      stderrBuf += chunk.toString("utf8");
      const parts = stderrBuf.split("\n");
      stderrBuf = parts.pop();
      for (const line of parts) {
        if (!line) continue;
        if (stderrWaiters.length > 0) {
          const { resolve, timer } = stderrWaiters.shift();
          clearTimeout(timer);
          resolve(line);
        } else {
          stderrLines.push(line);
        }
      }
    }
  }

  child.stdout.on("data", (chunk) => flushLines(chunk, true));
  child.stderr.on("data", (chunk) => flushLines(chunk, false));

  child.on("exit", (code, signal) => {
    exitInfo = { code, signal };
    while (exitWaiters.length > 0) {
      const { resolve, timer } = exitWaiters.shift();
      clearTimeout(timer);
      resolve(exitInfo);
    }
  });

  t.after(async () => {
    if (exitInfo === null && !child.killed) {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = deadline(() => {
          try {
            child.kill("SIGKILL");
          } catch {}
          resolve();
        }, 2_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  });

  return {
    child,
    nextStdoutLine(timeoutMs = 3_000) {
      if (stdoutLines.length > 0) return Promise.resolve(stdoutLines.shift());
      return new Promise((resolve, reject) => {
        const timer = deadline(() => {
          reject(new Error(`Timed out waiting for CLI stdout (${timeoutMs}ms)`));
        }, timeoutMs);
        stdoutWaiters.push({ resolve, reject, timer });
      });
    },
    nextStderrLine(timeoutMs = 3_000) {
      if (stderrLines.length > 0) return Promise.resolve(stderrLines.shift());
      return new Promise((resolve, reject) => {
        const timer = deadline(() => {
          reject(new Error(`Timed out waiting for CLI stderr (${timeoutMs}ms)`));
        }, timeoutMs);
        stderrWaiters.push({ resolve, reject, timer });
      });
    },
    waitExit(timeoutMs = 3_000) {
      if (exitInfo !== null) return Promise.resolve(exitInfo);
      return new Promise((resolve, reject) => {
        const timer = deadline(() => {
          reject(new Error(`Timed out waiting for CLI exit (${timeoutMs}ms)`));
        }, timeoutMs);
        exitWaiters.push({ resolve, timer });
      });
    },
    get allStderr() {
      return [...stderrLines, stderrBuf].filter(Boolean).join("\n");
    },
  };
}

NodeTest.describe("pavra-relay server", () => {
  NodeTest.it(
    "serves GET /healthz with non-secret ready and rejects other HTTP requests",
    async (t) => {
      const host = makeHostIdentity("host-http");
      const { port } = await startRelay(t, {
        authorizeHost: (id) => (id === host.id ? host.publicKeyHex : undefined),
      });

      const health = await httpRequest({ port, method: "GET", reqPath: "/healthz" });
      NodeAssert.equal(health.statusCode, 200);
      NodeAssert.equal(health.body, "ready");
      NodeAssert.equal(health.headers["cache-control"], "no-store");
      NodeAssert.equal(health.body.includes(host.id), false);
      NodeAssert.equal(health.body.includes(host.publicKeyHex), false);

      NodeAssert.equal(
        (await httpRequest({ port, method: "POST", reqPath: "/healthz" })).statusCode,
        405,
      );
      NodeAssert.equal(
        (await httpRequest({ port, method: "HEAD", reqPath: "/healthz" })).statusCode,
        405,
      );

      for (const badPath of [
        "/",
        "/healthz?x=1",
        "/healthz/",
        `/v1/host/${host.id}`,
        `/v1/connect/${host.id}`,
        "/metrics",
      ]) {
        const res = await httpRequest({ port, method: "GET", reqPath: badPath });
        NodeAssert.equal(res.statusCode, 404, `expected 404 for ${badPath}`);
      }
    },
  );

  NodeTest.it(
    "enforces Ed25519 challenge-response, rejects forgery/replay/static Bearer fallback, and supports clean reconnect",
    async (t) => {
      const host = makeHostIdentity("host-auth");
      const sharedKeyHost = {
        id: makeHex64("host-shared-key"),
        publicKeyHex: host.publicKeyHex,
        privateKey: host.privateKey,
      };
      const imposter = makeKeyPair();
      const unknownId = makeHex64("host-unknown");
      const keys = new Map([
        [host.id, host.publicKeyHex],
        [sharedKeyHost.id, sharedKeyHost.publicKeyHex],
      ]);

      const { baseWs } = await startRelay(t, {
        authorizeHost: (id) => keys.get(id),
      });

      // Exact routes only; unknown host returns 401 without Authorization requirement
      await expectWsRejected(`${baseWs}/v1/host/${host.id.toUpperCase()}`, {}, 404);
      await expectWsRejected(`${baseWs}/v1/host/${host.id}?x=1`, {}, 404);
      await expectWsRejected(`${baseWs}/v1/host/${host.id}/`, {}, 404);
      await expectWsRejected(`${baseWs}/v1/host/${unknownId}`, {}, 401);
      await expectWsRejected(
        `${baseWs}/v1/host/${unknownId}`,
        { headers: { Authorization: `Bearer ${host.publicKeyHex}` } },
        401,
      );
      await expectWsRejected(`${baseWs}/v1/connect/${host.id}`, {}, 503);
      await expectWsRejected(`${baseWs}/v1/connect/${unknownId}`, {}, 503);
      await expectWsRejected(`${baseWs}/v1/connect/${host.id}?foo=1`, {}, 404);

      // No static Bearer fallback: sending Authorization + skipping proof must fail
      const staticAttempt = await openPendingHost(baseWs, host.id, {
        headers: { Authorization: `Bearer ${host.publicKeyHex}` },
      });
      staticAttempt.ws.send(encodeFrame(OPCODE_DATA, 1, Buffer.from([1, 2, 3])), { binary: true });
      NodeAssert.equal((await staticAttempt.queue.waitClose()).code, 1002);
      await expectWsRejected(`${baseWs}/v1/connect/${host.id}`, {}, 503);

      // Forged and malformed proofs must all be rejected without registering the host
      const forgedCases = [
        {
          name: "wrong private key",
          send: (p) =>
            p.ws.send(encodeProof(signRegistration(host.id, p.nonce, imposter.privateKey)), {
              binary: true,
            }),
          expectedCode: 1008,
        },
        {
          name: "wrong domain separator",
          send: (p) =>
            p.ws.send(
              encodeProof(
                signRegistration(host.id, p.nonce, host.privateKey, "pavra-registration-v2"),
              ),
              { binary: true },
            ),
          expectedCode: 1008,
        },
        {
          name: "wrong host id signed",
          send: (p) =>
            p.ws.send(encodeProof(signRegistration(sharedKeyHost.id, p.nonce, host.privateKey)), {
              binary: true,
            }),
          expectedCode: 1008,
        },
        {
          name: "tampered nonce signed",
          send: (p) => {
            const wrongNonce = Buffer.from(p.nonce);
            wrongNonce[0] ^= 0x01;
            p.ws.send(encodeProof(signRegistration(host.id, wrongNonce, host.privateKey)), {
              binary: true,
            });
          },
          expectedCode: 1008,
        },
        {
          name: "flipped bit in signature",
          send: (p) => {
            const sig = Buffer.from(signRegistration(host.id, p.nonce, host.privateKey));
            sig[sig.length - 1] ^= 0x80;
            p.ws.send(encodeProof(sig), { binary: true });
          },
          expectedCode: 1008,
        },
        {
          name: "wrong opcode with 65 bytes",
          send: (p) =>
            p.ws.send(
              encodeProof(
                signRegistration(host.id, p.nonce, host.privateKey),
                OPCODE_REGISTER_CHALLENGE,
              ),
              { binary: true },
            ),
          expectedCode: 1002,
        },
        {
          name: "truncated 64-byte proof",
          send: (p) =>
            p.ws.send(
              encodeProof(signRegistration(host.id, p.nonce, host.privateKey).subarray(0, 63)),
              {
                binary: true,
              },
            ),
          expectedCode: 1002,
        },
        {
          name: "extra trailing byte in 66-byte proof",
          send: (p) =>
            p.ws.send(
              Buffer.concat([
                encodeProof(signRegistration(host.id, p.nonce, host.privateKey)),
                Buffer.from([0x00]),
              ]),
              { binary: true },
            ),
          expectedCode: 1002,
        },
        {
          name: "text frame during handshake",
          send: (p) => p.ws.send("proof-text", { binary: false }),
          expectedCode: 1003,
        },
      ];

      for (const tc of forgedCases) {
        const pending = await openPendingHost(baseWs, host.id);
        tc.send(pending);
        const closed = await pending.queue.waitClose();
        NodeAssert.equal(closed.code, tc.expectedCode, tc.name);
        await expectWsRejected(`${baseWs}/v1/connect/${host.id}`, {}, 503);
      }

      // Valid registration succeeds without Authorization header
      const host1 = await registerHost(baseWs, host);
      t.after(() => host1.ws.terminate());

      // Duplicate online host gets 409; unknown host still gets 401
      await expectWsRejected(`${baseWs}/v1/host/${host.id}`, {}, 409);
      await expectWsRejected(`${baseWs}/v1/host/${unknownId}`, {}, 401);

      // Same-connection replay of [0x11][sig] after [0x12] is rejected with 1002
      host1.ws.send(encodeProof(host1.signature), { binary: true });
      NodeAssert.equal((await host1.queue.waitClose()).code, 1002);

      // Cross-connection replay of previous signature against a fresh challenge fails
      const replayAttempt = await openPendingHost(baseWs, host.id);
      NodeAssert.equal(
        replayAttempt.nonce.equals(host1.nonce),
        false,
        "challenge nonce must be fresh",
      );
      replayAttempt.ws.send(encodeProof(host1.signature), { binary: true });
      NodeAssert.equal((await replayAttempt.queue.waitClose()).code, 1008);
      await expectWsRejected(`${baseWs}/v1/connect/${host.id}`, {}, 503);

      // Cross-host replay against another hostId sharing the same Ed25519 key fails
      const crossHostAttempt = await openPendingHost(baseWs, sharedKeyHost.id);
      crossHostAttempt.ws.send(
        encodeProof(signRegistration(host.id, crossHostAttempt.nonce, host.privateKey)),
        { binary: true },
      );
      NodeAssert.equal((await crossHostAttempt.queue.waitClose()).code, 1008);

      // Clean close and abrupt terminate both release hostId immediately for fresh reconnect
      const host2 = await registerHost(baseWs, host);
      host2.ws.close(1000);
      await host2.queue.waitClose();

      const host3 = await registerHost(baseWs, host);
      host3.ws.terminate();
      await host3.queue.waitClose();

      const host4 = await registerHost(baseWs, host);
      t.after(() => host4.ws.terminate());
      NodeAssert.equal(host4.ws.readyState, WebSocket.OPEN);
    },
  );

  NodeTest.it("rejects non-hex64, truthy, and throwing authorizeHost returns safely", async (t) => {
    const host = makeHostIdentity("host-bad-auth");
    let mode = "promise";

    const { baseWs } = await startRelay(t, {
      authorizeHost: () => {
        if (mode === "promise") return Promise.resolve(host.publicKeyHex);
        if (mode === "boolean") return true;
        if (mode === "uppercase") return host.publicKeyHex.toUpperCase();
        if (mode === "short") return host.publicKeyHex.slice(0, 62);
        throw new Error(`secret-leak-${host.publicKeyHex}`);
      },
    });

    for (const nextMode of ["promise", "boolean", "uppercase", "short"]) {
      mode = nextMode;
      await expectWsRejected(`${baseWs}/v1/host/${host.id}`, {}, 401);
    }

    mode = "throw";
    await NodeAssert.rejects(
      () => openWs(`${baseWs}/v1/host/${host.id}`),
      (err) => {
        NodeAssert.equal(err.statusCode, 500);
        NodeAssert.equal(err.body.includes(host.publicKeyHex), false);
        NodeAssert.equal(err.body.includes("secret-leak"), false);
        return true;
      },
    );
  });

  NodeTest.it(
    "enforces handshake timeout, concurrency limits, collision resolution, and never lets unverified handshakes block online registration",
    async (t) => {
      const hostA = makeHostIdentity("host-pending-A");
      const hostB = makeHostIdentity("host-pending-B");
      const hostC = makeHostIdentity("host-pending-C");
      const keys = new Map([
        [hostA.id, hostA.publicKeyHex],
        [hostB.id, hostB.publicKeyHex],
        [hostC.id, hostC.publicKeyHex],
      ]);

      const { baseWs } = await startRelay(t, {
        authorizeHost: (id) => keys.get(id),
        maxHosts: 2,
        handshakeTimeoutMs: 180,
        maxPendingHandshakesPerHost: 2,
        maxPendingHandshakes: 3,
        closeTimeoutMs: 250,
      });

      // 1) Handshake timeout closes silent pending connection with 1008
      const silent = await openPendingHost(baseWs, hostA.id);
      NodeAssert.equal((await silent.queue.waitClose(2_000)).code, 1008);

      // 2) Per-host and global pending caps enforce 503 and free immediately on close
      const pA1 = await openPendingHost(baseWs, hostA.id);
      const pA2 = await openPendingHost(baseWs, hostA.id);
      await expectWsRejected(`${baseWs}/v1/host/${hostA.id}`, {}, 503);

      const pB1 = await openPendingHost(baseWs, hostB.id);
      await expectWsRejected(`${baseWs}/v1/host/${hostC.id}`, {}, 503);

      pA1.ws.terminate();
      pA2.ws.terminate();
      pB1.ws.terminate();
      await Promise.all([pA1.queue.waitClose(), pA2.queue.waitClose(), pB1.queue.waitClose()]);

      // 3) Unverified attacker handshake does NOT occupy hostA's online slot or block legitimate hostA
      const attacker = await openPendingHost(baseWs, hostA.id);
      await expectWsRejected(`${baseWs}/v1/connect/${hostA.id}`, {}, 503);

      const legitA = await registerHost(baseWs, hostA);
      t.after(() => legitA.ws.terminate());

      // Attacker's pending handshake is immediately closed once legitA registers
      NodeAssert.equal((await attacker.queue.waitClose()).code, 1008);

      const clientA = await openWs(`${baseWs}/v1/connect/${hostA.id}`);
      t.after(() => clientA.ws.terminate());
      NodeAssert.equal(decodeFrame((await legitA.queue.nextMessage()).data).opcode, OPCODE_OPEN);

      // 4) Handshake collision race: two legitimate handshakes for hostB; first wins, second closes without [0x12]
      const race1 = await openPendingHost(baseWs, hostB.id);
      const race2 = await openPendingHost(baseWs, hostB.id);
      NodeAssert.equal(race1.nonce.equals(race2.nonce), false);

      race1.ws.send(encodeProof(signRegistration(hostB.id, race1.nonce, hostB.privateKey)), {
        binary: true,
      });
      const race1Ack = await race1.queue.nextMessage();
      NodeAssert.equal(race1Ack.data.length, REGISTER_OK_BYTES);
      NodeAssert.equal(race1Ack.data[0], OPCODE_REGISTER_OK);
      t.after(() => race1.ws.terminate());

      race2.ws.send(encodeProof(signRegistration(hostB.id, race2.nonce, hostB.privateKey)), {
        binary: true,
      });
      const race2Close = await race2.queue.waitClose();
      NodeAssert.equal(race2Close.code, 1008);
      NodeAssert.equal(
        race2.queue.bufferedMessages,
        0,
        "losing handshake must never receive [0x12]",
      );

      // 5) Pending handshake for hostC does NOT occupy maxHosts=2 slot before verification
      race1.ws.close(1000);
      await race1.queue.waitClose();

      const stalledC = await openPendingHost(baseWs, hostC.id);
      const winnerB = await registerHost(baseWs, hostB);
      t.after(() => winnerB.ws.terminate());

      // Now hosts.size === maxHosts (2); stalledC submitting valid proof is rejected with 1013
      stalledC.ws.send(encodeProof(signRegistration(hostC.id, stalledC.nonce, hostC.privateKey)), {
        binary: true,
      });
      const stalledClose = await stalledC.queue.waitClose();
      NodeAssert.equal(stalledClose.code, 1013);
      NodeAssert.equal(stalledC.queue.bufferedMessages, 0);
    },
  );

  NodeTest.it(
    "re-checks public keys at proof time and cleans up online + pending hosts on revalidateHosts/disconnect",
    async (t) => {
      const hostKeep = makeHostIdentity("host-reval-keep");
      const hostRevoke = makeHostIdentity("host-reval-revoke");
      const hostRotate = makeHostIdentity("host-reval-rotate");
      const hostRotateNew = makeKeyPair();
      const hostPendingKeep = makeHostIdentity("host-reval-pending-keep");
      const hostThrow = makeHostIdentity("host-reval-throw");

      const keys = new Map([
        [hostKeep.id, hostKeep.publicKeyHex],
        [hostRevoke.id, hostRevoke.publicKeyHex],
        [hostRotate.id, hostRotate.publicKeyHex],
        [hostPendingKeep.id, hostPendingKeep.publicKeyHex],
        [hostThrow.id, hostThrow.publicKeyHex],
      ]);
      let throwForHostThrow = false;

      const { relay, baseWs } = await startRelay(t, {
        authorizeHost: (id) => {
          if (id === hostThrow.id && throwForHostThrow) {
            throw new Error("boom-secret");
          }
          return keys.get(id);
        },
      });

      // Mid-handshake revocation without calling revalidateHosts -> rejected at proof time
      const pendingRevokedProof = await openPendingHost(baseWs, hostRevoke.id);
      keys.delete(hostRevoke.id);
      pendingRevokedProof.ws.send(
        encodeProof(
          signRegistration(hostRevoke.id, pendingRevokedProof.nonce, hostRevoke.privateKey),
        ),
        { binary: true },
      );
      NodeAssert.equal((await pendingRevokedProof.queue.waitClose()).code, 1008);
      keys.set(hostRevoke.id, hostRevoke.publicKeyHex);

      // Mid-handshake key rotation without calling revalidateHosts -> both old and new keys rejected for stale challenge
      const pendingRotatedOld = await openPendingHost(baseWs, hostRotate.id);
      const pendingRotatedNew = await openPendingHost(baseWs, hostRotate.id);
      keys.set(hostRotate.id, hostRotateNew.publicKeyHex);

      pendingRotatedOld.ws.send(
        encodeProof(
          signRegistration(hostRotate.id, pendingRotatedOld.nonce, hostRotate.privateKey),
        ),
        { binary: true },
      );
      pendingRotatedNew.ws.send(
        encodeProof(
          signRegistration(hostRotate.id, pendingRotatedNew.nonce, hostRotateNew.privateKey),
        ),
        { binary: true },
      );
      NodeAssert.equal((await pendingRotatedOld.queue.waitClose()).code, 1008);
      NodeAssert.equal((await pendingRotatedNew.queue.waitClose()).code, 1008);
      keys.set(hostRotate.id, hostRotate.publicKeyHex);

      // Mid-handshake throwing authorizeHost -> closed with 1011, no leak
      const pendingThrow = await openPendingHost(baseWs, hostThrow.id);
      throwForHostThrow = true;
      pendingThrow.ws.send(
        encodeProof(signRegistration(hostThrow.id, pendingThrow.nonce, hostThrow.privateKey)),
        { binary: true },
      );
      const throwClose = await pendingThrow.queue.waitClose();
      NodeAssert.equal(throwClose.code, 1011);
      NodeAssert.equal(throwClose.reason.includes("boom-secret"), false);
      throwForHostThrow = false;

      // Online + pending state before revalidateHosts()
      const onlineKeep = await registerHost(baseWs, hostKeep);
      const clientKeep = await openWs(`${baseWs}/v1/connect/${hostKeep.id}`);
      const openKeep = decodeFrame((await onlineKeep.queue.nextMessage()).data);

      const onlineRevoke = await registerHost(baseWs, hostRevoke);
      const clientRevoke = await openWs(`${baseWs}/v1/connect/${hostRevoke.id}`);
      await onlineRevoke.queue.nextMessage();

      const onlineRotate = await registerHost(baseWs, hostRotate);
      const clientRotate = await openWs(`${baseWs}/v1/connect/${hostRotate.id}`);
      await onlineRotate.queue.nextMessage();

      const pendingKeep = await openPendingHost(baseWs, hostPendingKeep.id);
      t.after(() => {
        onlineKeep.ws.terminate();
        clientKeep.ws.terminate();
      });

      // Mutate keys and call revalidateHosts()
      keys.delete(hostRevoke.id);
      keys.set(hostRotate.id, hostRotateNew.publicKeyHex);
      const disconnected = relay.revalidateHosts();
      NodeAssert.equal(disconnected, 2);

      const [revokeClose, rotateClose, pendingKeepClose] = await Promise.all([
        onlineRevoke.queue.waitClose(),
        onlineRotate.queue.waitClose(),
        pendingKeep.queue.waitClose(),
        clientRevoke.queue.waitClose(),
        clientRotate.queue.waitClose(),
      ]);
      NodeAssert.equal(revokeClose.code, 1008);
      NodeAssert.equal(rotateClose.code, 1008);
      NodeAssert.equal(pendingKeepClose.code, 1013);

      // Unchanged hostKeep + clientKeep stay alive
      const payload = Buffer.from([0xca, 0xfe]);
      clientKeep.ws.send(payload, { binary: true });
      const recvKeep = decodeFrame((await onlineKeep.queue.nextMessage()).data);
      NodeAssert.equal(recvKeep.channelId, openKeep.channelId);
      NodeAssert.deepEqual(recvKeep.payload, payload);

      // disconnectHost also tears down pending handshakes for that hostId
      const pendingToDisconnect = await openPendingHost(baseWs, hostPendingKeep.id);
      NodeAssert.equal(relay.disconnectHost(hostPendingKeep.id), false);
      NodeAssert.equal((await pendingToDisconnect.queue.waitClose()).code, 1008);
    },
  );

  NodeTest.it(
    "multiplexes multiple clients over one host socket with strict identity and channel isolation",
    async (t) => {
      const hostA = makeHostIdentity("host-A");
      const hostB = makeHostIdentity("host-B");
      const keys = new Map([
        [hostA.id, hostA.publicKeyHex],
        [hostB.id, hostB.publicKeyHex],
      ]);

      const { baseWs } = await startRelay(t, {
        authorizeHost: (id) => keys.get(id),
      });

      const connA = await registerHost(baseWs, hostA);
      const connB = await registerHost(baseWs, hostB);
      t.after(() => {
        connA.ws.terminate();
        connB.ws.terminate();
      });

      const clientA1 = await openWs(`${baseWs}/v1/connect/${hostA.id}`);
      const openA1 = decodeFrame((await connA.queue.nextMessage()).data);
      NodeAssert.equal(openA1.opcode, OPCODE_OPEN);
      NodeAssert.ok(openA1.channelId > 0);
      NodeAssert.equal(openA1.payload.length, 0);
      NodeAssert.equal(
        JSON.stringify(clientA1.upgradeResponse.headers).includes(hostA.publicKeyHex),
        false,
      );

      const clientA2 = await openWs(`${baseWs}/v1/connect/${hostA.id}`);
      const openA2 = decodeFrame((await connA.queue.nextMessage()).data);
      NodeAssert.equal(openA2.opcode, OPCODE_OPEN);
      NodeAssert.notEqual(openA2.channelId, openA1.channelId);

      const clientB1 = await openWs(`${baseWs}/v1/connect/${hostB.id}`);
      const openB1 = decodeFrame((await connB.queue.nextMessage()).data);
      NodeAssert.equal(openB1.opcode, OPCODE_OPEN);
      NodeAssert.equal(
        openB1.channelId,
        openA1.channelId,
        "each host owns its own channelId space",
      );

      t.after(() => {
        clientA1.ws.terminate();
        clientA2.ws.terminate();
        clientB1.ws.terminate();
      });

      // Bidirectional binary forwarding including NUL / non-UTF8 bytes + cross-host isolation
      const payloadA1 = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x01, 0x42, 0x99]);
      const payloadA2 = NodeCrypto.randomBytes(257);
      const payloadB1 = NodeCrypto.randomBytes(129);
      clientA1.ws.send(payloadA1, { binary: true });
      clientA2.ws.send(payloadA2, { binary: true });
      clientB1.ws.send(payloadB1, { binary: true });

      const recvA1 = decodeFrame((await connA.queue.nextMessage()).data);
      const recvA2 = decodeFrame((await connA.queue.nextMessage()).data);
      const byChA = new Map([
        [recvA1.channelId, recvA1],
        [recvA2.channelId, recvA2],
      ]);
      NodeAssert.deepEqual(byChA.get(openA1.channelId).payload, payloadA1);
      NodeAssert.deepEqual(byChA.get(openA2.channelId).payload, payloadA2);
      NodeAssert.deepEqual(decodeFrame((await connB.queue.nextMessage()).data).payload, payloadB1);

      const replyA1 = NodeCrypto.randomBytes(64);
      const replyA2 = NodeCrypto.randomBytes(65);
      const replyB1 = NodeCrypto.randomBytes(66);
      connA.ws.send(encodeFrame(OPCODE_DATA, openA1.channelId, replyA1), { binary: true });
      connA.ws.send(encodeFrame(OPCODE_DATA, openA2.channelId, replyA2), { binary: true });
      connB.ws.send(encodeFrame(OPCODE_DATA, openA2.channelId, Buffer.from([1, 2, 3])), {
        binary: true,
      });
      connB.ws.send(encodeFrame(OPCODE_DATA, openB1.channelId, replyB1), { binary: true });

      NodeAssert.deepEqual((await clientA1.queue.nextMessage()).data, replyA1);
      NodeAssert.deepEqual((await clientA2.queue.nextMessage()).data, replyA2);
      NodeAssert.deepEqual((await clientB1.queue.nextMessage()).data, replyB1);
      NodeAssert.equal(clientA2.queue.bufferedMessages, 0);

      // Host-initiated CLOSE does not echo; client-initiated CLOSE sends 5-byte CLOSE
      connA.ws.send(encodeFrame(OPCODE_CLOSE, openA1.channelId), { binary: true });
      NodeAssert.equal((await clientA1.queue.waitClose()).code, 1000);

      clientA2.ws.close(1000);
      const closeFrameA2 = decodeFrame((await connA.queue.nextMessage()).data);
      NodeAssert.equal(closeFrameA2.opcode, OPCODE_CLOSE);
      NodeAssert.equal(closeFrameA2.channelId, openA2.channelId);
      NodeAssert.equal(closeFrameA2.payload.length, 0);
      NodeAssert.equal(connA.queue.bufferedMessages, 0);

      // Rapid connect -> send DATA -> close preserves OPEN -> DATA -> CLOSE order
      const burstPayload = NodeCrypto.randomBytes(19);
      const clientA3 = await openWs(`${baseWs}/v1/connect/${hostA.id}`);
      clientA3.ws.send(burstPayload, { binary: true });
      clientA3.ws.close(1000);
      const f1 = decodeFrame((await connA.queue.nextMessage()).data);
      const f2 = decodeFrame((await connA.queue.nextMessage()).data);
      const f3 = decodeFrame((await connA.queue.nextMessage()).data);
      NodeAssert.equal(f1.opcode, OPCODE_OPEN);
      NodeAssert.equal(f2.opcode, OPCODE_DATA);
      NodeAssert.equal(f2.channelId, f1.channelId);
      NodeAssert.deepEqual(f2.payload, burstPayload);
      NodeAssert.equal(f3.opcode, OPCODE_CLOSE);
      NodeAssert.equal(f3.channelId, f1.channelId);
      await clientA3.queue.waitClose();

      // Disconnecting hostA leaves hostB/clientB1 healthy; disconnecting hostB closes clientB1
      connA.ws.close(1000);
      await connA.queue.waitClose();

      const probeB = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
      clientB1.ws.send(probeB, { binary: true });
      NodeAssert.deepEqual(decodeFrame((await connB.queue.nextMessage()).data).payload, probeB);

      connB.ws.terminate();
      await clientB1.queue.waitClose();
    },
  );

  NodeTest.it(
    "enforces exact frame boundaries (1..65535 bytes), disables permessage-deflate, and rejects protocol violations",
    async (t) => {
      const host = makeHostIdentity("host-bounds");
      const { baseWs } = await startRelay(t, {
        authorizeHost: (id) => (id === host.id ? host.publicKeyHex : undefined),
      });

      async function connectHostAndClient(wsOptions = {}) {
        const conn = await registerHost(baseWs, host, wsOptions);
        const client = await openWs(`${baseWs}/v1/connect/${host.id}`, wsOptions);
        const open = decodeFrame((await conn.queue.nextMessage()).data);
        NodeAssert.equal(open.opcode, OPCODE_OPEN);
        return { host: conn, client, channelId: open.channelId };
      }

      // permessage-deflate disabled even when requested
      const pair = await connectHostAndClient({ perMessageDeflate: true });
      NodeAssert.equal(pair.host.upgradeResponse.headers["sec-websocket-extensions"], undefined);
      NodeAssert.equal(pair.host.ws.extensions, "");
      NodeAssert.equal(pair.client.upgradeResponse.headers["sec-websocket-extensions"], undefined);
      NodeAssert.equal(pair.client.ws.extensions, "");

      // Min (1 byte) and max (65535 bytes) bidirectional payloads
      const minBytes = Buffer.from([0x7f]);
      const maxBytes = NodeCrypto.randomBytes(MAX_DATA_PAYLOAD_BYTES);

      pair.client.ws.send(minBytes, { binary: true });
      NodeAssert.deepEqual(
        decodeFrame((await pair.host.queue.nextMessage()).data).payload,
        minBytes,
      );

      pair.client.ws.send(maxBytes, { binary: true });
      NodeAssert.deepEqual(
        decodeFrame((await pair.host.queue.nextMessage()).data).payload,
        maxBytes,
      );

      pair.host.ws.send(encodeFrame(OPCODE_DATA, pair.channelId, minBytes), { binary: true });
      NodeAssert.deepEqual((await pair.client.queue.nextMessage()).data, minBytes);

      pair.host.ws.send(encodeFrame(OPCODE_DATA, pair.channelId, maxBytes), { binary: true });
      NodeAssert.deepEqual((await pair.client.queue.nextMessage()).data, maxBytes);

      // Client violations close ONLY the offending client and send CLOSE to host
      const sibling = await openWs(`${baseWs}/v1/connect/${host.id}`);
      const siblingOpen = decodeFrame((await pair.host.queue.nextMessage()).data);

      const clientCases = [
        { send: (ws) => ws.send(Buffer.alloc(0), { binary: true }), code: 1002 },
        { send: (ws) => ws.send("hello-json", { binary: false }), code: 1003 },
        {
          send: (ws) => ws.send(Buffer.alloc(MAX_DATA_PAYLOAD_BYTES + 1, 0xaa), { binary: true }),
          code: 1009,
        },
      ];
      for (const tc of clientCases) {
        const bad = await openWs(`${baseWs}/v1/connect/${host.id}`);
        const badOpen = decodeFrame((await pair.host.queue.nextMessage()).data);
        tc.send(bad.ws);
        NodeAssert.equal((await bad.queue.waitClose()).code, tc.code);
        const closeFrame = decodeFrame((await pair.host.queue.nextMessage()).data);
        NodeAssert.equal(closeFrame.opcode, OPCODE_CLOSE);
        NodeAssert.equal(closeFrame.channelId, badOpen.channelId);
      }

      const stillAlive = Buffer.from([0x11, 0x22]);
      sibling.ws.send(stillAlive, { binary: true });
      const siblingRecv = decodeFrame((await pair.host.queue.nextMessage()).data);
      NodeAssert.equal(siblingRecv.channelId, siblingOpen.channelId);
      NodeAssert.deepEqual(siblingRecv.payload, stillAlive);

      pair.host.ws.close(1000);
      await Promise.all([
        pair.host.queue.waitClose(),
        pair.client.queue.waitClose(),
        sibling.queue.waitClose(),
      ]);

      // Host protocol violations close host and its attached client
      const hostViolations = [
        {
          name: "OPCODE_OPEN",
          send: (ws, ch) => ws.send(encodeFrame(OPCODE_OPEN, ch), { binary: true }),
          expectedCode: 1002,
        },
        {
          name: "empty DATA",
          send: (ws, ch) => ws.send(encodeFrame(OPCODE_DATA, ch), { binary: true }),
          expectedCode: 1002,
        },
        {
          name: "non-empty CLOSE",
          send: (ws, ch) =>
            ws.send(encodeFrame(OPCODE_CLOSE, ch, Buffer.from([1])), { binary: true }),
          expectedCode: 1002,
        },
        {
          name: "channelId=0",
          send: (ws) => ws.send(encodeFrame(OPCODE_DATA, 0, Buffer.from([1])), { binary: true }),
          expectedCode: 1002,
        },
        {
          name: "short <5-byte frame",
          send: (ws) => ws.send(Buffer.from([2, 0, 0, 1]), { binary: true }),
          expectedCode: 1002,
        },
        {
          name: "unknown opcode",
          send: (ws, ch) => ws.send(encodeFrame(4, ch, Buffer.from([1])), { binary: true }),
          expectedCode: 1002,
        },
        {
          name: "text frame",
          send: (ws) => ws.send("not-binary", { binary: false }),
          expectedCode: 1003,
        },
        {
          name: "oversized DATA payload",
          send: (ws, ch) =>
            ws.send(encodeFrame(OPCODE_DATA, ch, Buffer.alloc(MAX_DATA_PAYLOAD_BYTES + 1, 0xbb)), {
              binary: true,
            }),
          expectedCode: 1009,
        },
      ];

      for (const tc of hostViolations) {
        const ctx = await connectHostAndClient();
        tc.send(ctx.host.ws, ctx.channelId);
        NodeAssert.equal((await ctx.host.queue.waitClose()).code, tc.expectedCode, tc.name);
        await ctx.client.queue.waitClose();
      }

      // Small custom maxPayloadBytes still permits 65-byte registration proof while capping DATA
      const smallHost = makeHostIdentity("host-small-payload");
      const smallRelay = await startRelay(t, {
        authorizeHost: (id) => (id === smallHost.id ? smallHost.publicKeyHex : undefined),
        maxPayloadBytes: 32,
      });
      const smallConn = await registerHost(smallRelay.baseWs, smallHost);
      const smallClient = await openWs(`${smallRelay.baseWs}/v1/connect/${smallHost.id}`);
      const smallOpen = decodeFrame((await smallConn.queue.nextMessage()).data);
      smallConn.ws.send(encodeFrame(OPCODE_DATA, smallOpen.channelId, Buffer.alloc(33, 0x11)), {
        binary: true,
      });
      NodeAssert.equal((await smallConn.queue.waitClose()).code, 1009);
      await smallClient.queue.waitClose();
    },
  );

  NodeTest.it(
    "enforces connection limits, slow-peer backpressure, heartbeat cleanup, and idempotent close()",
    async (t) => {
      const host1 = makeHostIdentity("host-lim-1");
      const host2 = makeHostIdentity("host-lim-2");
      const host3 = makeHostIdentity("host-lim-3");
      const keys = new Map([
        [host1.id, host1.publicKeyHex],
        [host2.id, host2.publicKeyHex],
        [host3.id, host3.publicKeyHex],
      ]);

      const { baseWs } = await startRelay(t, {
        authorizeHost: (id) => keys.get(id),
        maxHosts: 2,
        maxClientsPerHost: 2,
        maxTotalClients: 3,
        maxClientBufferedBytes: 2048,
        maxHostBufferedBytes: 2048,
        heartbeatIntervalMs: 60,
        closeTimeoutMs: 250,
      });

      const h1 = await registerHost(baseWs, host1);
      const h2 = await registerHost(baseWs, host2);
      t.after(() => {
        h1.ws.terminate();
        h2.ws.terminate();
      });

      await expectWsRejected(`${baseWs}/v1/host/${host3.id}`, {}, 503);

      const c1 = await openWs(`${baseWs}/v1/connect/${host1.id}`);
      const open1 = decodeFrame((await h1.queue.nextMessage()).data);
      const c2 = await openWs(`${baseWs}/v1/connect/${host1.id}`);
      const open2 = decodeFrame((await h1.queue.nextMessage()).data);
      t.after(() => {
        c1.ws.terminate();
        c2.ws.terminate();
      });

      await expectWsRejected(`${baseWs}/v1/connect/${host1.id}`, {}, 503);

      const c3 = await openWs(`${baseWs}/v1/connect/${host2.id}`);
      await h2.queue.nextMessage();
      t.after(() => c3.ws.terminate());
      await expectWsRejected(`${baseWs}/v1/connect/${host2.id}`, {}, 503);

      // Client backpressure closes only slow client c1; sibling c2 continues
      h1.ws.send(encodeFrame(OPCODE_DATA, open1.channelId, Buffer.alloc(3000, 0x55)), {
        binary: true,
      });
      await c1.queue.waitClose();
      const bpClose = decodeFrame((await h1.queue.nextMessage()).data);
      NodeAssert.equal(bpClose.opcode, OPCODE_CLOSE);
      NodeAssert.equal(bpClose.channelId, open1.channelId);

      c2.ws.send(Buffer.from([0x42]), { binary: true });
      NodeAssert.deepEqual(
        decodeFrame((await h1.queue.nextMessage()).data).payload,
        Buffer.from([0x42]),
      );

      // Host backpressure closes offending client with 1013
      c2.ws.send(Buffer.alloc(3000, 0x66), { binary: true });
      NodeAssert.equal((await c2.queue.waitClose()).code, 1013);
      NodeAssert.equal(decodeFrame((await h1.queue.nextMessage()).data).channelId, open2.channelId);

      // Heartbeat dead-link detection cleans up dead client and dead host -> immediate reconnect
      const deadClient = await openWs(`${baseWs}/v1/connect/${host1.id}`, { autoPong: false });
      const deadClientOpen = decodeFrame((await h1.queue.nextMessage()).data);
      await deadClient.queue.waitClose(2_000);
      NodeAssert.equal(
        decodeFrame((await h1.queue.nextMessage()).data).channelId,
        deadClientOpen.channelId,
      );
      NodeAssert.equal(h1.ws.readyState, WebSocket.OPEN);

      h2.ws.close(1000);
      await Promise.all([h2.queue.waitClose(), c3.queue.waitClose()]);

      const deadHost = await registerHost(baseWs, host2, { autoPong: false });
      const attachedClient = await openWs(`${baseWs}/v1/connect/${host2.id}`);
      await deadHost.queue.nextMessage();
      await Promise.all([deadHost.queue.waitClose(2_000), attachedClient.queue.waitClose(2_000)]);

      const freshHost2 = await registerHost(baseWs, host2);
      t.after(() => freshHost2.ws.terminate());
      NodeAssert.equal(freshHost2.ws.readyState, WebSocket.OPEN);

      // Cumulative outbound backpressure on a paused slow client closes only that client
      const stallHost = makeHostIdentity("host-stall");
      const stallRelay = await startRelay(t, {
        authorizeHost: (id) => (id === stallHost.id ? stallHost.publicKeyHex : undefined),
        maxClientBufferedBytes: 32 * 1024,
      });
      const sh = await registerHost(stallRelay.baseWs, stallHost);
      const stalled = await openWs(`${stallRelay.baseWs}/v1/connect/${stallHost.id}`);
      const stalledOpen = decodeFrame((await sh.queue.nextMessage()).data);
      const healthy = await openWs(`${stallRelay.baseWs}/v1/connect/${stallHost.id}`);
      const healthyOpen = decodeFrame((await sh.queue.nextMessage()).data);
      t.after(() => {
        sh.ws.terminate();
        stalled.ws.terminate();
        healthy.ws.terminate();
      });

      stalled.ws._socket.pause();
      const chunk = encodeFrame(OPCODE_DATA, stalledOpen.channelId, Buffer.alloc(16 * 1024, 0x33));
      const closePromise = sh.queue.nextMessage(5_000);
      // A fixed burst fills the paused peer's receive window. Wait on the close frame
      // instead of sampling the queue or pacing sends with wall-clock sleeps.
      for (let i = 0; i < 256; i += 1) sh.ws.send(chunk, { binary: true });
      const stalledCloseFrame = decodeFrame((await closePromise).data);
      NodeAssert.equal(stalledCloseFrame.opcode, OPCODE_CLOSE);
      NodeAssert.equal(stalledCloseFrame.channelId, stalledOpen.channelId);

      stalled.ws._socket.resume();
      await stalled.queue.waitClose();

      const okPayload = Buffer.from([0x10, 0x20, 0x30]);
      healthy.ws.send(okPayload, { binary: true });
      const recvOk = decodeFrame((await sh.queue.nextMessage()).data);
      NodeAssert.equal(recvOk.channelId, healthyOpen.channelId);
      NodeAssert.deepEqual(recvOk.payload, okPayload);

      // close() is idempotent before/after listen(), with keep-alive HTTP, paused clients, and paused pending handshakes
      const unused = createPavraRelay({ authorizeHost: () => undefined });
      await unused.close();
      await unused.close();

      const closeHost1 = makeHostIdentity("host-close-1");
      const closeHost2 = makeHostIdentity("host-close-2");
      const active = createPavraRelay({
        authorizeHost: (id) =>
          id === closeHost1.id
            ? closeHost1.publicKeyHex
            : id === closeHost2.id
              ? closeHost2.publicKeyHex
              : undefined,
        closeTimeoutMs: 120,
      });
      await new Promise((resolve) => active.server.listen(0, "127.0.0.1", resolve));
      const activePort = active.server.address().port;
      const activeWs = `ws://127.0.0.1:${activePort}`;

      const agent = new NodeHttp.Agent({ keepAlive: true });
      await new Promise((resolve, reject) => {
        const req = NodeHttp.request(
          { host: "127.0.0.1", port: activePort, path: "/healthz", method: "GET", agent },
          (res) => {
            res.resume();
            res.on("end", resolve);
          },
        );
        req.on("error", reject);
        req.end();
      });

      const onlineConn = await registerHost(activeWs, closeHost1);
      const pausedClient = await openWs(`${activeWs}/v1/connect/${closeHost1.id}`);
      await onlineConn.queue.nextMessage();
      const pausedPending = await openPendingHost(activeWs, closeHost2.id);

      pausedClient.ws._socket.pause();
      pausedPending.ws._socket.pause();

      await active.close();
      await active.close();
      agent.destroy();
      NodeAssert.equal(active.server.listening, false);

      NodeAssert.equal((await onlineConn.queue.waitClose()).code, 1001);
      pausedClient.ws._socket.resume();
      pausedPending.ws._socket.resume();
      await Promise.all([pausedClient.queue.waitClose(), pausedPending.queue.waitClose()]);
    },
  );
});

NodeTest.describe("pavra-relay cli", () => {
  NodeTest.it(
    "rejects missing, relative, symlink, group/world-readable, and invalid-key config files",
    async (t) => {
      const tmpDir = makeTempDir(t);
      const homeDir = makeTempDir(t);
      const host = makeHostIdentity("cli-sec-host");
      const validConfig = { port: 0, hosts: { [host.id]: host.publicKeyHex } };

      NodeAssert.notEqual((await spawnCli(t, [], homeDir).waitExit()).code, 0);
      NodeAssert.notEqual(
        (await spawnCli(t, ["--config", "./relay.json"], homeDir).waitExit()).code,
        0,
      );

      const realPath = NodePath.join(tmpDir, "real.json");
      const linkPath = NodePath.join(tmpDir, "link.json");
      writePrivateConfig(realPath, validConfig, 0o600);
      NodeFS.symlinkSync(realPath, linkPath);
      NodeAssert.notEqual((await spawnCli(t, ["--config", linkPath], homeDir).waitExit()).code, 0);

      const groupPath = NodePath.join(tmpDir, "group.json");
      writePrivateConfig(groupPath, validConfig, 0o640);
      NodeAssert.notEqual((await spawnCli(t, ["--config", groupPath], homeDir).waitExit()).code, 0);

      const worldPath = NodePath.join(tmpDir, "world.json");
      writePrivateConfig(worldPath, validConfig, 0o604);
      NodeAssert.notEqual((await spawnCli(t, ["--config", worldPath], homeDir).waitExit()).code, 0);

      const badSecret = "not-a-valid-ed25519-public-key-secret";
      const badPath = NodePath.join(tmpDir, "bad.json");
      writePrivateConfig(badPath, { port: 0, hosts: { [host.id]: badSecret } }, 0o600);
      const badProc = spawnCli(t, ["--config", badPath], homeDir);
      NodeAssert.notEqual((await badProc.waitExit()).code, 0);
      NodeAssert.equal(badProc.allStderr.includes(badSecret), false);

      // Empty hosts with 0400 read-only config starts cleanly with zero default credentials
      const emptyPath = NodePath.join(tmpDir, "empty.json");
      writePrivateConfig(emptyPath, { port: 0, hosts: {} }, 0o400);
      const emptyProc = spawnCli(t, ["--config", emptyPath], homeDir);
      const emptyListen = JSON.parse(await emptyProc.nextStdoutLine());
      NodeAssert.equal(emptyListen.event, "listening");
      await expectWsRejected(`ws://127.0.0.1:${emptyListen.port}/v1/host/${host.id}`, {}, 401);
      emptyProc.child.kill("SIGTERM");
      NodeAssert.equal((await emptyProc.waitExit()).code, 0);
    },
  );

  NodeTest.it(
    "binds 127.0.0.1 with occupied-port fallback, supports SIGHUP hot-reload/revocation + pending cleanup, and SIGTERM only stops itself",
    async (t) => {
      const tmpDir = makeTempDir(t);
      const homeDir = makeTempDir(t);

      const occupant = NodeHttp.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("occupant-alive");
      });
      await new Promise((resolve) => occupant.listen(0, "127.0.0.1", resolve));
      const occupiedPort = occupant.address().port;
      t.after(async () => {
        await new Promise((resolve) => occupant.close(resolve));
      });

      const keepHost = makeHostIdentity("cli-host-keep");
      const removeHost = makeHostIdentity("cli-host-remove");
      const rotateHost = makeHostIdentity("cli-host-rotate");
      const rotateHostNew = { id: rotateHost.id, ...makeKeyPair() };
      const pendingRemoveHost = makeHostIdentity("cli-host-pending-remove");
      const pendingKeepHost = makeHostIdentity("cli-host-pending-keep");
      const addedHost = makeHostIdentity("cli-host-added");

      const configPath = NodePath.join(tmpDir, "relay.json");
      writePrivateConfig(
        configPath,
        {
          port: occupiedPort,
          hosts: {
            [keepHost.id]: keepHost.publicKeyHex,
            [removeHost.id]: removeHost.publicKeyHex,
            [rotateHost.id]: rotateHost.publicKeyHex,
            [pendingRemoveHost.id]: pendingRemoveHost.publicKeyHex,
            [pendingKeepHost.id]: pendingKeepHost.publicKeyHex,
          },
        },
        0o600,
      );

      const cli = spawnCli(t, ["--config", configPath], homeDir);
      const listenLine = JSON.parse(await cli.nextStdoutLine());
      NodeAssert.equal(listenLine.event, "listening");
      NodeAssert.equal(listenLine.host, "127.0.0.1");
      NodeAssert.notEqual(listenLine.port, occupiedPort, "must choose a different free port");

      const relayPort = listenLine.port;
      const baseWs = `ws://127.0.0.1:${relayPort}`;

      NodeAssert.equal(
        (await httpRequest({ port: occupiedPort, reqPath: "/" })).body,
        "occupant-alive",
      );
      NodeAssert.equal((await httpRequest({ port: relayPort, reqPath: "/healthz" })).body, "ready");

      // Register online hosts + clients, and hold two pending handshakes open across reload
      const hostKeep = await registerHost(baseWs, keepHost);
      const clientKeep = await openWs(`${baseWs}/v1/connect/${keepHost.id}`);
      const openKeep = decodeFrame((await hostKeep.queue.nextMessage()).data);

      const hostRemove = await registerHost(baseWs, removeHost);
      const clientRemove = await openWs(`${baseWs}/v1/connect/${removeHost.id}`);
      await hostRemove.queue.nextMessage();

      const hostRotate = await registerHost(baseWs, rotateHost);
      const clientRotate = await openWs(`${baseWs}/v1/connect/${rotateHost.id}`);
      await hostRotate.queue.nextMessage();

      const pendingRemove = await openPendingHost(baseWs, pendingRemoveHost.id);
      const pendingKeep = await openPendingHost(baseWs, pendingKeepHost.id);

      t.after(() => {
        hostKeep.ws.terminate();
        clientKeep.ws.terminate();
        hostRemove.ws.terminate();
        clientRemove.ws.terminate();
        hostRotate.ws.terminate();
        clientRotate.ws.terminate();
        pendingRemove.ws.terminate();
        pendingKeep.ws.terminate();
      });

      await expectWsRejected(`${baseWs}/v1/host/${addedHost.id}`, {}, 401);

      // Atomic private config update + SIGHUP
      const nextConfigPath = NodePath.join(tmpDir, "relay.next.json");
      writePrivateConfig(
        nextConfigPath,
        {
          port: occupiedPort,
          hosts: {
            [keepHost.id]: keepHost.publicKeyHex,
            [rotateHost.id]: rotateHostNew.publicKeyHex,
            [pendingKeepHost.id]: pendingKeepHost.publicKeyHex,
            [addedHost.id]: addedHost.publicKeyHex,
          },
        },
        0o600,
      );
      NodeFS.renameSync(nextConfigPath, configPath);

      cli.child.kill("SIGHUP");
      const reloadLine = JSON.parse(await cli.nextStdoutLine());
      NodeAssert.equal(reloadLine.event, "reloaded");
      NodeAssert.equal(reloadLine.hosts, 4);
      NodeAssert.equal(reloadLine.disconnected, 2);

      // Revoked/rotated online hosts + their clients AND all pending handshakes close immediately
      const [, , , , pendingRemoveClose, pendingKeepClose] = await Promise.all([
        hostRemove.queue.waitClose(),
        clientRemove.queue.waitClose(),
        hostRotate.queue.waitClose(),
        clientRotate.queue.waitClose(),
        pendingRemove.queue.waitClose(),
        pendingKeep.queue.waitClose(),
      ]);
      NodeAssert.equal(pendingRemoveClose.code, 1008);
      NodeAssert.equal(pendingKeepClose.code, 1013);

      // Revoked host gets 401; rotated host with OLD key fails Ed25519 verification
      await expectWsRejected(`${baseWs}/v1/host/${removeHost.id}`, {}, 401);
      const staleKeyAttempt = await openPendingHost(baseWs, rotateHost.id);
      staleKeyAttempt.ws.send(
        encodeProof(signRegistration(rotateHost.id, staleKeyAttempt.nonce, rotateHost.privateKey)),
        { binary: true },
      );
      NodeAssert.equal((await staleKeyAttempt.queue.waitClose()).code, 1008);

      // Rotated host with NEW key and newly added host connect cleanly
      const hostRotateNewConn = await registerHost(baseWs, rotateHostNew);
      const hostAddedConn = await registerHost(baseWs, addedHost);
      t.after(() => {
        hostRotateNewConn.ws.terminate();
        hostAddedConn.ws.terminate();
      });

      // Unchanged hostKeep + clientKeep stayed alive across SIGHUP
      const pingPayload = NodeCrypto.randomBytes(33);
      clientKeep.ws.send(pingPayload, { binary: true });
      const keepRecv = decodeFrame((await hostKeep.queue.nextMessage()).data);
      NodeAssert.equal(keepRecv.channelId, openKeep.channelId);
      NodeAssert.deepEqual(keepRecv.payload, pingPayload);

      const pongPayload = NodeCrypto.randomBytes(44);
      hostKeep.ws.send(encodeFrame(OPCODE_DATA, openKeep.channelId, pongPayload), { binary: true });
      NodeAssert.deepEqual((await clientKeep.queue.nextMessage()).data, pongPayload);

      // Unsafe config permissions on SIGHUP fail safe without dropping active hosts
      NodeFS.chmodSync(configPath, 0o644);
      cli.child.kill("SIGHUP");
      NodeAssert.equal(JSON.parse(await cli.nextStderrLine()).event, "reload_failed");

      const stillWorks = Buffer.from([0xaa, 0xbb, 0xcc]);
      clientKeep.ws.send(stillWorks, { binary: true });
      NodeAssert.deepEqual(
        decodeFrame((await hostKeep.queue.nextMessage()).data).payload,
        stillWorks,
      );

      // SIGTERM stops only the relay cleanly with code 0
      cli.child.kill("SIGTERM");
      const exitInfo = await cli.waitExit();
      NodeAssert.equal(exitInfo.code, 0);
      NodeAssert.equal(exitInfo.signal, null);
      await Promise.all([
        hostKeep.queue.waitClose(),
        clientKeep.queue.waitClose(),
        hostRotateNewConn.queue.waitClose(),
        hostAddedConn.queue.waitClose(),
      ]);

      NodeAssert.equal(
        (await httpRequest({ port: occupiedPort, reqPath: "/" })).body,
        "occupant-alive",
      );
    },
  );
});
