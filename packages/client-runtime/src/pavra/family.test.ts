// oxlint-disable effecttsgo/node-builtin-import -- Test constructs a real non-WebCrypto (Hermes-equivalent) P-256 + SHA-256 + random layer.
import * as NodeCrypto from "node:crypto";
import {
  PAVRA_FAMILY_DEVICE_PATH,
  pavraFamilyProofInput,
  type PavraFamilyInvitation,
  type PavraFamilyInviteInfo,
  type PavraFamilyRequest,
  type PavraFamilySession,
} from "@t3tools/contracts/pavraFamily";
import { computeDpopJwkThumbprint, DpopPublicJwk, verifyDpopProof } from "@t3tools/shared/dpop";
import { acceptHostHandshake, noisePublicKey, type PavraCipher } from "@t3tools/shared/pavra/noise";
import {
  createPavraCodec,
  pavraHostId,
  pavraRelayOrigin,
  type PavraPacket,
} from "@t3tools/shared/pavra/relay";
import {
  getPairingTokenFromUrl,
  readHostedPairingRequest,
  readPairingAppLink,
  resolveRemotePairingTarget,
} from "@t3tools/shared/remote";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import * as DpopProof from "../relay/dpopProof.ts";
import type { PavraOuterWebSocket, PavraOuterWebSocketConstructor } from "./compat.ts";
import {
  createPavraFamilyClient,
  encodeFamilyCode,
  encodeFamilyKey,
  familyErrorCode,
  PAVRA_FAMILY_CODE_PREFIX,
  PAVRA_FAMILY_KEY_PREFIX,
  parseFamilyCode,
  parseFamilyKey,
  PavraFamilyError,
  type PavraFamilyClientOptions,
} from "./family.ts";
import { createPavraFetch } from "./fetch.ts";
import { resolvePavraRelayUrl } from "./url.ts";

const decodePublicJwkSync = Schema.decodeUnknownSync(DpopPublicJwk);

class TestKeyLoadError extends Schema.TaggedError<TestKeyLoadError>()("TestKeyLoadError", {
  message: Schema.String,
}) {}

function deterministicBytes(seedStart: number) {
  let seed = seedStart;
  return (size: number): Uint8Array => {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
      out[i] = seed & 0xff;
    }
    return out;
  };
}

function makeHost(seed: number, relayUrl = "wss://relay.example.test") {
  const secretKey = deterministicBytes(seed)(32);
  const publicKey = noisePublicKey(secretKey);
  const origin = pavraRelayOrigin(relayUrl, publicKey);
  const hostId = pavraHostId(publicKey);
  return { secretKey, publicKey, origin, hostId };
}

const HOST_A = makeHost(11);
const HOST_B = makeHost(29, "ws://127.0.0.1:4321");
const MEMBER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_MEMBER_ID = "99999999-9999-4999-8999-999999999999";
const DEVICE_ID = "22222222-2222-4222-8222-222222222222";
const DEVICE_ID_2 = "33333333-3333-4333-8333-333333333333";
const INVITE_ID = "44444444-4444-4444-8444-444444444444";
const JOIN_KEY = "a".repeat(64);
const DEVICE_KEY = "b".repeat(64);
const HOST_B_JOIN_KEY = "c".repeat(64);
const HOST_B_DEVICE_KEY = "d".repeat(64);
const NOW_UTC = "2026-12-17T14:30:00.000Z";
const LATER_UTC = "2026-12-18T14:30:00.000Z";
const SAVED_HOST_A = JSON.stringify({ origin: HOST_A.origin, deviceId: DEVICE_ID });

const JOIN_INVITATION: PavraFamilyInvitation = {
  origin: HOST_A.origin,
  key: JOIN_KEY,
  kind: "join",
  expiresAt: LATER_UTC,
};

const DEVICE_INVITATION: PavraFamilyInvitation = {
  origin: HOST_A.origin,
  key: DEVICE_KEY,
  kind: "device",
  expiresAt: LATER_UTC,
};

const HOST_B_JOIN_INVITATION: PavraFamilyInvitation = {
  origin: HOST_B.origin,
  key: HOST_B_JOIN_KEY,
  kind: "join",
  expiresAt: LATER_UTC,
};

const HOST_B_DEVICE_INVITATION: PavraFamilyInvitation = {
  origin: HOST_B.origin,
  key: HOST_B_DEVICE_KEY,
  kind: "device",
  expiresAt: LATER_UTC,
};

const DEVICE_INVITE_INFO: PavraFamilyInviteInfo = {
  id: INVITE_ID,
  kind: "device",
  memberId: MEMBER_ID,
  expiresAt: LATER_UTC,
};

function makeActiveSession(overrides?: {
  readonly deviceId?: string;
  readonly name?: string;
  readonly invites?: readonly PavraFamilyInviteInfo[];
  readonly invitation?: PavraFamilyInvitation;
  readonly devices?: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly addedAt: string;
  }>;
}): PavraFamilySession {
  const deviceId = overrides?.deviceId ?? DEVICE_ID;
  return {
    state: "active",
    deviceId,
    member: {
      id: MEMBER_ID,
      name: overrides?.name ?? "小明",
      avatar: "🐱",
      joinedAt: NOW_UTC,
      devices: overrides?.devices ?? [{ id: deviceId, label: "Mac", addedAt: NOW_UTC }],
    },
    invites: overrides?.invites ?? [],
    ...(overrides?.invitation ? { invitation: overrides.invitation } : {}),
  };
}

function makePendingSession(deviceId = DEVICE_ID): PavraFamilySession {
  return {
    state: "pending",
    deviceId,
    code: "04829173",
    expiresAt: LATER_UTC,
  };
}

async function createWebCryptoProofKey() {
  const subtle = globalThis.crypto.subtle;
  const pair = (await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const publicJwk = decodePublicJwkSync(await subtle.exportKey("jwk", pair.publicKey));
  const key: DpopProof.DpopProofKey = {
    publicJwk,
    sign: (signingInput) =>
      Effect.promise(
        async () =>
          new Uint8Array(
            await subtle.sign(
              { name: "ECDSA", hash: "SHA-256" },
              pair.privateKey,
              new Uint8Array(signingInput),
            ),
          ),
      ),
  };
  return { key, thumbprint: computeDpopJwkThumbprint(key.publicJwk) };
}

/** Mirrors mobile/Hermes: platform P-256 signing (raw r||s) and Digest/SecureRandom without WebCrypto. */
function createNonWebCryptoProofSetup() {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicJwk = decodePublicJwkSync(publicKey.export({ format: "jwk" }));
  const key: DpopProof.DpopProofKey = {
    publicJwk,
    sign: (signingInput) =>
      Effect.sync(
        () =>
          new Uint8Array(
            NodeCrypto.sign("sha256", signingInput, {
              key: privateKey,
              dsaEncoding: "ieee-p1363",
            }),
          ),
      ),
  };
  const digest = (algorithm: Digest.Algorithm, data: Uint8Array) =>
    Effect.sync(() => {
      const nodeAlg = algorithm.name.toLowerCase().replace("-", "");
      return new Uint8Array(NodeCrypto.createHash(nodeAlg).update(data).digest());
    });
  const cryptoLayer: Layer.Layer<Digest.Digest | SecureRandom.SecureRandom> = Layer.mergeAll(
    Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => new Uint8Array(NodeCrypto.randomBytes(size))),
    ),
    Layer.succeed(
      Digest.Digest,
      Digest.Digest.of({
        digest,
        digestHex: Effect.fn("Digest.Digest.digestHex")((algorithm, data) =>
          Effect.map(digest(algorithm, data), Hex.encode),
        ),
      }),
    ),
  );
  return { key, thumbprint: computeDpopJwkThumbprint(publicJwk), cryptoLayer };
}

function createMemoryStorage(initial: string | null = null) {
  let current = initial;
  const writes: Array<string | null> = [];
  return {
    get value() {
      return current;
    },
    writes,
    read: async () => current,
    write: async (value: string | null) => {
      writes.push(value);
      current = value;
    },
  };
}

