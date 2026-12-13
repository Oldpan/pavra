/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pavra Noise_NK_25519_ChaChaPoly_SHA256 end-to-end encryption facade.
 * Adapted from Paseo `packages/relay/src/noise/` (Copyright (c) 2025-present
 * Mohamed Boudra, Apache License, Version 2.0; see ./LICENSE and ./NOTICE).
 *
 * Modifications for Pavra:
 * - Pins Noise_NK_25519_ChaChaPoly_SHA256, UTF-8 prologue `pavra-relay-e2ee/1`,
 *   empty 48-byte handshake messages, and out-of-band host public key pinning.
 * - Enforces synchronous single-use handshakes, explicit `randomBytes` injection,
 *   65519-byte max transport plaintext, strict monotonic nonces, non-mutation of
 *   caller keys, and fail-closed cipher destruction on any `open()` failure.
 */
import {
  type CipherState,
  isUint8Array,
  NOISE_KEY_BYTES,
  NOISE_MAX_MESSAGE_BYTES,
  NOISE_MAX_PLAINTEXT_BYTES,
  NOISE_TAG_BYTES,
  noiseProtocolError,
} from "./cipherState.ts";
import {
  createNoiseInitiator,
  createNoiseResponder,
  deriveNoisePublicKey,
  NOISE_NK_PROTOCOL_NAME,
  type RandomBytes,
} from "./handshake.ts";
import { asciiToBytes } from "./symmetricState.ts";

export {
  NOISE_KEY_BYTES,
  NOISE_MAX_MESSAGE_BYTES,
  NOISE_MAX_PLAINTEXT_BYTES,
  NOISE_TAG_BYTES,
} from "./cipherState.ts";
export type { RandomBytes } from "./handshake.ts";

export const NOISE_PROTOCOL_NAME = NOISE_NK_PROTOCOL_NAME;
export const PAVRA_NOISE_PROLOGUE = "pavra-relay-e2ee/1";
export const NOISE_HANDSHAKE_MESSAGE_BYTES = NOISE_KEY_BYTES + NOISE_TAG_BYTES;

const PAVRA_PROLOGUE_BYTES = asciiToBytes(PAVRA_NOISE_PROLOGUE);
const EMPTY_BYTES = new Uint8Array(0);

export interface PavraCipher {
  seal(plaintext: Uint8Array): Uint8Array;
  open(ciphertext: Uint8Array): Uint8Array;
  destroy(): void;
}

export interface ClientHandshake {
  readonly hello: Uint8Array;
  finish(reply: Uint8Array): PavraCipher;
}

export interface HostHandshakeResult {
  readonly reply: Uint8Array;
  readonly cipher: PavraCipher;
}

export function noisePublicKey(secretKey: Uint8Array): Uint8Array {
  return deriveNoisePublicKey(secretKey);
}

export function createClientHandshake(
  pinnedPublicKey: Uint8Array,
  randomBytes: RandomBytes,
): ClientHandshake {
  const initiator = createNoiseInitiator({
    remoteStatic: pinnedPublicKey,
    prologue: PAVRA_PROLOGUE_BYTES,
    randomBytes,
  });

  let hello: Uint8Array;
  try {
    hello = initiator.writeMessage(EMPTY_BYTES);
    if (hello.byteLength !== NOISE_HANDSHAKE_MESSAGE_BYTES) {
      throw noiseProtocolError("unexpected handshake hello length");
    }
  } catch (error) {
    initiator.destroy();
    throw error;
  }

  let finished = false;
  return {
    hello,
    finish(reply: Uint8Array): PavraCipher {
      if (finished) throw noiseProtocolError("handshake already finished");
      finished = true;
      try {
        if (!isUint8Array(reply) || reply.byteLength !== NOISE_HANDSHAKE_MESSAGE_BYTES) {
          throw noiseProtocolError("invalid handshake reply length");
        }
        const payload = initiator.readMessage(reply);
        if (payload.byteLength !== 0) {
          throw noiseProtocolError("unexpected handshake payload");
        }
        const { send, receive } = initiator.split();
        return createPavraCipher(send, receive);
      } finally {
        initiator.destroy();
      }
    },
  };
}

export function acceptHostHandshake(
  secretKey: Uint8Array,
  hello: Uint8Array,
  randomBytes: RandomBytes,
): HostHandshakeResult {
  if (!isUint8Array(hello) || hello.byteLength !== NOISE_HANDSHAKE_MESSAGE_BYTES) {
    throw noiseProtocolError("invalid handshake hello length");
  }
  if (typeof randomBytes !== "function") {
    throw noiseProtocolError("randomBytes must be a function");
  }
  const publicKey = deriveNoisePublicKey(secretKey);
  const responder = createNoiseResponder({
    localStatic: { secretKey, publicKey },
    prologue: PAVRA_PROLOGUE_BYTES,
    randomBytes,
  });

  try {
    const payload = responder.readMessage(hello);
    if (payload.byteLength !== 0) {
      throw noiseProtocolError("unexpected handshake payload");
    }
    const reply = responder.writeMessage(EMPTY_BYTES);
    if (reply.byteLength !== NOISE_HANDSHAKE_MESSAGE_BYTES) {
      throw noiseProtocolError("unexpected handshake reply length");
    }
    const { send, receive } = responder.split();
    return {
      reply,
      cipher: createPavraCipher(send, receive),
    };
  } finally {
    responder.destroy();
  }
}

function createPavraCipher(send: CipherState, receive: CipherState): PavraCipher {
  let destroyed = false;

  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    send.clear();
    receive.clear();
  };

  const seal = (plaintext: Uint8Array): Uint8Array => {
    if (destroyed) throw noiseProtocolError("cipher destroyed");
    if (!isUint8Array(plaintext)) {
      throw noiseProtocolError("plaintext must be a Uint8Array");
    }
    if (plaintext.byteLength > NOISE_MAX_PLAINTEXT_BYTES) {
      throw noiseProtocolError("plaintext exceeds maximum 65519 bytes");
    }
    try {
      return send.encryptWithAd(EMPTY_BYTES, plaintext);
    } catch (error) {
      destroy();
      throw error;
    }
  };

  const open = (ciphertext: Uint8Array): Uint8Array => {
    if (destroyed) throw noiseProtocolError("cipher destroyed");
    try {
      if (!isUint8Array(ciphertext)) {
        throw noiseProtocolError("ciphertext must be a Uint8Array");
      }
      if (ciphertext.byteLength < NOISE_TAG_BYTES) {
        throw noiseProtocolError("ciphertext truncated");
      }
      if (ciphertext.byteLength > NOISE_MAX_MESSAGE_BYTES) {
        throw noiseProtocolError("ciphertext exceeds maximum 65535 bytes");
      }
      return receive.decryptWithAd(EMPTY_BYTES, ciphertext);
    } catch (error) {
      destroy();
      throw error;
    }
  };

  return { seal, open, destroy };
}
