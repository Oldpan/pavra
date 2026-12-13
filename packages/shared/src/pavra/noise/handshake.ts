/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Derived from Paseo `packages/relay/src/noise/index.ts`.
 * Copyright (c) 2025-present Mohamed Boudra
 * Licensed under the Apache License, Version 2.0 (see ./LICENSE).
 *
 * Modifications for Pavra:
 * - Removed implicit `globalThis.crypto` randomness (`generateNoiseKeyPair`);
 *   ephemeral keys are created exclusively from explicitly injected `randomBytes`.
 * - Defensively copied all caller-owned static and ephemeral keys so zeroizing
 *   internal handshake state never mutates or clears caller buffers.
 * - Added fail-closed `destroy()` cleanup on handshake errors and teardown.
 */
import { x25519 } from "@noble/curves/ed25519.js";

import {
  type CipherState,
  copyBytes,
  isUint8Array,
  NOISE_KEY_BYTES,
  NOISE_MAX_MESSAGE_BYTES,
  noiseProtocolError,
} from "./cipherState.ts";
import { concat, SymmetricState } from "./symmetricState.ts";

export const NOISE_NK_PROTOCOL_NAME = "Noise_NK_25519_ChaChaPoly_SHA256";

export type RandomBytes = (length: number) => Uint8Array;

export interface NoiseKeyPair {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

export interface NoiseInitiatorOptions {
  readonly remoteStatic: Uint8Array;
  readonly prologue: Uint8Array;
  readonly randomBytes?: RandomBytes;
  /** Deterministic test-vector injection; production supplies `randomBytes`. */
  readonly ephemeral?: NoiseKeyPair;
}

export interface NoiseResponderOptions {
  readonly localStatic: NoiseKeyPair;
  readonly prologue: Uint8Array;
  readonly randomBytes?: RandomBytes;
  /** Deterministic test-vector injection; production supplies `randomBytes`. */
  readonly ephemeral?: NoiseKeyPair;
}

export interface NoiseHandshake {
  writeMessage(payload: Uint8Array): Uint8Array;
  readMessage(message: Uint8Array): Uint8Array;
  isComplete(): boolean;
  handshakeHash(): Uint8Array;
  split(): { readonly send: CipherState; readonly receive: CipherState };
  destroy(): void;
}

type Token = "e" | "es" | "ee";
const NK_MESSAGES: ReadonlyArray<ReadonlyArray<Token>> = [
  ["e", "es"],
  ["e", "ee"],
];

export function deriveNoisePublicKey(secretKey: Uint8Array): Uint8Array {
  requireKey(secretKey, "secret key");
  const secretCopy = copyBytes(secretKey);
  try {
    return copyBytes(x25519.getPublicKey(secretCopy));
  } finally {
    secretCopy.fill(0);
  }
}

export function createNoiseInitiator(options: NoiseInitiatorOptions): NoiseHandshake {
  requireKey(options.remoteStatic, "remote static key");
  requireBytes(options.prologue, "prologue");
  const ephemeral = options.ephemeral ? cloneKeyPair(options.ephemeral, "ephemeral") : null;
  if (!ephemeral && typeof options.randomBytes !== "function") {
    throw noiseProtocolError("randomBytes must be a function");
  }
  return new HandshakeState({
    initiator: true,
    prologue: options.prologue,
    s: null,
    rs: copyBytes(options.remoteStatic),
    ephemeral,
    randomBytes: options.randomBytes ?? null,
  });
}

export function createNoiseResponder(options: NoiseResponderOptions): NoiseHandshake {
  requireBytes(options.prologue, "prologue");
  const localStatic = cloneKeyPair(options.localStatic, "local static");
  const ephemeral = options.ephemeral ? cloneKeyPair(options.ephemeral, "ephemeral") : null;
  if (!ephemeral && typeof options.randomBytes !== "function") {
    localStatic.secretKey.fill(0);
    throw noiseProtocolError("randomBytes must be a function");
  }
  return new HandshakeState({
    initiator: false,
    prologue: options.prologue,
    s: localStatic,
    rs: null,
    ephemeral,
    randomBytes: options.randomBytes ?? null,
  });
}

/** Noise NK (rev 34): pre-message `<- s`, then `-> e, es` and `<- e, ee`. */
class HandshakeState implements NoiseHandshake {
  private readonly symmetric = new SymmetricState(NOISE_NK_PROTOCOL_NAME);
  private readonly initiator: boolean;
  private readonly randomBytes: RandomBytes | null;
  private s: NoiseKeyPair | null;
  private e: NoiseKeyPair | null;
  private rs: Uint8Array | null;
  private re: Uint8Array | null = null;
  private messageIndex = 0;
  private finished = false;

  constructor(params: {
    readonly initiator: boolean;
    readonly prologue: Uint8Array;
    readonly s: NoiseKeyPair | null;
    readonly rs: Uint8Array | null;
    readonly ephemeral: NoiseKeyPair | null;
    readonly randomBytes: RandomBytes | null;
  }) {
    this.initiator = params.initiator;
    this.s = params.s;
    this.rs = params.rs;
    this.e = params.ephemeral;
    this.randomBytes = params.randomBytes;
    this.symmetric.mixHash(params.prologue);
    const preMessageStatic = this.initiator ? this.rs : this.s?.publicKey;
    if (!preMessageStatic) {
      this.destroy();
      throw noiseProtocolError("missing responder static key");
    }
    this.symmetric.mixHash(preMessageStatic);
  }