function makeTestClient(
  key: DpopProof.DpopProofKey,
  storage: Pick<ReturnType<typeof createMemoryStorage>, "read" | "write">,
  fetchImpl?: typeof globalThis.fetch,
  extra?: Partial<Omit<PavraFamilyClientOptions, "loadKey" | "read" | "write" | "fetch">>,
) {
  return createPavraFamilyClient({
    loadKey: () => Effect.succeed(key),
    read: storage.read,
    write: storage.write,
    retryDelayMs: 0,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
    ...extra,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function extractProofPayload(proof: string): {
  readonly jti: string;
  readonly iat: number;
  readonly htm: string;
  readonly htu: string;
  readonly ath?: string;
} {
  const parts = proof.split(".");
  return JSON.parse(new TextDecoder().decode(Result.getOrThrow(Base64Url.decode(parts[1]!))));
}

function expectValidProof(input: {
  readonly proof: string;
  readonly url: string;
  readonly body: string;
  readonly thumbprint: string;
}) {
  const payload = extractProofPayload(input.proof);
  expect(
    verifyDpopProof({
      proof: input.proof,
      method: "POST",
      url: input.url,
      expectedThumbprint: input.thumbprint,
      expectedAccessToken: pavraFamilyProofInput(input.body),
      nowEpochSeconds: payload.iat,
    }),
  ).toMatchObject({ ok: true, thumbprint: input.thumbprint });
  return payload;
}

function assertErrorSanitized(
  error: unknown,
  expectedCode: string,
  forbiddenSubstrings: readonly string[],
): void {
  expect(error).toBeInstanceOf(PavraFamilyError);
  expect(familyErrorCode(error)).toBe(expectedCode);
  const err = error as PavraFamilyError & { readonly cause?: unknown };
  expect(err.cause).toBeUndefined();
  const text = `${String(err)} ${JSON.stringify(err)}`;
  for (const secret of forbiddenSubstrings) {
    expect(text).not.toContain(secret);
  }
}

async function withDisabledWebCrypto<T>(fn: () => Promise<T>): Promise<T> {
  const originalSubtle = Object.getOwnPropertyDescriptor(globalThis.crypto, "subtle");
  const originalGetRandomValues = Object.getOwnPropertyDescriptor(
    globalThis.crypto,
    "getRandomValues",
  );
  Object.defineProperty(globalThis.crypto, "subtle", {
    value: undefined,
    configurable: true,
  });
  Object.defineProperty(globalThis.crypto, "getRandomValues", {
    value: () => {
      throw new Error("WebCrypto getRandomValues must not be called when cryptoLayer is injected");
    },
    configurable: true,
  });
  try {
    return await fn();
  } finally {
    if (originalSubtle) {
      Object.defineProperty(globalThis.crypto, "subtle", originalSubtle);
    } else {
      Reflect.deleteProperty(globalThis.crypto, "subtle");
    }
    if (originalGetRandomValues) {
      Object.defineProperty(globalThis.crypto, "getRandomValues", originalGetRandomValues);
    } else {
      Reflect.deleteProperty(globalThis.crypto, "getRandomValues");
    }
  }
}

function createLoopbackPavraOuterWebSocket(
  hostSecretKey: Uint8Array,
  onHttpRequest: (req: {
    readonly method: string;
    readonly path: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: Uint8Array;
  }) => { readonly status: number; readonly body: string },
): PavraOuterWebSocketConstructor {
  const hostRandom = deterministicBytes(99);
  return class LoopbackOuterWebSocket implements PavraOuterWebSocket {
    readonly url: string;
    readonly protocols: string | string[] | undefined;
    binaryType = "blob";
    readyState = 0;
    bufferedAmount = 0;
    readonly #listeners = new Map<string, Set<(event: unknown) => void>>();
    #cipher: PavraCipher | null = null;
    #codec: ReturnType<typeof createPavraCodec> | null = null;
    #pendingMeta: Extract<PavraPacket, { readonly type: "http" }> | null = null;

    constructor(url: string | URL, protocols?: string | string[]) {
      this.url = String(url);
      this.protocols = protocols;
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.#emit("open", {});
      });
    }

    addEventListener(
      type: "open" | "message" | "error" | "close",
      listener: (event: unknown) => void,
      options?: { readonly once?: boolean },
    ): void {
      const wrapped =
        options?.once === true
          ? (event: unknown) => {
              this.removeEventListener(type, wrapped);
              listener(event);
            }
          : listener;
      const set = this.#listeners.get(type) ?? new Set();
      set.add(wrapped);
      this.#listeners.set(type, set);
    }

    removeEventListener(
      type: "open" | "message" | "error" | "close",
      listener: (event: unknown) => void,
    ): void {
      this.#listeners.get(type)?.delete(listener);
    }

    send(data: string | Uint8Array): void {
      if (!(data instanceof Uint8Array)) return;
      if (this.#cipher === null) {
        const handshake = acceptHostHandshake(hostSecretKey, data, hostRandom);
        this.#cipher = handshake.cipher;
        this.#codec = createPavraCodec(this.#cipher);
        queueMicrotask(() => this.#emit("message", { data: handshake.reply }));
        return;
      }
      const packet = this.#codec!.push(data);
      if (packet === null) return;
      if (packet.type === "http") {
        if (packet.size === 0) {
          this.#respond(packet, new Uint8Array(0));
        } else {
          this.#pendingMeta = packet;
        }
        return;
      }
      if (packet.type === "binary" && this.#pendingMeta !== null) {
        const meta = this.#pendingMeta;
        this.#pendingMeta = null;
        this.#respond(meta, packet.data);
      }
    }

    close(): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.#cipher?.destroy();
      this.#emit("close", { code: 1000, reason: "" });
    }

    #respond(meta: Extract<PavraPacket, { readonly type: "http" }>, body: Uint8Array) {
      const reply = onHttpRequest({
        method: meta.method,
        path: meta.path,
        headers: meta.headers,
        body,
      });
      const responseBytes = new TextEncoder().encode(reply.body);
      const frames: Array<Uint8Array> = [
        ...this.#codec!.encode({
          type: "response",
          status: reply.status,
          headers: { "content-type": "application/json" },
          size: responseBytes.byteLength,
        }),
      ];
      if (responseBytes.byteLength > 0) {
        frames.push(...this.#codec!.encode({ type: "binary", data: responseBytes }));
      }
      queueMicrotask(() => {
        for (const frame of frames) {
          this.#emit("message", { data: frame });
        }
      });
    }

    #emit(type: string, event: unknown) {
      for (const listener of Array.from(this.#listeners.get(type) ?? [])) {
        listener(event);
      }
    }
  };
}

