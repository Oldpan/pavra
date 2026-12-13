/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Derived from Paseo `packages/relay/src/noise/noise.test.ts`.
 * Copyright (c) 2025-present Mohamed Boudra
 * Licensed under the Apache License, Version 2.0 (see ./LICENSE).
 *
 * Modifications for Pavra:
 * - Replaced `Buffer` helpers with pure `Uint8Array` hex conversion and deterministic
 *   `randomBytes` injection (no `globalThis.crypto` or Node built-ins).
 * - Preserved the official Noise_NK_25519_ChaChaPoly_SHA256 vector tests and added
 *   Pavra API coverage for bidirectional/multi-channel sessions, replay/reflection/drop
 *   destruction, wrong host, malicious frames, size bounds, and caller key safety.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { describe, expect, it } from "vite-plus/test";

import { CipherState, NOISE_MAX_NONCE } from "./cipherState.ts";
import vectors from "./fixtures/nk-25519-chachapoly-sha256.json" with { type: "json" };
import {
  createNoiseInitiator,
  createNoiseResponder,
  deriveNoisePublicKey,
  NOISE_NK_PROTOCOL_NAME,
} from "./handshake.ts";
import {
  acceptHostHandshake,
  createClientHandshake,
  NOISE_HANDSHAKE_MESSAGE_BYTES,
  NOISE_KEY_BYTES,
  NOISE_MAX_MESSAGE_BYTES,
  NOISE_MAX_PLAINTEXT_BYTES,
  NOISE_TAG_BYTES,
  NOISE_PROTOCOL_NAME,
  noisePublicKey,
  PAVRA_NOISE_PROLOGUE,
  type PavraCipher,
  type RandomBytes,
} from "./index.ts";
import { asciiToBytes } from "./symmetricState.ts";

const HEX_ALPHABET = "0123456789abcdef";

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const byte = bytes[i] ?? 0;
    out += HEX_ALPHABET[byte >>> 4] ?? "0";
    out += HEX_ALPHABET[byte & 0x0f] ?? "0";
  }
  return out;
}

function fromHex(hexText: string): Uint8Array {
  if (hexText.length % 2 !== 0) throw new Error("hex string must have even length");
  const out = new Uint8Array(hexText.length / 2);
  for (let i = 0; i < out.byteLength; i += 1) {
    out[i] = Number.parseInt(hexText.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function keyPairFromSecretHex(secretHex: string) {
  const secretKey = fromHex(secretHex);
  return { secretKey, publicKey: deriveNoisePublicKey(secretKey) };
}

function makeRng(seedLabel: string): RandomBytes {
  let counter = 0;
  return (length: number): Uint8Array => {
    const out = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const block = sha256(asciiToBytes(`${seedLabel}:${counter}`));
      counter += 1;
      const take = Math.min(block.byteLength, length - offset);
      out.set(block.subarray(0, take), offset);
      offset += take;
    }
    return out;
  };
}

function makePattern(length: number, seed = 0): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = (i * 31 + seed) & 0xff;
  }
  return out;
}

function establishPair(seed = "session"): {
  readonly hostSecret: Uint8Array;
  readonly hostPublic: Uint8Array;
  readonly hello: Uint8Array;
  readonly reply: Uint8Array;
  readonly client: PavraCipher;
  readonly host: PavraCipher;
} {
  const hostRng = makeRng(`${seed}-host`);
  const clientRng = makeRng(`${seed}-client`);
  const hostSecret = hostRng(NOISE_KEY_BYTES);
  const hostPublic = noisePublicKey(hostSecret);
  const pending = createClientHandshake(hostPublic, clientRng);
  const accepted = acceptHostHandshake(hostSecret, pending.hello, hostRng);
  const client = pending.finish(accepted.reply);
  return {
    hostSecret,
    hostPublic,
    hello: pending.hello,
    reply: accepted.reply,
    client,
    host: accepted.cipher,
  };
}

const LOW_ORDER_X25519_POINTS_HEX = [
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "0000000000000000000000000000000000000000000000000000000000000080",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
] as const;