  writeMessage(payload: Uint8Array): Uint8Array {
    requireBytes(payload, "handshake payload");
    const tokens = this.nextTokens(this.initiator);
    try {
      const parts: Array<Uint8Array> = [];
      for (const token of tokens) {
        switch (token) {
          case "e": {
            if (!this.e) this.e = generateEphemeralKeyPair(this.randomBytes);
            parts.push(copyBytes(this.e.publicKey));
            this.symmetric.mixHash(this.e.publicKey);
            break;
          }
          case "es":
            this.mixDh(this.initiator ? this.e : this.s, this.initiator ? this.rs : this.re);
            break;
          case "ee":
            this.mixDh(this.e, this.re);
            break;
        }
      }
      parts.push(this.symmetric.encryptAndHash(payload));
      const message = concat(...parts);
      if (message.byteLength > NOISE_MAX_MESSAGE_BYTES) {
        throw noiseProtocolError("handshake message too large");
      }
      this.advance();
      return message;
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  readMessage(message: Uint8Array): Uint8Array {
    requireBytes(message, "handshake message");
    if (message.byteLength > NOISE_MAX_MESSAGE_BYTES) {
      throw noiseProtocolError("handshake message too large");
    }
    const tokens = this.nextTokens(!this.initiator);
    try {
      let offset = 0;
      for (const token of tokens) {
        switch (token) {
          case "e": {
            if (message.byteLength < offset + NOISE_KEY_BYTES) {
              throw noiseProtocolError("handshake message truncated");
            }
            this.re = copyBytes(message.subarray(offset, offset + NOISE_KEY_BYTES));
            offset += NOISE_KEY_BYTES;
            this.symmetric.mixHash(this.re);
            break;
          }
          case "es":
            this.mixDh(this.initiator ? this.e : this.s, this.initiator ? this.rs : this.re);
            break;
          case "ee":
            this.mixDh(this.e, this.re);
            break;
        }
      }
      const payload = this.symmetric.decryptAndHash(message.subarray(offset));
      this.advance();
      return payload;
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  isComplete(): boolean {
    return this.messageIndex >= NK_MESSAGES.length;
  }

  handshakeHash(): Uint8Array {
    return this.symmetric.handshakeHash();
  }

  split(): { readonly send: CipherState; readonly receive: CipherState } {
    if (!this.isComplete()) throw noiseProtocolError("handshake incomplete");
    if (this.finished) throw noiseProtocolError("handshake already split");
    this.finished = true;
    const [c1, c2] = this.symmetric.split();
    this.wipeKeys();
    return this.initiator ? { send: c1, receive: c2 } : { send: c2, receive: c1 };
  }

  destroy(): void {
    this.finished = true;
    this.wipeKeys();
    this.symmetric.clear();
  }

  private wipeKeys(): void {
    this.e?.secretKey.fill(0);
    this.e = null;
    this.s?.secretKey.fill(0);
    this.s = null;
    this.rs?.fill(0);
    this.rs = null;
    this.re?.fill(0);
    this.re = null;
  }

  private nextTokens(expectedWriterIsInitiator: boolean): ReadonlyArray<Token> {
    if (this.isComplete() || this.finished) throw noiseProtocolError("handshake complete");
    const writerIsInitiator = this.messageIndex % 2 === 0;
    if (writerIsInitiator !== expectedWriterIsInitiator) {
      throw noiseProtocolError("handshake message out of turn");
    }
    const tokens = NK_MESSAGES[this.messageIndex];
    if (!tokens) throw noiseProtocolError("handshake complete");
    return tokens;
  }

  private advance(): void {
    this.messageIndex += 1;
  }

  private mixDh(local: NoiseKeyPair | null, remote: Uint8Array | null): void {
    if (!local || !remote) throw noiseProtocolError("missing DH key");
    let shared: Uint8Array;
    try {
      shared = x25519.getSharedSecret(local.secretKey, remote);
    } catch {
      throw noiseProtocolError("invalid DH public key");
    }
    try {
      if (isAllZero(shared)) throw noiseProtocolError("invalid DH public key");
      this.symmetric.mixKey(shared);
    } finally {
      shared.fill(0);
    }
  }
}

function generateEphemeralKeyPair(randomBytes: RandomBytes | null): NoiseKeyPair {
  if (typeof randomBytes !== "function") {
    throw noiseProtocolError("randomBytes must be a function");
  }
  const raw = randomBytes(NOISE_KEY_BYTES);
  requireKey(raw, "ephemeral secret key");
  const secretKey = copyBytes(raw);
  try {
    const publicKey = copyBytes(x25519.getPublicKey(secretKey));
    return { secretKey, publicKey };
  } catch (error) {
    secretKey.fill(0);
    throw error;
  }
}

function cloneKeyPair(pair: NoiseKeyPair, label: string): NoiseKeyPair {
  if (!pair || typeof pair !== "object") {
    throw noiseProtocolError(`${label} key pair is required`);
  }
  requireKey(pair.secretKey, `${label} secret key`);
  requireKey(pair.publicKey, `${label} public key`);
  return {
    secretKey: copyBytes(pair.secretKey),
    publicKey: copyBytes(pair.publicKey),
  };
}

function requireBytes(bytes: Uint8Array, label: string): void {
  if (!isUint8Array(bytes)) {
    throw noiseProtocolError(`${label} must be a Uint8Array`);
  }
}

function requireKey(key: Uint8Array, label: string): void {
  if (!isUint8Array(key) || key.byteLength !== NOISE_KEY_BYTES) {
    throw noiseProtocolError(`${label} must be 32 bytes`);
  }
}

function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (const byte of bytes) acc |= byte;
  return acc === 0;
}