describe("Pavra family key and code encoding", () => {
  it("keeps family keys incompatible with ordinary server pairing and vice versa", () => {
    const encoded = encodeFamilyKey(JOIN_INVITATION);
    expect(encoded.startsWith(PAVRA_FAMILY_KEY_PREFIX)).toBe(true);
    expect(encoded).not.toContain("://");
    expect(encoded).not.toContain(".pavra.invalid");
    expect(encoded).not.toContain("token=");
    expect(URL.canParse(encoded)).toBe(false);

    expect(() => resolveRemotePairingTarget({ pairingUrl: encoded })).toThrow();
    expect(readPairingAppLink(encoded)).toBeNull();
    expect(resolvePavraRelayUrl(encoded, "http")).toBeNull();
    expect(getPairingTokenFromUrl(new URL(`https://example.test/${encoded}`))).toBeNull();
    expect(readHostedPairingRequest(new URL(`https://example.test/${encoded}`))).toBeNull();

    for (const ordinary of [
      `${HOST_A.origin}/pair#token=${JOIN_KEY}`,
      `${HOST_A.origin}/pair?token=${JOIN_KEY}`,
      `pavra-next://pair?pairingUrl=${encodeURIComponent(`${HOST_A.origin}/pair#token=${JOIN_KEY}`)}`,
      `https://app.t3.codes/?host=${encodeURIComponent(HOST_A.origin)}&token=${JOIN_KEY}`,
      encodeFamilyCode("12345678"),
    ]) {
      expect(parseFamilyKey(ordinary)).toBeNull();
    }
  });

  it("enforces strict decoding and pinned virtual relay origin validation on family keys", () => {
    const encodedJoin = encodeFamilyKey(JOIN_INVITATION);
    expect(parseFamilyKey(`  ${encodedJoin}\n`)).toEqual(JOIN_INVITATION);
    expect(parseFamilyKey(encodeFamilyKey(HOST_B_DEVICE_INVITATION))).toEqual(
      HOST_B_DEVICE_INVITATION,
    );

    const rawPayload = (value: unknown) =>
      `${PAVRA_FAMILY_KEY_PREFIX}${Base64Url.encode(new TextEncoder().encode(JSON.stringify(value)))}`;

    const forbiddenWsEndpointHex = Array.from(
      new TextEncoder().encode("0relay.example.test:8080"),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    const keyHex = Array.from(HOST_A.publicKey, (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
    const forbiddenWsOrigin = `https://${keyHex.slice(0, 32)}.${keyHex.slice(32)}.${forbiddenWsEndpointHex}.pavra.invalid`;

    for (const invalidRaw of [
      "",
      PAVRA_FAMILY_KEY_PREFIX,
      encodedJoin.toLowerCase(),
      PAVRA_FAMILY_KEY_PREFIX +
        Base64Url.encode(new TextEncoder().encode("\uFEFF" + JSON.stringify(JOIN_INVITATION))),
      `${encodedJoin}=`,
      `${encodedJoin}.extra`,
      `${PAVRA_FAMILY_KEY_PREFIX}${Base64Url.encode(new Uint8Array([0xff, 0xfe]))}`,
      rawPayload(["array"]),
      rawPayload({ ...JOIN_INVITATION, extra: "forged" }),
      rawPayload({ ...JOIN_INVITATION, host: "https://evil.example" }),
      rawPayload({ ...JOIN_INVITATION, origin: "https://evil.example" }),
      rawPayload({ ...JOIN_INVITATION, origin: `${HOST_A.origin}/api/pavra/family/device` }),
      rawPayload({ ...JOIN_INVITATION, origin: `${HOST_A.origin}:443` }),
      rawPayload({ ...JOIN_INVITATION, origin: forbiddenWsOrigin }),
      rawPayload({ ...JOIN_INVITATION, key: "A".repeat(64) }),
      rawPayload({ ...JOIN_INVITATION, kind: "owner" }),
      rawPayload({ ...JOIN_INVITATION, expiresAt: "2026-02-30T00:00:00.000Z" }),
    ]) {
      expect(parseFamilyKey(invalidRaw)).toBeNull();
    }

    expect(() => encodeFamilyKey({ ...JOIN_INVITATION, origin: "https://evil.example" })).toThrow(
      PavraFamilyError,
    );
    expect(() => encodeFamilyKey({ ...JOIN_INVITATION, origin: forbiddenWsOrigin })).toThrow(
      PavraFamilyError,
    );
  });

  it("encodes and strictly parses confirmation codes for QR and manual 8-digit entry", () => {
    const qr = encodeFamilyCode("01234567");
    expect(qr).toBe(`${PAVRA_FAMILY_CODE_PREFIX}01234567`);
    expect(URL.canParse(qr)).toBe(false);
    expect(parseFamilyCode(qr)).toBe("01234567");
    expect(parseFamilyCode(`  ${qr}\n`)).toBe("01234567");
    expect(parseFamilyCode("01234567")).toBe("01234567");
    expect(parseFamilyCode("  0123 4567  ")).toBe("01234567");
    expect(parseFamilyCode("0123-4567")).toBe("01234567");

    for (const invalidCode of [
      "",
      "1234567",
      "123456789",
      "1234567a",
      "０１２３４５６７",
      "-12345678",
      "1234  5678",
      qr.toLowerCase(),
      `${PAVRA_FAMILY_CODE_PREFIX}1234 5678`,
      `${PAVRA_FAMILY_KEY_PREFIX}12345678`,
      encodeFamilyKey(JOIN_INVITATION),
      "https://example.test/12345678",
    ]) {
      expect(parseFamilyCode(invalidCode)).toBeNull();
    }

    expect(() => encodeFamilyCode("1234567")).toThrow(PavraFamilyError);
    expect(() => encodeFamilyCode("1234 5678")).toThrow(PavraFamilyError);
  });
});

describe("Pavra family DPoP signing, transport, and crypto layers", () => {
  it("binds every request action to its DPoP proof, omits cookies/bearer auth, and persists only origin and deviceId", async () => {
    const { key, thumbprint } = await createWebCryptoProofKey();
    const storage = createMemoryStorage();
    const seenRequests: Array<{
      readonly url: string;
      readonly method: string;
      readonly headers: Headers;
      readonly body: string;
      readonly init: RequestInit | undefined;
    }> = [];

    const client = makeTestClient(key, storage, (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      seenRequests.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ""),
        init,
      });
      return jsonResponse(makeActiveSession());
    }) as typeof globalThis.fetch);

    const session = await client.join(JOIN_INVITATION, {
      name: "  小明  ",
      avatar: "🐱",
      label: "  Mac  ",
    });
    expect(session.state).toBe("active");
    expect(seenRequests).toHaveLength(1);

    const captured = seenRequests[0]!;
    const expectedUrl = `${HOST_A.origin}${PAVRA_FAMILY_DEVICE_PATH}`;
    expect(captured.url).toBe(expectedUrl);
    expect(captured.method).toBe("POST");
    expect(captured.init?.credentials).toBe("omit");
    expect(captured.init?.redirect).toBe("error");
    expect(captured.init?.cache).toBe("no-store");
    expect(captured.headers.get("authorization")).toBeNull();
    expect(captured.headers.get("content-type")).toBe("application/json");

    expect(JSON.parse(captured.body) as PavraFamilyRequest).toEqual({
      hostId: HOST_A.hostId,
      command: {
        action: "join",
        key: JOIN_KEY,
        name: "小明",
        avatar: "🐱",
        label: "Mac",
      },
    });

    const dpop = captured.headers.get("dpop")!;
    const proofPayload = expectValidProof({
      proof: dpop,
      url: expectedUrl,
      body: captured.body,
      thumbprint,
    });

    const tamperedBody = captured.body.replace("小明", "站主");
    expect(
      verifyDpopProof({
        proof: dpop,
        method: "POST",
        url: expectedUrl,
        expectedThumbprint: thumbprint,
        expectedAccessToken: pavraFamilyProofInput(tamperedBody),
        nowEpochSeconds: proofPayload.iat,
      }),
    ).toMatchObject({ ok: false, code: "access_token_hash_mismatch" });

    expect(storage.writes).toEqual([SAVED_HOST_A]);
    for (const written of storage.writes) {
      expect(written).not.toContain(JOIN_KEY);
      expect(written).not.toContain("小明");
      expect(written).not.toContain("🐱");
      expect(written).not.toContain("Mac");
      expect(written).not.toContain(dpop);
    }
  });

  it("delivers authenticated member commands over real Pavra Noise NK fetch", async () => {
    const { key, thumbprint } = await createWebCryptoProofKey();
    const storage = createMemoryStorage(SAVED_HOST_A);
    let encryptedPath = "";
    let encryptedDpop = "";
    let encryptedBody = "";

    const pavraFetch = createPavraFetch({
      WebSocket: createLoopbackPavraOuterWebSocket(HOST_A.secretKey, (req) => {
        encryptedPath = req.path;
        encryptedDpop = req.headers.dpop ?? "";
        encryptedBody = new TextDecoder().decode(req.body);
        return { status: 200, body: JSON.stringify(makeActiveSession({ name: "更新昵称" })) };
      }),
      randomBytes: deterministicBytes(77),
    });

    const updated = await makeTestClient(key, storage, pavraFetch).send({
      action: "profile",
      deviceId: DEVICE_ID,
      name: "更新昵称",
      avatar: "🌻",
    });
    expect(updated.state).toBe("active");
    expect(encryptedPath).toBe(PAVRA_FAMILY_DEVICE_PATH);
    expectValidProof({
      proof: encryptedDpop,
      url: `${HOST_A.origin}${PAVRA_FAMILY_DEVICE_PATH}`,
      body: encryptedBody,
      thumbprint,
    });
  });

  it("signs valid DPoP proofs via an injected non-WebCrypto layer when SubtleCrypto is absent (Hermes)", async () => {
    const { key, thumbprint, cryptoLayer } = createNonWebCryptoProofSetup();
    const storage = createMemoryStorage();
    let capturedProof = "";
    let capturedBody = "";

    const client = makeTestClient(
      key,
      storage,
      (async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedProof = new Headers(init?.headers).get("dpop") ?? "";
        capturedBody = String(init?.body ?? "");
        return jsonResponse(makePendingSession());
      }) as typeof globalThis.fetch,
      { cryptoLayer },
    );

    const session = await withDisabledWebCrypto(() => client.claim(DEVICE_INVITATION, "Android"));
    expect(session.state).toBe("pending");

    expectValidProof({
      proof: capturedProof,
      url: `${HOST_A.origin}${PAVRA_FAMILY_DEVICE_PATH}`,
      body: capturedBody,
      thumbprint,
    });

    expect(storage.writes).toEqual([SAVED_HOST_A]);
    expect(storage.value).not.toContain("04829173");
    expect(storage.value).not.toContain(DEVICE_KEY);
  });

  it("fails safely with unavailable and zero secret leakage when the default WebCrypto layer runs without SubtleCrypto", async () => {
    const { key } = createNonWebCryptoProofSetup();
    const storage = createMemoryStorage();
    let fetchCount = 0;

    const client = makeTestClient(key, storage, (async () => {
      fetchCount += 1;
      return jsonResponse(makePendingSession());
    }) as typeof globalThis.fetch);

    const error = await withDisabledWebCrypto(() =>
      client.claim(DEVICE_INVITATION, "Android").catch((err: unknown) => err),
    );
    assertErrorSanitized(error, "unavailable", [DEVICE_KEY, HOST_A.origin]);
    expect(fetchCount).toBe(0);
    expect(storage.value).toBeNull();
  });
});