describe("Noise_NK_25519_ChaChaPoly_SHA256 official vectors", () => {
  it.each(vectors.vectors)("matches official vector from $source", (vector) => {
    expect(vector.name).toBe(NOISE_NK_PROTOCOL_NAME);
    const responderStatic = keyPairFromSecretHex(vector.resp_static);
    const initEphemeral = keyPairFromSecretHex(vector.init_ephemeral);
    const respEphemeral = keyPairFromSecretHex(vector.resp_ephemeral);
    const responderStaticSecretBefore = toHex(responderStatic.secretKey);
    const initEphemeralSecretBefore = toHex(initEphemeral.secretKey);
    const respEphemeralSecretBefore = toHex(respEphemeral.secretKey);

    expect(toHex(responderStatic.publicKey)).toBe(vector.init_remote_static);

    const initiator = createNoiseInitiator({
      remoteStatic: fromHex(vector.init_remote_static),
      prologue: fromHex(vector.init_prologue),
      ephemeral: initEphemeral,
    });
    const responder = createNoiseResponder({
      localStatic: responderStatic,
      prologue: fromHex(vector.resp_prologue),
      ephemeral: respEphemeral,
    });

    const [m1, m2, ...transport] = vector.messages;
    expect(m1).toBeDefined();
    expect(m2).toBeDefined();
    if (!m1 || !m2) throw new Error("missing handshake vector messages");

    const msg1 = initiator.writeMessage(fromHex(m1.payload));
    expect(toHex(msg1)).toBe(m1.ciphertext);
    expect(toHex(responder.readMessage(msg1))).toBe(m1.payload);

    const msg2 = responder.writeMessage(fromHex(m2.payload));
    expect(toHex(msg2)).toBe(m2.ciphertext);
    expect(toHex(initiator.readMessage(msg2))).toBe(m2.payload);

    expect(initiator.isComplete()).toBe(true);
    expect(responder.isComplete()).toBe(true);
    if ("handshake_hash" in vector) {
      expect(toHex(initiator.handshakeHash())).toBe(vector.handshake_hash);
      expect(toHex(responder.handshakeHash())).toBe(vector.handshake_hash);
    }

    const initiatorKeys = initiator.split();
    const responderKeys = responder.split();
    const empty = new Uint8Array(0);

    for (const [index, message] of transport.entries()) {
      const fromInitiator = index % 2 === 0;
      const sender = fromInitiator ? initiatorKeys.send : responderKeys.send;
      const receiver = fromInitiator ? responderKeys.receive : initiatorKeys.receive;
      const ciphertext = sender.encryptWithAd(empty, fromHex(message.payload));
      expect(toHex(ciphertext)).toBe(message.ciphertext);
      expect(toHex(receiver.decryptWithAd(empty, ciphertext))).toBe(message.payload);
    }

    initiator.destroy();
    responder.destroy();
    initiatorKeys.send.clear();
    initiatorKeys.receive.clear();
    responderKeys.send.clear();
    responderKeys.receive.clear();

    expect(toHex(responderStatic.secretKey)).toBe(responderStaticSecretBefore);
    expect(toHex(initEphemeral.secretKey)).toBe(initEphemeralSecretBefore);
    expect(toHex(respEphemeral.secretKey)).toBe(respEphemeralSecretBefore);
  });

  it("refuses out-of-turn or post-completion handshake steps", () => {
    const rng = makeRng("turn-order");
    const hostSecret = rng(NOISE_KEY_BYTES);
    const hostPublic = noisePublicKey(hostSecret);
    const prologue = new Uint8Array(0);
    const empty = new Uint8Array(0);

    const initiator = createNoiseInitiator({
      remoteStatic: hostPublic,
      prologue,
      randomBytes: rng,
    });
    const responder = createNoiseResponder({
      localStatic: { secretKey: hostSecret, publicKey: hostPublic },
      prologue,
      randomBytes: rng,
    });

    expect(() => responder.writeMessage(empty)).toThrow("handshake message out of turn");
    expect(() => initiator.split()).toThrow("handshake incomplete");

    responder.readMessage(initiator.writeMessage(empty));
    expect(() => initiator.writeMessage(empty)).toThrow("handshake message out of turn");

    initiator.readMessage(responder.writeMessage(empty));
    expect(() => initiator.readMessage(empty)).toThrow("handshake complete");

    initiator.split();
    expect(() => initiator.split()).toThrow("handshake already split");
  });

  it("enforces CipherState 64-bit nonce ceiling in both directions", () => {
    const key = makePattern(NOISE_KEY_BYTES, 1);
    const keySnapshot = toHex(key);
    const ad = new Uint8Array(0);
    const sender = new CipherState();
    const receiver = new CipherState();

    sender.initializeKey(key, NOISE_MAX_NONCE - 1n);
    receiver.initializeKey(key, NOISE_MAX_NONCE - 1n);

    const last = sender.encryptWithAd(ad, new Uint8Array([1, 2, 3]));
    expect(sender.nonce()).toBe(NOISE_MAX_NONCE);
    expect(() => sender.encryptWithAd(ad, new Uint8Array([4]))).toThrow("nonce exhausted");
    expect(sender.nonce()).toBe(NOISE_MAX_NONCE);

    const tampered = last.slice();
    tampered[0] = (tampered[0] ?? 0) ^ 1;
    expect(() => receiver.decryptWithAd(ad, tampered)).toThrow("authentication failed");
    expect(receiver.nonce()).toBe(NOISE_MAX_NONCE - 1n);

    expect(Array.from(receiver.decryptWithAd(ad, last))).toEqual([1, 2, 3]);
    expect(receiver.nonce()).toBe(NOISE_MAX_NONCE);
    expect(() => receiver.decryptWithAd(ad, last)).toThrow("nonce exhausted");

    sender.clear();
    receiver.clear();
    expect(toHex(key)).toBe(keySnapshot);
  });
});

