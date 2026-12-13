/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Derived from Paseo `packages/relay/src/noise/symmetric-state.ts`.
 * Copyright (c) 2025-present Mohamed Boudra
 * Licensed under the Apache License, Version 2.0 (see ./LICENSE).
 *
 * Modifications for Pavra:
 * - Replaced `TextEncoder` with a pure ASCII byte encoder (`asciiToBytes`) for
 *   Noise protocol names and ASCII prologues without runtime globals.
 * - Zeroed superseded chaining keys, HKDF intermediates, and derived key buffers
 *   on `mixKey`, `split`, and `clear`.
 */
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { CipherState, copyBytes, noiseProtocolError } from "./cipherState.ts";

const HASHLEN = 32;
const EMPTY = new Uint8Array(0);
const HKDF_INFO_1 = new Uint8Array([0x01]);
const HKDF_INFO_2 = new Uint8Array([0x02]);

export function asciiToBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code > 0x7f) throw noiseProtocolError("expected ASCII string");
    bytes[i] = code;
  }
  return bytes;
}

/** Noise spec §5.2 SymmetricState for SHA256 (HASHLEN 32). */
export class SymmetricState {
  readonly cipher = new CipherState();
  private ck: Uint8Array;
  private h: Uint8Array;

  constructor(protocolName: string) {
    const name = asciiToBytes(protocolName);
    if (name.byteLength <= HASHLEN) {
      this.h = new Uint8Array(HASHLEN);
      this.h.set(name);
    } else {
      this.h = sha256(name);
    }
    this.ck = copyBytes(this.h);
    this.cipher.initializeKey(null);
  }

  mixKey(inputKeyMaterial: Uint8Array): void {
    const [ck, tempK] = hkdf2(this.ck, inputKeyMaterial);
    this.ck.fill(0);
    this.ck = ck;
    this.cipher.initializeKey(tempK);
    tempK.fill(0);
  }

  mixHash(data: Uint8Array): void {
    this.h = sha256(concat(this.h, data));
  }

  handshakeHash(): Uint8Array {
    return copyBytes(this.h);
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cipher.encryptWithAd(this.h, plaintext);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.cipher.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return plaintext;
  }

  split(): [CipherState, CipherState] {
    const [k1, k2] = hkdf2(this.ck, EMPTY);
    const c1 = new CipherState();
    const c2 = new CipherState();
    try {
      c1.initializeKey(k1);
      c2.initializeKey(k2);
    } finally {
      k1.fill(0);
      k2.fill(0);
      this.ck.fill(0);
      this.cipher.clear();
    }
    return [c1, c2];
  }

  clear(): void {
    this.ck.fill(0);
    this.h.fill(0);
    this.cipher.clear();
  }
}

/** Noise spec §4.3 HKDF with two outputs: HMAC chain with 0x01 and 0x02 info bytes. */
function hkdf2(chainingKey: Uint8Array, inputKeyMaterial: Uint8Array): [Uint8Array, Uint8Array] {
  const tempKey = hmac(sha256, chainingKey, inputKeyMaterial);
  const output1 = hmac(sha256, tempKey, HKDF_INFO_1);
  const info2 = concat(output1, HKDF_INFO_2);
  try {
    const output2 = hmac(sha256, tempKey, info2);
    return [output1, output2];
  } finally {
    info2.fill(0);
    tempKey.fill(0);
  }
}

export function concat(...parts: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const part of parts) {
    total += part.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}