describe("Pavra family retries, timeouts, and offline recovery", () => {
  it("retries idempotent join with a fresh DPoP jti after a transport disconnect", async () => {
    const { key, thumbprint } = await createWebCryptoProofKey();
    const storage = createMemoryStorage();
    const seenJtis: Array<string> = [];
    let attempt = 0;

    const client = makeTestClient(key, storage, (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      attempt += 1;
      const dpop = new Headers(init?.headers).get("dpop")!;
      const body = String(init?.body ?? "");
      seenJtis.push(
        expectValidProof({
          proof: dpop,
          url: `${HOST_A.origin}${PAVRA_FAMILY_DEVICE_PATH}`,
          body,
          thumbprint,
        }).jti,
      );
      if (attempt === 1) {
        throw new TypeError("pavra relay closed before HTTP response completed");
      }
      return jsonResponse(makeActiveSession());
    }) as typeof globalThis.fetch);

    const joined = await client.join(JOIN_INVITATION, {
      name: "小明",
      avatar: "🐱",
      label: "Mac",
    });
    expect(joined.state).toBe("active");
    expect(attempt).toBe(2);
    expect(seenJtis).toHaveLength(2);
    expect(seenJtis[0]).not.toBe(seenJtis[1]);
  });

  it("allows safe retry with the same proof key and invitation after a full disconnect or failed storage write", async () => {
    const { key, thumbprint } = await createWebCryptoProofKey();
    const storage = createMemoryStorage();
    let failWriteOnce = true;
    let attempt = 0;

    const client = makeTestClient(
      key,
      {
        read: storage.read,
        write: async (value) => {
          if (failWriteOnce && value !== null) {
            failWriteOnce = false;
            throw new Error("disk temporarily full");
          }
          await storage.write(value);
        },
      },
      (async (_input: RequestInfo | URL, init?: RequestInit) => {
        attempt += 1;
        expectValidProof({
          proof: new Headers(init?.headers).get("dpop")!,
          url: `${HOST_A.origin}${PAVRA_FAMILY_DEVICE_PATH}`,
          body: String(init?.body ?? ""),
          thumbprint,
        });
        if (attempt <= 2) throw new TypeError("network down after server committed");
        return jsonResponse(makeActiveSession());
      }) as typeof globalThis.fetch,
    );

    const firstErr = await client
      .join(JOIN_INVITATION, { name: "小明", avatar: "🐱", label: "Mac" })
      .catch((error: unknown) => error);
    assertErrorSanitized(firstErr, "unavailable", [JOIN_KEY]);
    expect(attempt).toBe(2);
    expect(storage.value).toBeNull();

    const writeErr = await client
      .join(JOIN_INVITATION, { name: "小明", avatar: "🐱", label: "Mac" })
      .catch((error: unknown) => error);
    assertErrorSanitized(writeErr, "unavailable", [JOIN_KEY, "disk temporarily full"]);
    expect(attempt).toBe(3);
    expect(storage.value).toBeNull();

    const recovered = await client.join(JOIN_INVITATION, {
      name: "小明",
      avatar: "🐱",
      label: "Mac",
    });
    expect(recovered).toEqual(makeActiveSession());
    expect(attempt).toBe(4);
    expect(storage.value).toBe(SAVED_HOST_A);

    // Same safe retry guarantee applies to claim recovery after full network disconnect.
    const claimStorage = createMemoryStorage();
    let claimAttempts = 0;
    const claimClient = makeTestClient(key, claimStorage, (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      claimAttempts += 1;
      expectValidProof({
        proof: new Headers(init?.headers).get("dpop")!,
        url: `${HOST_A.origin}${PAVRA_FAMILY_DEVICE_PATH}`,
        body: String(init?.body ?? ""),
        thumbprint,
      });
      if (claimAttempts <= 2) throw new TypeError("offline");
      return jsonResponse(makePendingSession());
    }) as typeof globalThis.fetch);

    const claimErr = await claimClient.claim(DEVICE_INVITATION, "Mac").catch((e: unknown) => e);
    assertErrorSanitized(claimErr, "unavailable", [DEVICE_KEY]);
    expect(claimStorage.value).toBeNull();
    expect(await claimClient.claim(DEVICE_INVITATION, "Mac")).toEqual(makePendingSession());
    expect(claimAttempts).toBe(3);
    expect(claimStorage.value).toBe(SAVED_HOST_A);
  });

  it("preserves stored location while offline and does not auto-retry non-idempotent confirm or inviteDevice", async () => {
    const { key } = await createWebCryptoProofKey();
    const storage = createMemoryStorage(SAVED_HOST_A);

    let offlineCalls = 0;
    const offlineClient = makeTestClient(key, storage, (async () => {
      offlineCalls += 1;
      throw new TypeError("Failed to fetch");
    }) as typeof globalThis.fetch);

    const offlineError = await offlineClient.restore().catch((error: unknown) => error);
    expect(familyErrorCode(offlineError)).toBe("unavailable");
    expect(offlineCalls).toBe(2);
    expect(storage.value).toBe(SAVED_HOST_A);

    let confirmCalls = 0;
    const confirmClient = makeTestClient(key, storage, (async () => {
      confirmCalls += 1;
      throw new TypeError("connection reset");
    }) as typeof globalThis.fetch);
    const confirmErr = await confirmClient
      .send({ action: "confirm", deviceId: DEVICE_ID, code: "12345678" })
      .catch((error: unknown) => error);
    assertErrorSanitized(confirmErr, "unavailable", ["12345678", "connection reset"]);
    expect(confirmCalls).toBe(1);

    let inviteCalls = 0;
    const inviteClient = makeTestClient(key, storage, (async () => {
      inviteCalls += 1;
      throw new TypeError("connection reset");
    }) as typeof globalThis.fetch);
    const inviteErr = await inviteClient
      .send({ action: "inviteDevice", deviceId: DEVICE_ID })
      .catch((error: unknown) => error);
    expect(familyErrorCode(inviteErr)).toBe("unavailable");
    expect(inviteCalls).toBe(1);
    expect(storage.value).toBe(SAVED_HOST_A);
  });

  it("aborts stalled fetches on timeout and classifies as unavailable without wiping storage", async () => {
    const { key } = await createWebCryptoProofKey();
    const storage = createMemoryStorage(SAVED_HOST_A);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let abortedCount = 0;
      const attempt1 = deferred<void>();
      const attempt2 = deferred<void>();
      const timeoutClient = makeTestClient(
        key,
        storage,
        ((_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            if (abortedCount === 0) attempt1.resolve();
            else attempt2.resolve();
            init?.signal?.addEventListener(
              "abort",
              () => {
                abortedCount += 1;
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          })) as typeof globalThis.fetch,
        { timeoutMs: 500 },
      );
      const pendingTimeout = timeoutClient.restore().catch((error: unknown) => error);
      await attempt1.promise;
      await vi.advanceTimersByTimeAsync(500);
      await attempt2.promise;
      await vi.advanceTimersByTimeAsync(500);
      const timeoutErr = await pendingTimeout;
      expect(familyErrorCode(timeoutErr)).toBe("unavailable");
      expect(abortedCount).toBe(2);
      expect(storage.value).toBe(SAVED_HOST_A);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Pavra family existing location and join/claim concurrency guards", () => {
  it("refuses another coordinator's invitation with conflict without dialing or overwriting a valid location until logout", async () => {
    const { key } = await createWebCryptoProofKey();
    const storage = createMemoryStorage(SAVED_HOST_A);
    const dialedOrigins: Array<string> = [];

    const client = makeTestClient(key, storage, (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const parsed = JSON.parse(String(init?.body ?? "")) as PavraFamilyRequest;
      dialedOrigins.push(new URL(String(input)).origin);
      if (parsed.command.action === "logout") {
        return jsonResponse({ state: "signedOut" });
      }
      return jsonResponse(makeActiveSession({ deviceId: DEVICE_ID_2, name: "新家" }));
    }) as typeof globalThis.fetch);

    const joinHostBErr = await client
      .join(HOST_B_JOIN_INVITATION, { name: "新家", avatar: "🐼", label: "Mac" })
      .catch((error: unknown) => error);
    assertErrorSanitized(joinHostBErr, "conflict", [HOST_B_JOIN_KEY, HOST_B.origin]);

    const claimHostBErr = await client
      .claim(HOST_B_DEVICE_INVITATION, "Mac")
      .catch((error: unknown) => error);
    assertErrorSanitized(claimHostBErr, "conflict", [HOST_B_DEVICE_KEY, HOST_B.origin]);

    const sameHostErr = await client
      .join(JOIN_INVITATION, { name: "小明", avatar: "🐱", label: "Mac" })
      .catch((error: unknown) => error);
    assertErrorSanitized(sameHostErr, "conflict", [JOIN_KEY]);

    expect(dialedOrigins).toEqual([]);
    expect(storage.value).toBe(SAVED_HOST_A);

    expect(await client.send({ action: "logout", deviceId: DEVICE_ID })).toEqual({
      state: "signedOut",
    });
    expect(storage.value).toBeNull();

    const joinedNew = await client.join(HOST_B_JOIN_INVITATION, {
      name: "新家",
      avatar: "🐼",
      label: "Mac",
    });
    expect(joinedNew.state).toBe("active");
    expect(dialedOrigins).toEqual([HOST_A.origin, HOST_B.origin]);
    expect(storage.value).toBe(JSON.stringify({ origin: HOST_B.origin, deviceId: DEVICE_ID_2 }));
  });

  it("rejects overlapping join/claim calls with conflict so only one identity is requested and persisted", async () => {
    const { key } = await createWebCryptoProofKey();
    const storage = createMemoryStorage();
    const joinAStarted = deferred<void>();
    const slowJoinA = deferred<Response>();
    let joinASignalAborted = false;
    const requestedHosts: Array<string> = [];

    const client = makeTestClient(key, storage, (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const parsed = JSON.parse(String(init?.body ?? "")) as PavraFamilyRequest;
      requestedHosts.push(parsed.hostId);
      init?.signal?.addEventListener("abort", () => {
        joinASignalAborted = true;
      });
      joinAStarted.resolve();
      return slowJoinA.promise;
    }) as typeof globalThis.fetch);

    const joinAPromise = client.join(JOIN_INVITATION, {
      name: "HostA",
      avatar: null,
      label: "Mac",
    });
    await joinAStarted.promise;

    const overlappingJoinErr = await client
      .join(HOST_B_JOIN_INVITATION, {
        name: "HostB",
        avatar: "🦊",
        label: "Mac",
      })
      .catch((error: unknown) => error);
    assertErrorSanitized(overlappingJoinErr, "conflict", [HOST_B_JOIN_KEY]);

    const overlappingClaimErr = await client
      .claim(DEVICE_INVITATION, "Mac")
      .catch((error: unknown) => error);
    assertErrorSanitized(overlappingClaimErr, "conflict", [DEVICE_KEY]);

    expect(joinASignalAborted).toBe(false);
    expect(requestedHosts).toEqual([HOST_A.hostId]);

    slowJoinA.resolve(jsonResponse(makeActiveSession({ deviceId: DEVICE_ID, name: "HostA" })));
    expect((await joinAPromise).state).toBe("active");
    expect(requestedHosts).toEqual([HOST_A.hostId]);
    expect(storage.value).toBe(SAVED_HOST_A);
  });
});

