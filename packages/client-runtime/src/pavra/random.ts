import type { RandomBytes } from "@t3tools/shared/pavra/noise";

export type PavraRandomBytes = RandomBytes;

const WEB_CRYPTO_MAX_CHUNK_BYTES = 65_536;

let configuredDefaultRandomBytes: PavraRandomBytes | null = null;

function validateRandomSize(size: number): void {
  if (!Number.isInteger(size) || size < 0) {
    throw new RangeError("randomBytes size must be a non-negative integer.");
  }
}

export function defaultPavraRandomBytes(size: number): Uint8Array {
  validateRandomSize(size);
  const out = new Uint8Array(size);
  if (size === 0) return out;
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") {
    throw new Error("Secure random bytes are unavailable in this runtime.");
  }
  for (let offset = 0; offset < size; offset += WEB_CRYPTO_MAX_CHUNK_BYTES) {
    const end = Math.min(size, offset + WEB_CRYPTO_MAX_CHUNK_BYTES);
    cryptoObj.getRandomValues(out.subarray(offset, end));
  }
  return out;
}

/** Splits requests above a provider limit, such as expo-crypto's 1024-byte cap. */
export function createChunkedRandomBytes(
  source: PavraRandomBytes,
  maxChunkBytes: number,
): PavraRandomBytes {
  if (!Number.isInteger(maxChunkBytes) || maxChunkBytes <= 0) {
    throw new RangeError("maxChunkBytes must be a positive integer.");
  }
  return (size: number): Uint8Array => {
    validateRandomSize(size);
    if (size === 0) return new Uint8Array(0);
    if (size <= maxChunkBytes) {
      const chunk = source(size);
      if (!(chunk instanceof Uint8Array) || chunk.byteLength !== size) {
        throw new Error("randomBytes provider returned an invalid byte count.");
      }
      return chunk;
    }
    const out = new Uint8Array(size);
    for (let offset = 0; offset < size; offset += maxChunkBytes) {
      const length = Math.min(maxChunkBytes, size - offset);
      const chunk = source(length);
      if (!(chunk instanceof Uint8Array) || chunk.byteLength !== length) {
        throw new Error("randomBytes provider returned an invalid byte count.");
      }
      out.set(chunk, offset);
    }
    return out;
  };
}

export function setDefaultPavraRandomBytes(randomBytes: PavraRandomBytes | null): void {
  configuredDefaultRandomBytes = randomBytes;
}

export function getDefaultPavraRandomBytes(): PavraRandomBytes | null {
  return configuredDefaultRandomBytes;
}

export function resolvePavraRandomBytes(randomBytes?: PavraRandomBytes): PavraRandomBytes {
  return randomBytes ?? configuredDefaultRandomBytes ?? defaultPavraRandomBytes;
}