describe("Pavra Noise E2EE API", () => {
  it("exposes pinned constants, derives public keys, and works without globalThis.crypto", () => {
    expect(NOISE_PROTOCOL_NAME).toBe("Noise_NK_25519_ChaChaPoly_SHA256");
    expect(PAVRA_NOISE_PROLOGUE).toBe("pavra-relay-e2ee/1");
    expect(NOISE_KEY_BYTES).toBe(32);
    expect(NOISE_TAG_BYTES).toBe(16);
    expect(NOISE_HANDSHAKE_MESSAGE_BYTES).toBe(48);
    expect(NOISE_MAX_MESSAGE_BYTES).toBe(65535);
    expect(NOISE_MAX_PLAINTEXT_BYTES).toBe(65519);

    const vector = vectors.vectors[0];
    expect(vector).toBeDefined();
    if (!vector) throw new Error("missing first vector");
    const secret = fromHex(vector.resp_static);
    const secretSnapshot = toHex(secret);
    expect(toHex(noisePublicKey(secret))).toBe(vector.init_remote_static);
    expect(toHex(secret)).toBe(secretSnapshot);

    const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Object.defineProperty(globalThis, "crypto", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const { client, host, hello, reply } = establishPair("no-global-crypto");
      expect(hello.byteLength).toBe(48);
      expect(reply.byteLength).toBe(48);
      const msg = asciiToBytes("hello-without-webcrypto");
      expect(host.open(client.seal(msg))).toEqual(msg);
      client.destroy();
      host.destroy();
    } finally {
      if (originalCryptoDescriptor) {
        Object.defineProperty(globalThis, "crypto", originalCryptoDescriptor);
      } else {
        delete (globalThis as { crypto?: unknown }).crypto;
      }
    }
  });

  it("supports bidirectional messaging with strictly monotonic nonces and destructured methods", () => {
    const { client, host } = establishPair("bidirectional");
    const { seal: clientSeal, open: clientOpen, destroy: clientDestroy } = client;
    const { seal: hostSeal, open: hostOpen, destroy: hostDestroy } = host;

    const repeated = asciiToBytes("same-plaintext");
    const c1 = clientSeal(repeated);
    const c2 = clientSeal(repeated);
    const c3 = clientSeal(repeated);
    expect(toHex(c1)).not.toBe(toHex(c2));
    expect(toHex(c2)).not.toBe(toHex(c3));
    expect(toHex(c1)).not.toBe(toHex(c3));

    expect(hostOpen(c1)).toEqual(repeated);
    expect(hostOpen(c2)).toEqual(repeated);
    expect(hostOpen(c3)).toEqual(repeated);

    const h1 = hostSeal(asciiToBytes("reply-1"));
    const h2 = hostSeal(asciiToBytes("reply-2"));
    expect(clientOpen(h1)).toEqual(asciiToBytes("reply-1"));
    expect(clientOpen(h2)).toEqual(asciiToBytes("reply-2"));

    const interleavedClient = clientSeal(asciiToBytes("ping-4"));
    const interleavedHost = hostSeal(asciiToBytes("pong-3"));
    expect(clientOpen(interleavedHost)).toEqual(asciiToBytes("pong-3"));
    expect(hostOpen(interleavedClient)).toEqual(asciiToBytes("ping-4"));

    clientDestroy();
    hostDestroy();
  });

  it("isolates multiple concurrent channels sharing the same host static key", () => {
    const rng = makeRng("multi-channel");
    const hostSecret = rng(NOISE_KEY_BYTES);
    const hostPublic = noisePublicKey(hostSecret);
    const hostSecretSnapshot = toHex(hostSecret);
    const hostPublicSnapshot = toHex(hostPublic);

    const openChannel = (label: string) => {
      const channelRng = makeRng(`channel-${label}`);
      const pending = createClientHandshake(hostPublic, channelRng);
      const accepted = acceptHostHandshake(hostSecret, pending.hello, channelRng);
      return {
        hello: pending.hello,
        reply: accepted.reply,
        client: pending.finish(accepted.reply),
        host: accepted.cipher,
      };
    };

    const ch1 = openChannel("one");
    const ch2 = openChannel("two");
    const ch3 = openChannel("three");

    expect(toHex(ch1.hello)).not.toBe(toHex(ch2.hello));
    expect(toHex(ch2.hello)).not.toBe(toHex(ch3.hello));
    expect(toHex(ch1.reply)).not.toBe(toHex(ch2.reply));

    const payload = asciiToBytes("shared-message");
    const ct1 = ch1.client.seal(payload);
    const ct2 = ch2.client.seal(payload);
    const ct3 = ch3.client.seal(payload);
    expect(toHex(ct1)).not.toBe(toHex(ct2));
    expect(toHex(ct2)).not.toBe(toHex(ct3));

    expect(ch1.host.open(ct1)).toEqual(payload);
    expect(ch3.host.open(ct3)).toEqual(payload);

    // Injecting ch1's ciphertext into ch2 must fail and destroy ch2 without affecting ch1 or ch3.
    const nextCh1 = ch1.client.seal(asciiToBytes("from-ch1"));
    expect(() => ch2.host.open(nextCh1)).toThrow("authentication failed");
    expect(() => ch2.host.open(ct2)).toThrow("cipher destroyed");
    expect(() => ch2.host.seal(payload)).toThrow("cipher destroyed");

    expect(ch1.host.open(nextCh1)).toEqual(asciiToBytes("from-ch1"));
    expect(ch3.client.open(ch3.host.seal(asciiToBytes("still-alive")))).toEqual(
      asciiToBytes("still-alive"),
    );

    ch1.client.destroy();
    ch1.host.destroy();
    ch2.client.destroy();
    ch3.client.destroy();
    ch3.host.destroy();

    expect(toHex(hostSecret)).toBe(hostSecretSnapshot);
    expect(toHex(hostPublic)).toBe(hostPublicSnapshot);
  });

  it("destroys the cipher immediately on replay, reflection, dropped frame, or out-of-order frame", () => {
    // Replay
    {
      const { client, host } = establishPair("replay");
      const f0 = client.seal(asciiToBytes("frame-0"));
      const f1 = client.seal(asciiToBytes("frame-1"));
      expect(host.open(f0)).toEqual(asciiToBytes("frame-0"));
      expect(() => host.open(f0)).toThrow("authentication failed");
      expect(() => host.open(f1)).toThrow("cipher destroyed");
      expect(() => host.seal(asciiToBytes("after-replay"))).toThrow("cipher destroyed");
      client.destroy();
    }

    // Reflection (client and host)
    {
      const { client, host } = establishPair("reflection");
      const fromClient = client.seal(asciiToBytes("client-frame"));
      expect(() => client.open(fromClient)).toThrow("authentication failed");
      expect(() => client.seal(asciiToBytes("after-reflect"))).toThrow("cipher destroyed");
      expect(() => client.open(host.seal(asciiToBytes("valid-host-frame")))).toThrow(
        "cipher destroyed",
      );

      const fromHost = host.seal(asciiToBytes("host-frame"));
      expect(() => host.open(fromHost)).toThrow("authentication failed");
      expect(() => host.open(fromClient)).toThrow("cipher destroyed");
      expect(() => host.seal(asciiToBytes("host-after-reflect"))).toThrow("cipher destroyed");
    }

    // Dropped frame
    {
      const { client, host } = establishPair("drop");
      const f0 = client.seal(asciiToBytes("frame-0"));
      const f1 = client.seal(asciiToBytes("frame-1"));
      expect(() => host.open(f1)).toThrow("authentication failed");
      expect(() => host.open(f0)).toThrow("cipher destroyed");
      expect(() => host.seal(asciiToBytes("after-drop"))).toThrow("cipher destroyed");
      client.destroy();
    }

    // Out-of-order swap
    {
      const { client, host } = establishPair("reorder");
      const f0 = client.seal(asciiToBytes("frame-0"));
      const f1 = client.seal(asciiToBytes("frame-1"));
      const f2 = client.seal(asciiToBytes("frame-2"));
      expect(host.open(f0)).toEqual(asciiToBytes("frame-0"));
      expect(() => host.open(f2)).toThrow("authentication failed");
      expect(() => host.open(f1)).toThrow("cipher destroyed");
      expect(() => host.seal(asciiToBytes("after-reorder"))).toThrow("cipher destroyed");
      client.destroy();
    }
  });

  it("prevents replayed hello from decrypting recorded transport frames", () => {
    const rng = makeRng("hello-replay");
    const hostSecret = rng(NOISE_KEY_BYTES);
    const hostPublic = noisePublicKey(hostSecret);

    const pending = createClientHandshake(hostPublic, rng);
    const originalHost = acceptHostHandshake(hostSecret, pending.hello, rng);
    const client = pending.finish(originalHost.reply);
    const recorded = client.seal(asciiToBytes("secret-record"));

    const replayedHost = acceptHostHandshake(hostSecret, pending.hello, rng);
    expect(toHex(replayedHost.reply)).not.toBe(toHex(originalHost.reply));
    expect(() => replayedHost.cipher.open(recorded)).toThrow("authentication failed");
    expect(() => replayedHost.cipher.seal(asciiToBytes("post-fail"))).toThrow("cipher destroyed");

    expect(originalHost.cipher.open(recorded)).toEqual(asciiToBytes("secret-record"));
    client.destroy();
    originalHost.cipher.destroy();
  });

  it("rejects wrong host keys, mismatched replies, and low-order Curve25519 points", () => {
    const rng = makeRng("wrong-host");
    const hostASecret = rng(NOISE_KEY_BYTES);
    const hostAPublic = noisePublicKey(hostASecret);
    const hostBSecret = rng(NOISE_KEY_BYTES);
    const hostBPublic = noisePublicKey(hostBSecret);
    const hostBSecretSnapshot = toHex(hostBSecret);

    const pendingA = createClientHandshake(hostAPublic, rng);
    let hostBRngCalls = 0;
    expect(() =>
      acceptHostHandshake(hostBSecret, pendingA.hello, (length) => {
        hostBRngCalls += 1;
        return rng(length);
      }),
    ).toThrow("authentication failed");
    expect(hostBRngCalls).toBe(0);
    expect(toHex(hostBSecret)).toBe(hostBSecretSnapshot);

    const pendingB = createClientHandshake(hostBPublic, rng);
    const acceptedB = acceptHostHandshake(hostBSecret, pendingB.hello, rng);
    expect(() => pendingA.finish(acceptedB.reply)).toThrow("authentication failed");
    expect(() => pendingA.finish(acceptedB.reply)).toThrow("handshake already finished");
    acceptedB.cipher.destroy();

    for (const pointHex of LOW_ORDER_X25519_POINTS_HEX) {
      const badPoint = fromHex(pointHex);
      expect(() => createClientHandshake(badPoint, rng)).toThrow("invalid DH public key");

      const forgedHello = new Uint8Array(NOISE_HANDSHAKE_MESSAGE_BYTES);
      forgedHello.set(badPoint, 0);
      expect(() => acceptHostHandshake(hostASecret, forgedHello, rng)).toThrow(
        "invalid DH public key",
      );

      const clientForReply = createClientHandshake(hostAPublic, rng);
      const forgedReply = new Uint8Array(NOISE_HANDSHAKE_MESSAGE_BYTES);
      forgedReply.set(badPoint, 0);
      expect(() => clientForReply.finish(forgedReply)).toThrow("invalid DH public key");
      expect(() => clientForReply.finish(forgedReply)).toThrow("handshake already finished");
    }
  });

  it("enforces single-use handshakes, fixed prologue, empty payloads, and no downgrade", () => {
    const rng = makeRng("no-downgrade");
    const hostSecret = rng(NOISE_KEY_BYTES);
    const hostPublic = noisePublicKey(hostSecret);

    // One-shot after success
    const pendingSuccess = createClientHandshake(hostPublic, rng);
    const acceptedSuccess = acceptHostHandshake(hostSecret, pendingSuccess.hello, rng);
    const cipher = pendingSuccess.finish(acceptedSuccess.reply);
    expect(() => pendingSuccess.finish(acceptedSuccess.reply)).toThrow(
      "handshake already finished",
    );
    cipher.destroy();
    acceptedSuccess.cipher.destroy();

    // One-shot after failure even if a valid reply arrives afterward
    const pendingFail = createClientHandshake(hostPublic, rng);
    const acceptedFail = acceptHostHandshake(hostSecret, pendingFail.hello, rng);
    const badReply = acceptedFail.reply.slice();
    badReply[47] = (badReply[47] ?? 0) ^ 0x01;
    expect(() => pendingFail.finish(badReply)).toThrow("authentication failed");
    expect(() => pendingFail.finish(acceptedFail.reply)).toThrow("handshake already finished");
    acceptedFail.cipher.destroy();

    // Different prologue rejected by host
    for (const wrongPrologue of ["", "pavra-relay-e2ee/0", "pavra-relay-e2ee/2", "paseo-relay/1"]) {
      const downgradedClient = createNoiseInitiator({
        remoteStatic: hostPublic,
        prologue: asciiToBytes(wrongPrologue),
        randomBytes: rng,
      });
      const wrongPrologueHello = downgradedClient.writeMessage(new Uint8Array(0));
      expect(wrongPrologueHello.byteLength).toBe(NOISE_HANDSHAKE_MESSAGE_BYTES);
      expect(() => acceptHostHandshake(hostSecret, wrongPrologueHello, rng)).toThrow(
        "authentication failed",
      );
      downgradedClient.destroy();
    }

    // Non-empty handshake hello payload rejected even with matching prologue
    const payloadClient = createNoiseInitiator({
      remoteStatic: hostPublic,
      prologue: asciiToBytes(PAVRA_NOISE_PROLOGUE),
      randomBytes: rng,
    });
    const helloWithPayload = payloadClient.writeMessage(new Uint8Array([0x42]));
    expect(helloWithPayload.byteLength).toBe(NOISE_HANDSHAKE_MESSAGE_BYTES + 1);
    expect(() => acceptHostHandshake(hostSecret, helloWithPayload, rng)).toThrow(
      "invalid handshake hello length",
    );
    payloadClient.destroy();

    // Non-empty handshake reply payload rejected even with matching prologue
    const clientExpectingEmpty = createClientHandshake(hostPublic, rng);
    const payloadHost = createNoiseResponder({
      localStatic: { secretKey: hostSecret, publicKey: hostPublic },
      prologue: asciiToBytes(PAVRA_NOISE_PROLOGUE),
      randomBytes: rng,
    });
    expect(payloadHost.readMessage(clientExpectingEmpty.hello)).toEqual(new Uint8Array(0));
    const replyWithPayload = payloadHost.writeMessage(new Uint8Array([0x01]));
    expect(replyWithPayload.byteLength).toBe(NOISE_HANDSHAKE_MESSAGE_BYTES + 1);
    expect(() => clientExpectingEmpty.finish(replyWithPayload)).toThrow(
      "invalid handshake reply length",
    );
    payloadHost.destroy();

    // Wire-compatible with standard Noise_NK_25519_ChaChaPoly_SHA256 using UTF-8 prologue and empty payloads
    const utf8Prologue = new Uint8Array([
      0x70, 0x61, 0x76, 0x72, 0x61, 0x2d, 0x72, 0x65, 0x6c, 0x61, 0x79, 0x2d, 0x65, 0x32, 0x65,
      0x65, 0x2f, 0x31,
    ]);
    expect(utf8Prologue).toEqual(asciiToBytes(PAVRA_NOISE_PROLOGUE));

    const pavraClientPending = createClientHandshake(hostPublic, rng);
    const rawResponder = createNoiseResponder({
      localStatic: { secretKey: hostSecret, publicKey: hostPublic },
      prologue: utf8Prologue,
      randomBytes: rng,
    });
    expect(rawResponder.readMessage(pavraClientPending.hello)).toEqual(new Uint8Array(0));
    const rawReply = rawResponder.writeMessage(new Uint8Array(0));
    const rawRespKeys = rawResponder.split();
    const pavraClientCipher = pavraClientPending.finish(rawReply);

    const c2h = pavraClientCipher.seal(asciiToBytes("wire-c2h"));
    expect(rawRespKeys.receive.decryptWithAd(new Uint8Array(0), c2h)).toEqual(
      asciiToBytes("wire-c2h"),
    );
    const h2c = rawRespKeys.send.encryptWithAd(new Uint8Array(0), asciiToBytes("wire-h2c"));
    expect(pavraClientCipher.open(h2c)).toEqual(asciiToBytes("wire-h2c"));
    pavraClientCipher.destroy();
    rawRespKeys.send.clear();
    rawRespKeys.receive.clear();

    const rawInitiator = createNoiseInitiator({
      remoteStatic: hostPublic,
      prologue: utf8Prologue,
      randomBytes: rng,
    });
    const rawHello = rawInitiator.writeMessage(new Uint8Array(0));
    const pavraHostAccepted = acceptHostHandshake(hostSecret, rawHello, rng);
    expect(rawInitiator.readMessage(pavraHostAccepted.reply)).toEqual(new Uint8Array(0));
    const rawInitKeys = rawInitiator.split();

    const rawC2h = rawInitKeys.send.encryptWithAd(new Uint8Array(0), asciiToBytes("raw-c2h"));
    expect(pavraHostAccepted.cipher.open(rawC2h)).toEqual(asciiToBytes("raw-c2h"));
    const rawH2c = pavraHostAccepted.cipher.seal(asciiToBytes("raw-h2c"));
    expect(rawInitKeys.receive.decryptWithAd(new Uint8Array(0), rawH2c)).toEqual(
      asciiToBytes("raw-h2c"),
    );
    pavraHostAccepted.cipher.destroy();
    rawInitKeys.send.clear();
    rawInitKeys.receive.clear();
  });

  it("rejects malicious handshake frames and malicious transport ciphertexts", () => {
    const rng = makeRng("malicious");
    const hostSecret = rng(NOISE_KEY_BYTES);
    const hostPublic = noisePublicKey(hostSecret);

    // Invalid handshake sizes
    for (const badLen of [0, 1, 16, 31, 32, 47, 49, 64, 65536]) {
      expect(() => acceptHostHandshake(hostSecret, new Uint8Array(badLen), rng)).toThrow(
        "invalid handshake hello length",
      );
      const pending = createClientHandshake(hostPublic, rng);
      expect(() => pending.finish(new Uint8Array(badLen))).toThrow(
        "invalid handshake reply length",
      );
    }

    // Bit flips across ephemeral public key and AEAD tag of hello and reply
    for (const bitPos of [0, 15, 31, 32, 40, 47]) {
      const pending = createClientHandshake(hostPublic, rng);
      const tamperedHello = pending.hello.slice();
      tamperedHello[bitPos] = (tamperedHello[bitPos] ?? 0) ^ 0x80;
      expect(() => acceptHostHandshake(hostSecret, tamperedHello, rng)).toThrow(
        "authentication failed",
      );

      const accepted = acceptHostHandshake(hostSecret, pending.hello, rng);
      const tamperedReply = accepted.reply.slice();
      tamperedReply[bitPos] = (tamperedReply[bitPos] ?? 0) ^ 0x01;
      expect(() => pending.finish(tamperedReply)).toThrow("authentication failed");
      accepted.cipher.destroy();
    }

    // Tampered body, tampered tag, truncated, extended, oversized, and non-Uint8Array ciphertexts
    const maliciousCases: ReadonlyArray<(valid: Uint8Array) => Uint8Array> = [
      (valid) => {
        const copy = valid.slice();
        copy[0] = (copy[0] ?? 0) ^ 0x01;
        return copy;
      },
      (valid) => {
        const copy = valid.slice();
        copy[copy.byteLength - 1] = (copy[copy.byteLength - 1] ?? 0) ^ 0x01;
        return copy;
      },
      () => new Uint8Array(0),
      () => new Uint8Array(NOISE_TAG_BYTES - 1),
      (valid) => valid.slice(0, valid.byteLength - 1),
      (valid) => {
        const extended = new Uint8Array(valid.byteLength + 1);
        extended.set(valid);
        return extended;
      },
      () => new Uint8Array(NOISE_MAX_MESSAGE_BYTES + 1),
    ];

    for (const [index, mutate] of maliciousCases.entries()) {
      const { client, host } = establishPair(`malicious-${index}`);
      const valid = client.seal(asciiToBytes("authentic-payload"));
      const nextValid = client.seal(asciiToBytes("next-payload"));
      expect(() => host.open(mutate(valid))).toThrow();
      expect(() => host.open(valid)).toThrow("cipher destroyed");
      expect(() => host.open(nextValid)).toThrow("cipher destroyed");
      expect(() => host.seal(asciiToBytes("after-malicious"))).toThrow("cipher destroyed");
      client.destroy();
    }

    const { client, host } = establishPair("non-uint8-open");
    expect(() => host.open("not-bytes" as unknown as Uint8Array)).toThrow(
      "ciphertext must be a Uint8Array",
    );
    expect(() => host.seal(asciiToBytes("dead"))).toThrow("cipher destroyed");
    client.destroy();
  });

  it("enforces plaintext and ciphertext size limits up to 65519 bytes", () => {
    const { client, host } = establishPair("sizes");

    for (const size of [0, 1, 16, 1024, NOISE_MAX_PLAINTEXT_BYTES - 1, NOISE_MAX_PLAINTEXT_BYTES]) {
      const clientMsg = makePattern(size, size & 0xff);
      const clientCt = client.seal(clientMsg);
      expect(clientCt.byteLength).toBe(size + NOISE_TAG_BYTES);
      expect(host.open(clientCt)).toEqual(clientMsg);

      const hostMsg = makePattern(size, (size + 7) & 0xff);
      const hostCt = host.seal(hostMsg);
      expect(hostCt.byteLength).toBe(size + NOISE_TAG_BYTES);
      expect(client.open(hostCt)).toEqual(hostMsg);
    }

    // Oversized plaintext must be rejected before consuming a nonce.
    expect(() => client.seal(new Uint8Array(NOISE_MAX_PLAINTEXT_BYTES + 1))).toThrow(
      "plaintext exceeds maximum 65519 bytes",
    );
    expect(() => client.seal(new Uint8Array(70_000))).toThrow(
      "plaintext exceeds maximum 65519 bytes",
    );
    expect(() => client.seal("not-bytes" as unknown as Uint8Array)).toThrow(
      "plaintext must be a Uint8Array",
    );

    const afterOversize = asciiToBytes("still-synchronized");
    expect(host.open(client.seal(afterOversize))).toEqual(afterOversize);

    client.destroy();
    host.destroy();
  });

  it("handles destruction idempotently, preserves caller keys and subarrays, and hides internal keys", () => {
    const backing = makePattern(256, 19);
    const backingSnapshot = toHex(backing);

    const hostSecretView = backing.subarray(16, 48);
    const hostPublic = noisePublicKey(hostSecretView);
    const pinnedBacking = new Uint8Array(96);
    pinnedBacking.set(hostPublic, 24);
    const pinnedView = pinnedBacking.subarray(24, 56);
    const pinnedSnapshot = toHex(pinnedBacking);

    const rngBacking = makePattern(128, 73);
    const rngBackingSnapshot = toHex(rngBacking);
    let rngOffset = 0;
    const viewRng: RandomBytes = (length) => {
      const view = rngBacking.subarray(rngOffset, rngOffset + length);
      rngOffset += length;
      return view;
    };

    const pending = createClientHandshake(pinnedView, viewRng);
    expect(Object.keys(pending).sort()).toEqual(["finish", "hello"]);
    expect(Object.getOwnPropertySymbols(pending)).toEqual([]);
    expect(toHex(pending.hello)).not.toContain(toHex(hostPublic));
    expect(toHex(pending.hello)).not.toContain(toHex(hostSecretView));

    const helloBacking = new Uint8Array(80);
    helloBacking.set(pending.hello, 12);
    const accepted = acceptHostHandshake(hostSecretView, helloBacking.subarray(12, 60), viewRng);
    expect(Object.keys(accepted).sort()).toEqual(["cipher", "reply"]);
    expect(toHex(accepted.reply)).not.toContain(toHex(hostPublic));
    expect(toHex(accepted.reply)).not.toContain(toHex(hostSecretView));

    const replyBacking = new Uint8Array(80);
    replyBacking.set(accepted.reply, 20);
    const client = pending.finish(replyBacking.subarray(20, 68));
    expect(Object.keys(client).sort()).toEqual(["destroy", "open", "seal"]);
    expect(Object.getOwnPropertySymbols(client)).toEqual([]);

    const plaintextBacking = makePattern(64, 5);
    const plaintextSnapshot = toHex(plaintextBacking);
    const plaintextView = plaintextBacking.subarray(10, 42);
    const ct = client.seal(plaintextView);
    const ctBacking = new Uint8Array(ct.byteLength + 20);
    ctBacking.set(ct, 7);
    const opened = accepted.cipher.open(ctBacking.subarray(7, 7 + ct.byteLength));
    expect(opened).toEqual(plaintextView);

    client.destroy();
    client.destroy();
    accepted.cipher.destroy();
    accepted.cipher.destroy();

    expect(() => client.seal(new Uint8Array(1))).toThrow("cipher destroyed");
    expect(() => client.open(ct)).toThrow("cipher destroyed");
    expect(() => accepted.cipher.seal(new Uint8Array(1))).toThrow("cipher destroyed");
    expect(() => accepted.cipher.open(ct)).toThrow("cipher destroyed");

    expect(toHex(backing)).toBe(backingSnapshot);
    expect(toHex(pinnedBacking)).toBe(pinnedSnapshot);
    expect(toHex(rngBacking)).toBe(rngBackingSnapshot);
    expect(toHex(plaintextBacking)).toBe(plaintextSnapshot);

    // Mutating caller key or RNG buffers mid-handshake cannot corrupt in-flight state.
    const mutableSecret = makePattern(NOISE_KEY_BYTES, 91);
    const mutablePinned = noisePublicKey(mutableSecret);
    const sharedRngBuffer = makePattern(NOISE_KEY_BYTES, 44);
    const pendingMid = createClientHandshake(mutablePinned, () => sharedRngBuffer);
    const helloCopy = pendingMid.hello.slice();
    mutablePinned.fill(0xff);
    sharedRngBuffer.fill(0xaa);
    pendingMid.hello.fill(0x55);

    const acceptedMid = acceptHostHandshake(mutableSecret, helloCopy, makeRng("mid-host"));
    const clientMid = pendingMid.finish(acceptedMid.reply);
    expect(acceptedMid.cipher.open(clientMid.seal(asciiToBytes("isolated")))).toEqual(
      asciiToBytes("isolated"),
    );
    clientMid.destroy();
    acceptedMid.cipher.destroy();
  });

  it("validates key inputs and randomBytes contracts", () => {
    const rng = makeRng("invalid-inputs");
    const validSecret = rng(NOISE_KEY_BYTES);
    const validPublic = noisePublicKey(validSecret);

    expect(() => noisePublicKey(new Uint8Array(31))).toThrow("secret key must be 32 bytes");
    expect(() => noisePublicKey(new Uint8Array(33))).toThrow("secret key must be 32 bytes");
    expect(() => noisePublicKey(null as unknown as Uint8Array)).toThrow(
      "secret key must be 32 bytes",
    );

    expect(() => createClientHandshake(new Uint8Array(31), rng)).toThrow(
      "remote static key must be 32 bytes",
    );
    expect(() => createClientHandshake(validPublic, null as unknown as RandomBytes)).toThrow(
      "randomBytes must be a function",
    );
    expect(() => createClientHandshake(validPublic, () => new Uint8Array(31))).toThrow(
      "ephemeral secret key must be 32 bytes",
    );
    expect(() => createClientHandshake(validPublic, () => new Uint8Array(33))).toThrow(
      "ephemeral secret key must be 32 bytes",
    );
    expect(() => createClientHandshake(validPublic, () => "bad" as unknown as Uint8Array)).toThrow(
      "ephemeral secret key must be 32 bytes",
    );

    const pending = createClientHandshake(validPublic, rng);
    expect(() => acceptHostHandshake(new Uint8Array(31), pending.hello, rng)).toThrow(
      "secret key must be 32 bytes",
    );
    expect(() =>
      acceptHostHandshake(validSecret, pending.hello, null as unknown as RandomBytes),
    ).toThrow("randomBytes must be a function");
    expect(() => acceptHostHandshake(validSecret, pending.hello, () => new Uint8Array(16))).toThrow(
      "ephemeral secret key must be 32 bytes",
    );
    expect(() =>
      acceptHostHandshake(validSecret, pending.hello, () => {
        throw new Error("rng unavailable");
      }),
    ).toThrow("rng unavailable");
  });
});