describe("Pavra family race conditions, revocation, and invitation secrecy", () => {
  it("prevents stale profile responses from resurrecting state after concurrent revocation", async () => {
    const { key } = await createWebCryptoProofKey();
    const storage = createMemoryStorage(SAVED_HOST_A);
    const profileStarted = deferred<void>();
    const slowProfile = deferred<Response>();

    const client = makeTestClient(key, storage, (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const parsed = JSON.parse(String(init?.body ?? "")) as PavraFamilyRequest;
      if (parsed.command.action === "profile") {
        profileStarted.resolve();
        return slowProfile.promise;
      }
      return jsonResponse({ error: "revoked" }, 403);
    }) as typeof globalThis.fetch);

    const profilePromise = client
      .send({ action: "profile", deviceId: DEVICE_ID, name: "Stale", avatar: null })
      .catch((error: unknown) => error);
    await profileStarted.promise;

    expect(familyErrorCode(await client.restore().catch((error: unknown) => error))).toBe(
      "revoked",
    );
    expect(storage.value).toBeNull();

    slowProfile.resolve(jsonResponse(makeActiveSession({ name: "Stale" })));
    expect(familyErrorCode(await profilePromise)).toBe("revoked");
    expect(storage.value).toBeNull();
  });

  it("prevents stale restore responses from resurrecting state after concurrent logout", async () => {
    const { key } = await createWebCryptoProofKey();
    const storage = createMemoryStorage(SAVED_HOST_A);
    const restoreStarted = deferred<void>();
    const slowRestore = deferred<Response>();

    const client = makeTestClient(key, storage, (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const parsed = JSON.parse(String(init?.body ?? "")) as PavraFamilyRequest;
      if (parsed.command.action === "status") {
        restoreStarted.resolve();
        return slowRestore.promise;
      }
      return jsonResponse({ state: "signedOut" });
    }) as typeof globalThis.fetch);

    const restorePromise = client.restore();
    await restoreStarted.promise;

    expect(await client.send({ action: "logout", deviceId: DEVICE_ID })).toEqual({
      state: "signedOut",
    });
    expect(storage.value).toBeNull();

    slowRestore.resolve(jsonResponse(makeActiveSession()));
    expect(await restorePromise).toEqual({ state: "signedOut" });
    expect(storage.value).toBeNull();
  });

  it("prevents a late old-origin revocation after logout and new join from wiping the new location", async () => {
    const { key } = await createWebCryptoProofKey();
    const storage = createMemoryStorage(SAVED_HOST_A);
    const restoreStarted = deferred<void>();
    const slowOldRestore = deferred<Response>();

    const client = makeTestClient(key, storage, (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const parsed = JSON.parse(String(init?.body ?? "")) as PavraFamilyRequest;
      if (parsed.command.action === "status") {
        restoreStarted.resolve();
        return slowOldRestore.promise;
      }
      if (parsed.command.action === "logout") {
        return jsonResponse({ state: "signedOut" });
      }
      return jsonResponse(makeActiveSession({ deviceId: DEVICE_ID_2, name: "新家" }));
    }) as typeof globalThis.fetch);

    const oldRestorePromise = client.restore();
    await restoreStarted.promise;

    expect(await client.send({ action: "logout", deviceId: DEVICE_ID })).toEqual({
      state: "signedOut",
    });
    const joinedNew = await client.join(HOST_B_JOIN_INVITATION, {
      name: "新家",
      avatar: "🐼",
      label: "Mac",
    });
    expect(joinedNew.state).toBe("active");
    expect(storage.value).toBe(JSON.stringify({ origin: HOST_B.origin, deviceId: DEVICE_ID_2 }));

    slowOldRestore.resolve(jsonResponse({ error: "revoked" }, 403));
    expect(await oldRestorePromise).toEqual(joinedNew);
    expect(storage.value).toBe(JSON.stringify({ origin: HOST_B.origin, deviceId: DEVICE_ID_2 }));
  });

  it("reconciles stale restore with newer profile edits without resurrecting old nickname", async () => {
    const { key } = await createWebCryptoProofKey();
    const storage = createMemoryStorage(SAVED_HOST_A);
    const restoreStarted = deferred<void>();
    const slowRestore = deferred<Response>();

    const client = makeTestClient(key, storage, (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const parsed = JSON.parse(String(init?.body ?? "")) as PavraFamilyRequest;
      if (parsed.command.action === "status") {
        restoreStarted.resolve();
        return slowRestore.promise;
      }
      return jsonResponse(makeActiveSession({ name: "新名字" }));
    }) as typeof globalThis.fetch);

    const restorePromise = client.restore();
    await restoreStarted.promise;
    const updated = await client.send({
      action: "profile",
      deviceId: DEVICE_ID,
      name: "新名字",
      avatar: "🐱",
    });
    slowRestore.resolve(jsonResponse(makeActiveSession({ name: "旧名字" })));
    expect(await restorePromise).toEqual(updated);
  });

  it("does not leak a one-time raw invitation from inviteDevice through stale restore or status calls", async () => {
    const { key } = await createWebCryptoProofKey();
    const storage = createMemoryStorage(SAVED_HOST_A);
    const restoreStarted = deferred<void>();
    const statusStarted = deferred<void>();
    const slowRestore = deferred<Response>();
    const slowStatus = deferred<Response>();
    let statusCount = 0;

    const client = makeTestClient(key, storage, (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const parsed = JSON.parse(String(init?.body ?? "")) as PavraFamilyRequest;
      if (parsed.command.action === "status") {
        statusCount += 1;
        if (statusCount === 1) {
          restoreStarted.resolve();
          return slowRestore.promise;
        }
        statusStarted.resolve();
        return slowStatus.promise;
      }
      return jsonResponse(
        makeActiveSession({
          invites: [DEVICE_INVITE_INFO],
          invitation: DEVICE_INVITATION,
        }),
      );
    }) as typeof globalThis.fetch);

    const restorePromise = client.restore();
    await restoreStarted.promise;
    const statusPromise = client.send({ action: "status", deviceId: DEVICE_ID });
    await statusStarted.promise;

    const invited = await client.send({ action: "inviteDevice", deviceId: DEVICE_ID });
    expect(invited.state).toBe("active");
    if (invited.state === "active") {
      expect(invited.invitation).toEqual(DEVICE_INVITATION);
    }

    slowRestore.resolve(jsonResponse(makeActiveSession()));
    slowStatus.resolve(jsonResponse(makeActiveSession()));
    const [reconciledRestore, reconciledStatus] = await Promise.all([
      restorePromise,
      statusPromise,
    ]);

    const expectedSanitized = makeActiveSession({ invites: [DEVICE_INVITE_INFO] });
    expect(reconciledRestore).toEqual(expectedSanitized);
    expect(reconciledStatus).toEqual(expectedSanitized);
    expect(JSON.stringify(reconciledRestore)).not.toContain(DEVICE_KEY);
    expect(JSON.stringify(reconciledStatus)).not.toContain(DEVICE_KEY);
  });

  it("allows a pending device to log out cleanly and clears storage", async () => {
    const { key } = await createWebCryptoProofKey();
    const storage = createMemoryStorage(SAVED_HOST_A);

    const client = makeTestClient(key, storage, (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const parsed = JSON.parse(String(init?.body ?? "")) as PavraFamilyRequest;
      if (parsed.command.action === "status") {
        return jsonResponse(makePendingSession());
      }
      return jsonResponse({ state: "signedOut" });
    }) as typeof globalThis.fetch);

    expect((await client.restore()).state).toBe("pending");
    expect(await client.send({ action: "logout", deviceId: DEVICE_ID })).toEqual({
      state: "signedOut",
    });
    expect(storage.value).toBeNull();
  });
});

