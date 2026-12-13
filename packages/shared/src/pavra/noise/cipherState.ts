/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Derived from Paseo `packages/relay/src/noise/cipher-state.ts`.
 * Copyright (c) 2025-present Mohamed Boudra
 * Licensed under the Apache License, Version 2.0 (see ./LICENSE).
 *
 * Modifications for Pavra:
 * - Added `NOISE_MAX_PLAINTEXT_BYTES` (65519), `NOISE_MAX_NONCE`, and pure
 *   `Uint8Array` validation/copy helpers so caller buffers are never mutated or zeroed.
 * - Replaced `class NoiseProtocolError extends Error` with `noiseProtocolError`.
 * - Wiped previous keys on re-keying and rejected short ciphertexts before AEAD decryption.
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";

export const NOISE_KEY_BYTES = 32;
export const NOISE_TAG_BYTES = 16;
export const NOISE_MAX_MESSAGE_BYTES = 65535;
export const NOISE_MAX_PLAINTEXT_BYTES = NOISE_MAX_MESSAGE_BYTES - NOISE_TAG_BYTES;
export const NOISE_MAX_NONCE = (1n << 64n) - 1n;

export function noiseProtocolError(message: string): Error {
  const error = new Error(message);
  error.name = "NoiseProtocolError";
  return error;
}

export function isUint8Array(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array ||
    (ArrayBuffer.isView(value) && value.constructor?.name === "Uint8Array")
  );
}

/** Allocates a fresh plain Uint8Array copy so Node Buffer views cannot alias caller memory. */
export function copyBytes(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

/** Noise spec §5.1 CipherState for ChaChaPoly: 4 zero bytes followed by 64-bit little-endian n. */
export class CipherState {
  private k: Uint8Array | null = null;
  private n = 0n;

  initializeKey(key: Uint8Array | null, nonce = 0n): void {
    if (nonce < 0n || nonce > NOISE_MAX_NONCE) {
      throw noiseProtocolError("invalid nonce");
    }
    if (key !== null) {
      if (!isUint8Array(key) || key.byteLength !== NOISE_KEY_BYTES) {
        throw noiseProtocolError("cipher key must be 32 bytes");
      }
      const keyCopy = copyBytes(key);
      this.k?.fill(0);
      this.k = keyCopy;
    } else {
      this.k?.fill(0);
      this.k = null;
    }
    this.n = nonce;
  }

  hasKey(): boolean {
    return this.k !== null;
  }

  nonce(): bigint {
    return this.n;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (this.k === null) return copyBytes(plaintext);
    const nonce = this.takeNonce();
    return chacha20poly1305(this.k, nonce, ad).encrypt(plaintext);
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (this.k === null) return copyBytes(ciphertext);
    if (this.n === NOISE_MAX_NONCE) throw noiseProtocolError("nonce exhausted");
    if (ciphertext.byteLength < NOISE_TAG_BYTES) {
      throw noiseProtocolError("authentication failed");
    }
    let plaintext: Uint8Array;
    try {
      plaintext = chacha20poly1305(this.k, encodeNonce(this.n), ad).decrypt(ciphertext);
    } catch {
      throw noiseProtocolError("authentication failed");
    }
    // Only a successful authentication advances the receive counter.
    this.n += 1n;
    return plaintext;
  }

  private takeNonce(): Uint8Array {
    if (this.n === NOISE_MAX_NONCE) throw noiseProtocolError("nonce exhausted");
    const nonce = encodeNonce(this.n);
    this.n += 1n;
    return nonce;
  }

  clear(): void {
    this.k?.fill(0);
    this.k = null;
    this.n = NOISE_MAX_NONCE;
  }
}

function encodeNonce(n: bigint): Uint8Array {
  const nonce = new Uint8Array(12);
  let value = n;
  for (let i = 4; i < 12; i += 1) {
    nonce[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return nonce;
}