describe("Pavra family strict validation, error classification, and secret hygiene", () => {
  it("classifies direct errors, Effect Causes, and unknown errors strictly", () => {
    expect(familyErrorCode(new PavraFamilyError({ code: "expired" }))).toBe("expired");
    expect(familyErrorCode(Cause.fail(new PavraFamilyError({ code: "invalidCode" })))).toBe(
      "invalidCode",
    );
    expect(familyErrorCode({ _tag: "Failure", cause: Cause.fail({ code: "limit" }) })).toBe(
      "limit",
    );
    expect(familyErrorCode(new TypeError("Failed to fetch"))).toBe("unavailable");
    expect(familyErrorCode(new Error("401 Unauthorized"))).toBe("unavailable");
    expect(familyErrorCode({ code: "ECONNREFUSED" })).toBe("unavailable");
    expect(familyErrorCode("revoked")).toBe("unavailable");
  });

  it("strips raw keys, confirmation codes, and request payloads from all thrown errors and causes", async () => {
    const { key } = await createWebCryptoProofKey();
    const secretCode = "04829173";

    const invalidJoinClient = makeTestClient(key, createMemoryStorage());
    const invalidJoinErr = await invalidJoinClient
      .join(JOIN_INVITATION, { name: "   ", avatar: null, label: "Mac" })
      .catch((error: unknown) => error);
    assertErrorSanitized(invalidJoinErr, "invalid", [JOIN_KEY, HOST_A.hostId, "Mac"]);

    const loggedInClient = makeTestClient(key, createMemoryStorage(SAVED_HOST_A), (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const body = String(init?.body ?? "");
      const parsed = JSON.parse(body) as PavraFamilyRequest;
      if (parsed.command.action === "confirm") {
        throw new Error(
          `transport echoed body=${body} dpop=${new Headers(init?.headers).get("dpop")}`,
        );
      }
      return new Response(`{broken-json ${DEVICE_KEY}`, { status: 200 });
    }) as typeof globalThis.fetch);

    const invalidConfirmErr = await loggedInClient
      .send({ action: "confirm", deviceId: DEVICE_ID, code: "1234567a" })
      .catch((error: unknown) => error);
    assertErrorSanitized(invalidConfirmErr, "invalid", ["1234567a", DEVICE_ID]);

    const mismatchConfirmErr = await loggedInClient
      .send({ action: "confirm", deviceId: DEVICE_ID_2, code: secretCode })
      .catch((error: unknown) => error);
    assertErrorSanitized(mismatchConfirmErr, "invalid", [secretCode, DEVICE_ID_2]);

    const transportConfirmErr = await loggedInClient
      .send({ action: "confirm", deviceId: DEVICE_ID, code: secretCode })
      .catch((error: unknown) => error);
    assertErrorSanitized(transportConfirmErr, "unavailable", [
      secretCode,
      "dpop=",
      "transport echoed",
    ]);

    const badJsonErr = await loggedInClient
      .send({ action: "inviteDevice", deviceId: DEVICE_ID })
      .catch((error: unknown) => error);
    assertErrorSanitized(badJsonErr, "unavailable", [DEVICE_KEY, "broken-json"]);

    const brokenKeyClient = createPavraFamilyClient({
      loadKey: () =>
        Effect.fail(new TestKeyLoadError({ message: `private-key-material-${JOIN_KEY}` })),
      read: async () => SAVED_HOST_A,
      write: async () => undefined,
      retryDelayMs: 0,
    });
    const keyErr = await brokenKeyClient
      .send({ action: "confirm", deviceId: DEVICE_ID, code: secretCode })
      .catch((error: unknown) => error);
    assertErrorSanitized(keyErr, "unavailable", [JOIN_KEY, secretCode, "private-key-material"]);
  });

  it("rejects malformed HTTP responses, non-matching actions, unexpected invitations, and redirects", async () => {
    const { key } = await createWebCryptoProofKey();

    for (const badResponse of [
      new Response("Unauthorized", { status: 401 }),
      new Response("Forbidden", { status: 403 }),
      jsonResponse({ error: "revoked", echoedSecret: "bad" }, 403),
      jsonResponse({ error: "unauthorized" }, 401),
      new Response("Bad Gateway", { status: 502 }),
      jsonResponse({ ...makeActiveSession(), extra: "forbidden" }, 200),
      jsonResponse(makeActiveSession({ deviceId: DEVICE_ID_2 }), 200),
      jsonResponse(
        makeActiveSession({
          devices: [{ id: DEVICE_ID_2, label: "Other", addedAt: NOW_UTC }],
        }),
        200,
      ),
      jsonResponse(
        makeActiveSession({
          invites: [{ id: INVITE_ID, kind: "join", memberId: null, expiresAt: LATER_UTC }],
        }),
        200,
      ),
      jsonResponse(
        makeActiveSession({
          invites: [
            { id: INVITE_ID, kind: "device", memberId: OTHER_MEMBER_ID, expiresAt: LATER_UTC },
          ],
        }),
        200,
      ),
      jsonResponse(makeActiveSession({ invitation: DEVICE_INVITATION }), 200),
    ]) {
      const storage = createMemoryStorage(SAVED_HOST_A);
      const client = makeTestClient(key, storage, (async () =>
        badResponse.clone()) as typeof globalThis.fetch);
      expect(familyErrorCode(await client.restore().catch((err: unknown) => err))).toBe(
        "unavailable",
      );
      expect(storage.value).toBe(SAVED_HOST_A);
    }

    for (const badInviteReply of [
      jsonResponse(makeActiveSession(), 200),
      jsonResponse(makeActiveSession({ invitation: JOIN_INVITATION }), 200),
      jsonResponse(makeActiveSession({ invitation: HOST_B_DEVICE_INVITATION }), 200),
      jsonResponse({ state: "signedOut" }, 200),
    ]) {
      const storage = createMemoryStorage(SAVED_HOST_A);
      const client = makeTestClient(key, storage, (async () =>
        badInviteReply.clone()) as typeof globalThis.fetch);
      expect(
        familyErrorCode(
          await client
            .send({ action: "inviteDevice", deviceId: DEVICE_ID })
            .catch((err: unknown) => err),
        ),
      ).toBe("unavailable");
      expect(storage.value).toBe(SAVED_HOST_A);
    }

    for (const [command, reply] of [
      [
        { action: "profile", deviceId: DEVICE_ID, name: "新名字", avatar: null },
        jsonResponse(makeActiveSession({ invitation: DEVICE_INVITATION }), 200),
      ],
      [
        { action: "profile", deviceId: DEVICE_ID, name: "新名字", avatar: null },
        jsonResponse({ state: "signedOut" }, 200),
      ],
      [
        { action: "confirm", deviceId: DEVICE_ID, code: "04829173" },
        jsonResponse(makeActiveSession({ invitation: DEVICE_INVITATION }), 200),
      ],
      [
        { action: "revokeInvite", deviceId: DEVICE_ID, inviteId: INVITE_ID },
        jsonResponse(makeActiveSession({ invitation: DEVICE_INVITATION }), 200),
      ],
      [
        { action: "revokeDevice", deviceId: DEVICE_ID, targetId: DEVICE_ID_2 },
        jsonResponse(makeActiveSession({ invitation: DEVICE_INVITATION }), 200),
      ],
      [{ action: "logout", deviceId: DEVICE_ID }, jsonResponse(makeActiveSession(), 200)],
    ] as const) {
      const storage = createMemoryStorage(SAVED_HOST_A);
      const client = makeTestClient(key, storage, (async () =>
        reply.clone()) as typeof globalThis.fetch);
      expect(familyErrorCode(await client.send(command).catch((err: unknown) => err))).toBe(
        "unavailable",
      );
      expect(storage.value).toBe(SAVED_HOST_A);
    }

    for (const [run, reply] of [
      [
        (c: ReturnType<typeof createPavraFamilyClient>) =>
          c.join(JOIN_INVITATION, { name: "小明", avatar: "🐱", label: "Mac" }),
        jsonResponse(makeActiveSession({ invitation: DEVICE_INVITATION }), 200),
      ],
      [
        (c: ReturnType<typeof createPavraFamilyClient>) => c.claim(DEVICE_INVITATION, "Mac"),
        jsonResponse(makeActiveSession({ invitation: DEVICE_INVITATION }), 200),
      ],
    ] as const) {
      const storage = createMemoryStorage();
      const client = makeTestClient(key, storage, (async () =>
        reply.clone()) as typeof globalThis.fetch);
      expect(familyErrorCode(await run(client).catch((err: unknown) => err))).toBe("unavailable");
      expect(storage.value).toBeNull();
    }

    let redirectAttempts = 0;
    const redirectStorage = createMemoryStorage(SAVED_HOST_A);
    const redirectClient = makeTestClient(key, redirectStorage, (async () => {
      redirectAttempts += 1;
      const response = jsonResponse(makeActiveSession());
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    }) as typeof globalThis.fetch);
    expect(familyErrorCode(await redirectClient.restore().catch((err: unknown) => err))).toBe(
      "unavailable",
    );
    expect(redirectAttempts).toBe(1);
    expect(redirectStorage.value).toBe(SAVED_HOST_A);
  });

  it("guards local invariants, resets corrupted storage without dialing, and supports revoking other devices and invites", async () => {
    const { key } = await createWebCryptoProofKey();
    let fetchCount = 0;
    const storage = createMemoryStorage(SAVED_HOST_A);
    const guardedClient = makeTestClient(key, storage, (async () => {
      fetchCount += 1;
      return jsonResponse({ state: "signedOut" });
    }) as typeof globalThis.fetch);

    expect(
      familyErrorCode(
        await guardedClient
          .join(DEVICE_INVITATION, { name: "小明", avatar: null, label: "Mac" })
          .catch((e: unknown) => e),
      ),
    ).toBe("invalid");
    expect(
      familyErrorCode(await guardedClient.claim(JOIN_INVITATION, "Mac").catch((e: unknown) => e)),
    ).toBe("invalid");
    expect(
      familyErrorCode(
        await guardedClient
          .send({ action: "revokeDevice", deviceId: DEVICE_ID, targetId: DEVICE_ID })
          .catch((e: unknown) => e),
      ),
    ).toBe("invalid");
    expect(fetchCount).toBe(0);

    const badStorage = createMemoryStorage(
      JSON.stringify({ origin: "https://evil.example", deviceId: DEVICE_ID }),
    );
    const badStorageClient = makeTestClient(key, badStorage, (async () => {
      fetchCount += 1;
      return jsonResponse(makeActiveSession());
    }) as typeof globalThis.fetch);
    expect(await badStorageClient.restore()).toEqual({ state: "signedOut" });
    expect(badStorage.value).toBeNull();
    expect(fetchCount).toBe(0);

    const otherRevokeClient = makeTestClient(key, storage, (async () =>
      jsonResponse(makeActiveSession())) as typeof globalThis.fetch);
    expect(
      (
        await otherRevokeClient.send({
          action: "revokeDevice",
          deviceId: DEVICE_ID,
          targetId: DEVICE_ID_2,
        })
      ).state,
    ).toBe("active");
    expect(
      (
        await otherRevokeClient.send({
          action: "revokeInvite",
          deviceId: DEVICE_ID,
          inviteId: INVITE_ID,
        })
      ).state,
    ).toBe("active");
  });
});

describe("Pavra family local recovery (forgetLocal)", () => {
  it("clears local location after offline or DPoP-loss errors without dialing or touching the shared key, then allows joining a new family", async () => {
    const { key, thumbprint } = await createWebCryptoProofKey();
    const storage = createMemoryStorage(SAVED_HOST_A);
    let fetchCount = 0;
    let loadKeyCount = 0;
    let failKeyLoad = true;
    let mode: "offline" | "denied" | "joinHostB" = "offline";

    const client = createPavraFamilyClient({
      loadKey: () => {
        loadKeyCount += 1;
        return failKeyLoad
          ? Effect.fail(new TestKeyLoadError({ message: "indexeddb key missing" }))
          : Effect.succeed(key);
      },
      read: storage.read,
      write: storage.write,
      retryDelayMs: 0,
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        fetchCount += 1;
        if (mode === "offline") throw new TypeError("host permanently offline");
        if (mode === "denied") return jsonResponse({ error: "denied" }, 403);
        expectValidProof({
          proof: new Headers(init?.headers).get("dpop")!,
          url: `${HOST_B.origin}${PAVRA_FAMILY_DEVICE_PATH}`,
          body: String(init?.body ?? ""),
          thumbprint,
        });
        return jsonResponse(makeActiveSession({ deviceId: DEVICE_ID_2, name: "新家" }));
      }) as typeof globalThis.fetch,
    });

    // Lost DPoP key during restore must NOT silently wipe saved location.
    expect(familyErrorCode(await client.restore().catch((e: unknown) => e))).toBe("unavailable");
    expect(storage.value).toBe(SAVED_HOST_A);

    // Regenerated DPoP key rejected by host with "denied" must NOT silently wipe saved location.
    failKeyLoad = false;
    mode = "denied";
    expect(familyErrorCode(await client.restore().catch((e: unknown) => e))).toBe("denied");
    expect(storage.value).toBe(SAVED_HOST_A);

    // Permanently offline coordinator must NOT silently wipe saved location or allow silent overwrite.
    mode = "offline";
    expect(familyErrorCode(await client.restore().catch((e: unknown) => e))).toBe("unavailable");
    expect(storage.value).toBe(SAVED_HOST_A);
    expect(
      familyErrorCode(
        await client
          .join(HOST_B_JOIN_INVITATION, { name: "新家", avatar: "🐼", label: "Mac" })
          .catch((e: unknown) => e),
      ),
    ).toBe("conflict");

    const fetchBeforeForget = fetchCount;
    const keyLoadsBeforeForget = loadKeyCount;
    failKeyLoad = true;

    await client.forgetLocal();
    expect(storage.value).toBeNull();
    expect(fetchCount).toBe(fetchBeforeForget);
    expect(loadKeyCount).toBe(keyLoadsBeforeForget);

    // Calling forgetLocal again on already-empty storage is a safe local no-op.
    await client.forgetLocal();
    expect(storage.value).toBeNull();
    expect(fetchCount).toBe(fetchBeforeForget);

    // Shared DPoP key remains usable to join a new family after local recovery.
    failKeyLoad = false;
    mode = "joinHostB";
    const joined = await client.join(HOST_B_JOIN_INVITATION, {
      name: "新家",
      avatar: "🐼",
      label: "Mac",
    });
    expect(joined.state).toBe("active");
    expect(storage.value).toBe(JSON.stringify({ origin: HOST_B.origin, deviceId: DEVICE_ID_2 }));
  });

  it("refuses false clear on storage read/write failure, keeps conflict guards intact, and succeeds on retry", async () => {
    const { key } = await createWebCryptoProofKey();
    const storage = createMemoryStorage(SAVED_HOST_A);
    let failRead = false;
    let failWrite = true;
    const restoreStarted = deferred<void>();
    const slowRestore = deferred<Response>();

    const client = makeTestClient(
      key,
      {
        read: async () => {
          if (failRead) throw new Error("storage read secret-detail");
          return storage.read();
        },
        write: async (value) => {
          if (failWrite) throw new Error("quota exceeded secret-detail");
          await storage.write(value);
        },
      },
      (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? "")) as PavraFamilyRequest;
        if (parsed.command.action === "status") {
          restoreStarted.resolve();
          return slowRestore.promise;
        }
        return jsonResponse(makeActiveSession({ deviceId: DEVICE_ID_2, name: "新家" }));
      }) as typeof globalThis.fetch,
    );

    const restorePromise = client.restore().catch((error: unknown) => error);
    await restoreStarted.promise;

    const writeErr = await client.forgetLocal().catch((error: unknown) => error);
    assertErrorSanitized(writeErr, "unavailable", ["quota exceeded", "secret-detail"]);
    expect(storage.value).toBe(SAVED_HOST_A);

    // Superseded restore must not report signedOut when forgetLocal failed to persist removal.
    slowRestore.resolve(jsonResponse(makeActiveSession()));
    expect(familyErrorCode(await restorePromise)).toBe("conflict");
    expect(storage.value).toBe(SAVED_HOST_A);

    // Existing identity guard stays active until local removal actually persists.
    expect(
      familyErrorCode(
        await client
          .join(HOST_B_JOIN_INVITATION, { name: "新家", avatar: "🐼", label: "Mac" })
          .catch((error: unknown) => error),
      ),
    ).toBe("conflict");

    // Read failure during forgetLocal fails cleanly without calling write.
    const writesBeforeReadErr = storage.writes.length;
    failRead = true;
    const readErr = await client.forgetLocal().catch((error: unknown) => error);
    assertErrorSanitized(readErr, "unavailable", ["storage read", "secret-detail"]);
    expect(storage.writes.length).toBe(writesBeforeReadErr);
    expect(storage.value).toBe(SAVED_HOST_A);

    // Retrying after storage recovers clears local state and unlocks joining a new family.
    failRead = false;
    failWrite = false;
    await client.forgetLocal();
    expect(storage.value).toBeNull();
    expect(
      (
        await client.join(HOST_B_JOIN_INVITATION, {
          name: "新家",
          avatar: "🐼",
          label: "Mac",
        })
      ).state,
    ).toBe("active");
  });

  it("aborts retries, suppresses late replies and raw codes, coalesces concurrent clears, and cancels in-flight joins", async () => {
    const { key } = await createWebCryptoProofKey();

    // 1. Aborts retry backoff so attempt 2 never dials, drops pending raw code, and blocks late resurrection.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const storage = createMemoryStorage(SAVED_HOST_A);
      let statusAttempts = 0;
      let aborted = false;
      const slowPending = deferred<Response>();
      const attempt1Done = deferred<void>();

      const client = makeTestClient(
        key,
        storage,
        (async (_input: RequestInfo | URL, init?: RequestInit) => {
          statusAttempts += 1;
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
          });
          if (statusAttempts === 1) {
            attempt1Done.resolve();
            throw new TypeError("temporary disconnect");
          }
          return slowPending.promise;
        }) as typeof globalThis.fetch,
        { retryDelayMs: 5_000 },
      );

      const retryingRestore = client.restore();
      await attempt1Done.promise;
      await Promise.resolve();
      await Promise.resolve();

      await Promise.all([client.forgetLocal(), client.forgetLocal()]);
      expect(storage.value).toBeNull();
      expect(storage.writes).toEqual([null]);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(statusAttempts).toBe(1);
      expect(await retryingRestore).toEqual({ state: "signedOut" });
      expect(aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    // 2. Late response ignoring AbortSignal (pending code or active session) never resurrects after forgetLocal + new join.
    const raceStorage = createMemoryStorage(SAVED_HOST_A);
    const pendingStarted = deferred<void>();
    const latePendingReply = deferred<Response>();
    let pendingSignalAborted = false;

    const raceClient = makeTestClient(key, raceStorage, (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const parsed = JSON.parse(String(init?.body ?? "")) as PavraFamilyRequest;
      if (parsed.command.action === "status") {
        init?.signal?.addEventListener("abort", () => {
          pendingSignalAborted = true;
        });
        pendingStarted.resolve();
        return latePendingReply.promise;
      }
      return jsonResponse(makeActiveSession({ deviceId: DEVICE_ID_2, name: "新家" }));
    }) as typeof globalThis.fetch);

    const oldRestore = raceClient.restore();
    await pendingStarted.promise;

    await raceClient.forgetLocal();
    expect(pendingSignalAborted).toBe(true);
    expect(raceStorage.value).toBeNull();

    const joinedNew = await raceClient.join(HOST_B_JOIN_INVITATION, {
      name: "新家",
      avatar: "🐼",
      label: "Mac",
    });
    expect(joinedNew.state).toBe("active");

    latePendingReply.resolve(jsonResponse(makePendingSession()));
    const settledOldRestore = await oldRestore;
    expect(settledOldRestore).toEqual(joinedNew);
    expect(JSON.stringify(settledOldRestore)).not.toContain("04829173");
    expect(raceStorage.value).toBe(
      JSON.stringify({ origin: HOST_B.origin, deviceId: DEVICE_ID_2 }),
    );

    // 3. Interrupting an in-flight join stops it from writing old host and unblocks a subsequent join.
    const joinStorage = createMemoryStorage();
    const joinAStarted = deferred<void>();
    const lateJoinA = deferred<Response>();
    let joinAAborted = false;

    const joinClient = makeTestClient(key, joinStorage, (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const parsed = JSON.parse(String(init?.body ?? "")) as PavraFamilyRequest;
      if (parsed.hostId === HOST_A.hostId) {
        init?.signal?.addEventListener("abort", () => {
          joinAAborted = true;
        });
        joinAStarted.resolve();
        return lateJoinA.promise;
      }
      return jsonResponse(makeActiveSession({ deviceId: DEVICE_ID_2, name: "新家" }));
    }) as typeof globalThis.fetch);

    const joinAPromise = joinClient
      .join(JOIN_INVITATION, { name: "旧家", avatar: "🐱", label: "Mac" })
      .catch((error: unknown) => error);
    await joinAStarted.promise;

    await joinClient.forgetLocal();
    expect(joinAAborted).toBe(true);
    expect(joinStorage.value).toBeNull();

    const joinBResult = await joinClient.join(HOST_B_JOIN_INVITATION, {
      name: "新家",
      avatar: "🐼",
      label: "Mac",
    });
    expect(joinBResult.state).toBe("active");
    expect(joinStorage.value).toBe(
      JSON.stringify({ origin: HOST_B.origin, deviceId: DEVICE_ID_2 }),
    );

    lateJoinA.resolve(jsonResponse(makeActiveSession({ deviceId: DEVICE_ID, name: "旧家" })));
    expect(familyErrorCode(await joinAPromise)).toBe("conflict");
    expect(joinStorage.value).toBe(
      JSON.stringify({ origin: HOST_B.origin, deviceId: DEVICE_ID_2 }),
    );

    // 4. Calling forgetLocal while join is mid-write still clears the written location and rejects join with conflict.
    const midWriteStorage = createMemoryStorage();
    const writeStarted = deferred<void>();
    const releaseWrite = deferred<void>();
    const midWriteClient = makeTestClient(
      key,
      {
        read: midWriteStorage.read,
        write: async (value) => {
          if (value !== null) {
            writeStarted.resolve();
            await releaseWrite.promise;
          }
          await midWriteStorage.write(value);
        },
      },
      (async () => jsonResponse(makeActiveSession())) as typeof globalThis.fetch,
    );

    const midWriteJoin = midWriteClient
      .join(JOIN_INVITATION, { name: "旧家", avatar: "🐱", label: "Mac" })
      .catch((error: unknown) => error);
    await writeStarted.promise;

    const midWriteForget = midWriteClient.forgetLocal();
    releaseWrite.resolve();

    await midWriteForget;
    expect(familyErrorCode(await midWriteJoin)).toBe("conflict");
    expect(midWriteStorage.value).toBeNull();
  });

  it("refuses to wipe a newer identity written by another tab until this client observes it", async () => {
    const { key } = await createWebCryptoProofKey();
    const savedHostB = JSON.stringify({ origin: HOST_B.origin, deviceId: DEVICE_ID_2 });
    const storage = createMemoryStorage(SAVED_HOST_A);

    const client = makeTestClient(key, storage, (async () => {
      throw new TypeError("offline");
    }) as typeof globalThis.fetch);

    // Tab A observes HOST_A / DEVICE_1 and enters offline restore error.
    expect(familyErrorCode(await client.restore().catch((error: unknown) => error))).toBe(
      "unavailable",
    );

    // Tab B replaces shared storage with HOST_B / DEVICE_2.
    await storage.write(savedHostB);
    const writesAfterTabB = storage.writes.length;

    // Stale send for DEVICE_1 must fail without adopting HOST_B.
    expect(
      familyErrorCode(
        await client
          .send({ action: "logout", deviceId: DEVICE_ID })
          .catch((error: unknown) => error),
      ),
    ).toBe("invalid");

    // Tab A's forgetLocal (and retries) must NOT wipe Tab B's HOST_B / DEVICE_2.
    expect(familyErrorCode(await client.forgetLocal().catch((error: unknown) => error))).toBe(
      "conflict",
    );
    expect(familyErrorCode(await client.forgetLocal().catch((error: unknown) => error))).toBe(
      "conflict",
    );
    expect(storage.value).toBe(savedHostB);
    expect(storage.writes.length).toBe(writesAfterTabB);

    // Once Tab A explicitly restores and observes HOST_B / DEVICE_2, forgetLocal is allowed to clear it.
    expect(familyErrorCode(await client.restore().catch((error: unknown) => error))).toBe(
      "unavailable",
    );
    await client.forgetLocal();
    expect(storage.value).toBeNull();

    // A client that observed signed-out state must also refuse to wipe an identity later joined in another tab.
    await storage.write(savedHostB);
    const writesAfterSecondJoin = storage.writes.length;
    expect(familyErrorCode(await client.forgetLocal().catch((error: unknown) => error))).toBe(
      "conflict",
    );
    expect(storage.value).toBe(savedHostB);
    expect(storage.writes.length).toBe(writesAfterSecondJoin);
  });
});
