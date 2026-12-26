// oxlint-disable effecttsgo/node-builtin-import -- Test uses node:crypto for deterministic non-WebCrypto (Hermes-equivalent) P-256 and SHA-256 fixtures.
import * as NodeCrypto from "node:crypto";
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import {
  PAVRA_FAMILY_CHAT_CAPABILITY,
  PAVRA_FAMILY_CHAT_PROTOCOL_VERSION,
  PAVRA_FAMILY_CHAT_WS_PATH,
  PAVRA_FAMILY_FILE_PATH,
  PAVRA_FAMILY_SHARED_FILE_MAX_BYTES,
  PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED,
  PAVRA_FAMILY_WS_CLOSE_REVOKED,
  PAVRA_FAMILY_WS_MAX_CLIENT_FRAME_BYTES,
  PAVRA_FAMILY_WS_MAX_SERVER_FRAME_BYTES,
  pavraFamilyFileProofInput,
  pavraFamilyWsProofInput,
  type PavraFamilyChatEvent,
  type PavraFamilyChatOwnerCommand,
  type PavraFamilyChatOwnerEvent,
  type PavraFamilyChatOwnerResult,
  type PavraFamilyChatSyncResult,
} from "@t3tools/contracts/pavraFamilyChat";
import { computeDpopJwkThumbprint, DpopPublicJwk, verifyDpopProof } from "@t3tools/shared/dpop";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as DpopProof from "../relay/dpopProof.ts";
import { familyErrorCode, PavraFamilyError } from "./family.ts";
import {
  createMemberFamilyChatTransport,
  createOwnerFamilyChatTransport,
  downloadPavraFamilyFile,
  type FamilyChatConnectionState,
  type FamilyChatWebSocketLike,
  type OwnerFamilyChatSubscribeHandlers,
} from "./familyChatTransport.ts";

const decodePublicJwkSync = Schema.decodeUnknownSync(DpopPublicJwk);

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

function makeHost(seed: number) {
  const secretKey = deterministicBytes(seed)(32);
  const publicKey = noisePublicKey(secretKey);
  const origin = pavraRelayOrigin("wss://relay.example.test", publicKey);
  const hostId = pavraHostId(publicKey);
  return { origin, hostId };
}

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
  let uuidCounter = 1;
  const cryptoLayer: Layer.Layer<Digest.Digest | SecureRandom.SecureRandom> = Layer.mergeAll(
    Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => {
        const bytes = new Uint8Array(size);
        bytes.fill(uuidCounter & 0xff);
        uuidCounter += 1;
        return bytes;
      }),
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

class FakeFamilyWebSocket implements FamilyChatWebSocketLike {
  readyState = 0;
  readonly url: string;
  readonly sent: Array<string> = [];
  readonly closedWith: Array<{ readonly code?: number; readonly reason?: string }> = [];
  readonly #listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly #sentWaiters: Array<{ readonly minCount: number; readonly resolve: () => void }> = [];

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void {
    let set = this.#listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void {
    this.#listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    this.sent.push(data);
    for (let i = this.#sentWaiters.length - 1; i >= 0; i -= 1) {
      if (this.sent.length >= this.#sentWaiters[i]!.minCount) {
        const [waiter] = this.#sentWaiters.splice(i, 1);
        waiter?.resolve();
      }
    }
  }

  waitForSent(minCount: number): Promise<void> {
    if (this.sent.length >= minCount) return Promise.resolve();
    return new Promise((resolve) => {
      this.#sentWaiters.push({ minCount, resolve });
    });
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith.push({
      ...(code === undefined ? {} : { code }),
      ...(reason === undefined ? {} : { reason }),
    });
  }

  emitOpen(): void {
    this.readyState = 1;
    this.#dispatch("open", {});
  }

  emitMessage(data: unknown): void {
    this.#dispatch("message", { data });
  }

  emitError(message: string): void {
    this.#dispatch("error", { message });
  }

  emitClose(code: number, reason = ""): void {
    this.readyState = 3;
    this.#dispatch("close", { code, reason });
  }

  #dispatch(type: string, event: unknown): void {
    for (const listener of Array.from(this.#listeners.get(type) ?? [])) {
      listener(event);
    }
  }
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

const HOST_A = makeHost(17);
const HOST_B = makeHost(41);
const MEMBER_ID = "11111111-1111-4111-8111-000000000001";
const DEVICE_ID = "22222222-2222-4222-8222-000000000002";
const ROOM_ID = "33333333-3333-4333-8333-000000000003";
const FILE_ID = "44444444-4444-4444-8444-000000000004";
const NONCE = "a".repeat(64);
const NOW_UTC = "2026-12-18T02:00:00.000Z";

const EMPTY_SYNC_RESULT: PavraFamilyChatSyncResult = {
  command: "sync",
  selfActorId: MEMBER_ID,
  directory: [
    { kind: "owner", id: "owner", name: "妈妈", avatar: "🌻" },
    { kind: "member", id: MEMBER_ID, name: "小明", avatar: "🐱" },
  ],
  rooms: [],
  readCursors: [],
  activeInvocations: [],
};

afterEach(() => {
  vi.useRealTimers();
});

describe("createMemberFamilyChatTransport", () => {
  it("authenticates with canonical https:// DPoP htu, verifies pinned hostId, and exchanges typed commands", async () => {
    const { key, thumbprint, cryptoLayer } = createNonWebCryptoProofSetup();
    const sockets: Array<FakeFamilyWebSocket> = [];
    const states: Array<FamilyChatConnectionState> = [];
    const events: Array<PavraFamilyChatEvent> = [];

    const transport = createMemberFamilyChatTransport({
      origin: HOST_A.origin,
      deviceId: DEVICE_ID,
      loadKey: () => Effect.succeed(key),
      cryptoLayer,
      createWebSocket: (url) => {
        const ws = new FakeFamilyWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    transport.subscribe({
      onStateChange: (state) => states.push(state),
      onEvent: (event) => events.push(event),
    });

    transport.start();
    expect(sockets).toHaveLength(1);
    const ws = sockets[0]!;
    expect(ws.url).toBe(
      `${HOST_A.origin.replace("https://", "wss://")}${PAVRA_FAMILY_CHAT_WS_PATH}`,
    );

    ws.emitOpen();
    ws.emitMessage(
      JSON.stringify({
        type: "challenge",
        protocolVersion: PAVRA_FAMILY_CHAT_PROTOCOL_VERSION,
        capabilities: [PAVRA_FAMILY_CHAT_CAPABILITY],
        hostId: HOST_A.hostId,
        nonce: NONCE,
      }),
    );
    await ws.waitForSent(1);

    expect(ws.sent).toHaveLength(1);
    const authFrame = JSON.parse(ws.sent[0]!) as {
      readonly type: string;
      readonly hostId: string;
      readonly deviceId: string;
      readonly proof: string;
    };
    expect(authFrame.type).toBe("auth");
    expect(authFrame.hostId).toBe(HOST_A.hostId);
    expect(authFrame.deviceId).toBe(DEVICE_ID);

    // DPoP htu MUST be canonical https://<host>.pavra.invalid/ws/pavra-family (NEVER wss://).
    const payload = extractProofPayload(authFrame.proof);
    const expectedHtu = `${HOST_A.origin}${PAVRA_FAMILY_CHAT_WS_PATH}`;
    expect(payload.htu).toBe(expectedHtu);
    expect(payload.htu.startsWith("https://")).toBe(true);
    expect(payload.htm).toBe("GET");
    expect(
      verifyDpopProof({
        proof: authFrame.proof,
        method: "GET",
        url: expectedHtu,
        expectedThumbprint: thumbprint,
        expectedAccessToken: pavraFamilyWsProofInput(HOST_A.hostId, DEVICE_ID, NONCE),
        nowEpochSeconds: payload.iat,
      }),
    ).toMatchObject({ ok: true, thumbprint });

    ws.emitMessage(
      JSON.stringify({
        type: "authOk",
        deviceId: DEVICE_ID,
        memberId: MEMBER_ID,
      }),
    );
    expect(transport.getState()).toBe("connected");
    expect(transport.isChatSupported()).toBe(true);

    // Send a member command and receive typed response.
    const syncPromise = transport.send({ command: "sync" });
    await ws.waitForSent(2);
    expect(ws.sent).toHaveLength(2);
    const reqFrame = JSON.parse(ws.sent[1]!) as {
      readonly type: string;
      readonly requestId: string;
      readonly payload: { readonly command: string };
    };
    expect(reqFrame.type).toBe("req");
    expect(reqFrame.payload).toEqual({ command: "sync" });

    ws.emitMessage(
      JSON.stringify({
        type: "res",
        requestId: reqFrame.requestId,
        ok: true,
        result: EMPTY_SYNC_RESULT,
      }),
    );
    expect(await syncPromise).toEqual(EMPTY_SYNC_RESULT);

    // Receives realtime events cleanly.
    ws.emitMessage(
      JSON.stringify({
        type: "event",
        event: { type: "directory.updated", directory: EMPTY_SYNC_RESULT.directory },
      }),
    );
    expect(events).toEqual([{ type: "directory.updated", directory: EMPTY_SYNC_RESULT.directory }]);

    transport.stop();
    expect(states).toContain("connected");
  });

  it("refuses mismatched challenge hostId without sending a DPoP proof", async () => {
    const { key, cryptoLayer } = createNonWebCryptoProofSetup();
    const sockets: Array<FakeFamilyWebSocket> = [];
    const transport = createMemberFamilyChatTransport({
      origin: HOST_A.origin,
      deviceId: DEVICE_ID,
      loadKey: () => Effect.succeed(key),
      cryptoLayer,
      createWebSocket: (url) => {
        const ws = new FakeFamilyWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    transport.start();
    const ws = sockets[0]!;
    ws.emitOpen();
    ws.emitMessage(
      JSON.stringify({
        type: "challenge",
        protocolVersion: PAVRA_FAMILY_CHAT_PROTOCOL_VERSION,
        capabilities: [PAVRA_FAMILY_CHAT_CAPABILITY],
        hostId: HOST_B.hostId,
        nonce: NONCE,
      }),
    );
    await flushMicrotasks();

    expect(ws.sent).toEqual([]);
    expect(ws.closedWith[0]?.code).toBe(1008);
    transport.stop();
  });

  it("enforces 64 KiB outbound cap, 512 KiB inbound cap, and rejects binary frames", async () => {
    const { key, cryptoLayer } = createNonWebCryptoProofSetup();
    const sockets: Array<FakeFamilyWebSocket> = [];
    const transport = createMemberFamilyChatTransport({
      origin: HOST_A.origin,
      deviceId: DEVICE_ID,
      loadKey: () => Effect.succeed(key),
      cryptoLayer,
      createWebSocket: (url) => {
        const ws = new FakeFamilyWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    transport.start();
    const ws1 = sockets[0]!;
    ws1.emitOpen();
    ws1.emitMessage(
      JSON.stringify({
        type: "challenge",
        protocolVersion: 1,
        capabilities: [PAVRA_FAMILY_CHAT_CAPABILITY],
        hostId: HOST_A.hostId,
        nonce: NONCE,
      }),
    );
    await ws1.waitForSent(1);
    ws1.emitMessage(JSON.stringify({ type: "authOk", deviceId: DEVICE_ID, memberId: MEMBER_ID }));

    // Client outbound > 64 KiB rejected without touching the socket.
    const sentBefore = ws1.sent.length;
    await expect(
      transport.send({
        command: "sendMessage",
        roomId: ROOM_ID,
        clientMessageId: FILE_ID,
        text: "x".repeat(PAVRA_FAMILY_WS_MAX_CLIENT_FRAME_BYTES + 100),
        mentions: [],
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(ws1.sent).toHaveLength(sentBefore);

    // Server inbound binary frame rejected immediately (1003).
    ws1.emitMessage(new Uint8Array([1, 2, 3]).buffer);
    expect(ws1.closedWith[0]?.code).toBe(1003);
    transport.stop();

    // Server inbound > 512 KiB rejected immediately (1009).
    transport.reconnect();
    const ws2 = sockets[1]!;
    ws2.emitOpen();
    ws2.emitMessage("a".repeat(PAVRA_FAMILY_WS_MAX_SERVER_FRAME_BYTES + 1));
    expect(ws2.closedWith[0]?.code).toBe(1009);
    transport.stop();
  });

  it("distinguishes Phase 2 unsupported coordinator from transient reconnect backoff and terminal revocation", async () => {
    vi.useFakeTimers();
    const { key, cryptoLayer } = createNonWebCryptoProofSetup();

    // 1. Explicit 404 upgrade refusal -> chatSupported: false, state: "unsupported", zero reconnects.
    const phase2Sockets: Array<FakeFamilyWebSocket> = [];
    const phase2Transport = createMemberFamilyChatTransport({
      origin: HOST_A.origin,
      deviceId: DEVICE_ID,
      loadKey: () => Effect.succeed(key),
      cryptoLayer,
      backoffBaseMs: 500,
      createWebSocket: (url) => {
        const ws = new FakeFamilyWebSocket(url);
        phase2Sockets.push(ws);
        return ws;
      },
    });
    phase2Transport.start();
    phase2Sockets[0]!.emitError("Unexpected server response: 404");
    phase2Sockets[0]!.emitClose(1006, "");
    expect(phase2Transport.isChatSupported()).toBe(false);
    expect(phase2Transport.getState()).toBe("unsupported");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(phase2Sockets).toHaveLength(1);
    phase2Transport.stop();

    // 2. Relay silent channel drop before open + Phase 2 reachability probe ("active") -> unsupported.
    const relayPhase2Sockets: Array<FakeFamilyWebSocket> = [];
    const relayPhase2Transport = createMemberFamilyChatTransport({
      origin: HOST_A.origin,
      deviceId: DEVICE_ID,
      loadKey: () => Effect.succeed(key),
      cryptoLayer,
      probeHostReachable: async () => "active",
      createWebSocket: (url) => {
        const ws = new FakeFamilyWebSocket(url);
        relayPhase2Sockets.push(ws);
        return ws;
      },
    });
    relayPhase2Transport.start();
    relayPhase2Sockets[0]!.emitClose(1006, "");
    await flushMicrotasks();
    expect(relayPhase2Transport.isChatSupported()).toBe(false);
    expect(relayPhase2Transport.getState()).toBe("unsupported");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(relayPhase2Sockets).toHaveLength(1);
    relayPhase2Transport.stop();

    // 3. Transient disconnect -> exponential backoff with jitter, then terminal 4003 revocation stops all reconnects.
    const liveSockets: Array<FakeFamilyWebSocket> = [];
    const liveEvents: Array<PavraFamilyChatEvent> = [];
    const liveTransport = createMemberFamilyChatTransport({
      origin: HOST_A.origin,
      deviceId: DEVICE_ID,
      loadKey: () => Effect.succeed(key),
      cryptoLayer,
      backoffBaseMs: 1_000,
      backoffMaxMs: 4_000,
      random: () => 1, // deterministic max jitter factor = 1.0
      createWebSocket: (url) => {
        const ws = new FakeFamilyWebSocket(url);
        liveSockets.push(ws);
        return ws;
      },
    });
    liveTransport.subscribe({ onEvent: (event) => liveEvents.push(event) });
    liveTransport.start();
    liveSockets[0]!.emitClose(1006, "");
    expect(liveTransport.getState()).toBe("reconnecting");
    expect(liveTransport.isChatSupported()).toBe(true);

    // Attempt 1 waits 1000ms.
    await vi.advanceTimersByTimeAsync(999);
    expect(liveSockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(liveSockets).toHaveLength(2);

    // Attempt 2 waits 2000ms.
    liveSockets[1]!.emitClose(1006, "");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(liveSockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(liveSockets).toHaveLength(3);

    // Terminal 4003 revocation immediately halts all reconnects and notifies listeners.
    liveSockets[2]!.emitClose(PAVRA_FAMILY_WS_CLOSE_REVOKED, "revoked");
    expect(liveTransport.getState()).toBe("revoked");
    expect(liveEvents).toEqual([{ type: "revoked" }]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(liveSockets).toHaveLength(3);

    // Manual reconnect after terminal revocation stays revoked.
    liveTransport.reconnect();
    expect(liveSockets).toHaveLength(3);
    expect(liveTransport.getState()).toBe("revoked");

    // 4. Auth failure (4001) without revocation pauses until explicit reconnect wakeup rather than spinning.
    const authSockets: Array<FakeFamilyWebSocket> = [];
    const authTransport = createMemberFamilyChatTransport({
      origin: HOST_A.origin,
      deviceId: DEVICE_ID,
      loadKey: () => Effect.succeed(key),
      cryptoLayer,
      backoffBaseMs: 500,
      probeHostReachable: async () => "unreachable",
      createWebSocket: (url) => {
        const ws = new FakeFamilyWebSocket(url);
        authSockets.push(ws);
        return ws;
      },
    });
    authTransport.start();
    authSockets[0]!.emitClose(PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED, "denied");
    await flushMicrotasks();
    expect(authTransport.getState()).toBe("offline");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(authSockets).toHaveLength(1);
    authTransport.stop();

    // 5. Generic relay forwarding error ("Pavra could not forward this request.") stays chatSupported: true and retries with backoff.
    const transientRelaySockets: Array<FakeFamilyWebSocket> = [];
    const transientRelayTransport = createMemberFamilyChatTransport({
      origin: HOST_A.origin,
      deviceId: DEVICE_ID,
      loadKey: () => Effect.succeed(key),
      cryptoLayer,
      backoffBaseMs: 500,
      random: () => 1,
      probeHostReachable: async () => "unreachable",
      createWebSocket: (url) => {
        const ws = new FakeFamilyWebSocket(url);
        transientRelaySockets.push(ws);
        return ws;
      },
    });
    transientRelayTransport.start();
    transientRelaySockets[0]!.emitError("Pavra could not forward this request.");
    transientRelaySockets[0]!.emitClose(1006, "Pavra could not forward this request.");
    await flushMicrotasks();
    expect(transientRelayTransport.isChatSupported()).toBe(true);
    expect(transientRelayTransport.getState()).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(500);
    expect(transientRelaySockets).toHaveLength(2);
    transientRelayTransport.stop();

    // 6. Offline revocation surfaced via uniform authError("denied") or close 4001 triggers probeHostReachable -> terminal revoked.
    const deniedAuthEvents: Array<PavraFamilyChatEvent> = [];
    const deniedAuthSockets: Array<FakeFamilyWebSocket> = [];
    const deniedAuthTransport = createMemberFamilyChatTransport({
      origin: HOST_A.origin,
      deviceId: DEVICE_ID,
      loadKey: () => Effect.succeed(key),
      cryptoLayer,
      probeHostReachable: async () => "revoked",
      createWebSocket: (url) => {
        const ws = new FakeFamilyWebSocket(url);
        deniedAuthSockets.push(ws);
        return ws;
      },
    });
    deniedAuthTransport.subscribe({ onEvent: (event) => deniedAuthEvents.push(event) });
    deniedAuthTransport.start();
    deniedAuthSockets[0]!.emitOpen();
    deniedAuthSockets[0]!.emitMessage(
      JSON.stringify({
        type: "challenge",
        protocolVersion: 1,
        capabilities: [PAVRA_FAMILY_CHAT_CAPABILITY],
        hostId: HOST_A.hostId,
        nonce: NONCE,
      }),
    );
    await deniedAuthSockets[0]!.waitForSent(1);
    deniedAuthSockets[0]!.emitMessage(JSON.stringify({ type: "authError", error: "denied" }));
    await flushMicrotasks();
    expect(deniedAuthTransport.getState()).toBe("revoked");
    expect(deniedAuthEvents).toEqual([{ type: "revoked" }]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(deniedAuthSockets).toHaveLength(1);

    const close4001Events: Array<PavraFamilyChatEvent> = [];
    const close4001Sockets: Array<FakeFamilyWebSocket> = [];
    const close4001Transport = createMemberFamilyChatTransport({
      origin: HOST_A.origin,
      deviceId: DEVICE_ID,
      loadKey: () => Effect.succeed(key),
      cryptoLayer,
      probeHostReachable: async () => "revoked",
      createWebSocket: (url) => {
        const ws = new FakeFamilyWebSocket(url);
        close4001Sockets.push(ws);
        return ws;
      },
    });
    close4001Transport.subscribe({ onEvent: (event) => close4001Events.push(event) });
    close4001Transport.start();
    close4001Sockets[0]!.emitClose(PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED, "denied");
    await flushMicrotasks();
    expect(close4001Transport.getState()).toBe("revoked");
    expect(close4001Events).toEqual([{ type: "revoked" }]);
  });

  it("downloads shared files with DPoP proof, verifies SHA-256, and rejects oversized or disallowed MIME responses", async () => {
    const { key, thumbprint, cryptoLayer } = createNonWebCryptoProofSetup();
    const content = new TextEncoder().encode("family trip itinerary");
    const expectedSha = NodeCrypto.createHash("sha256").update(content).digest("hex");

    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      expect(url).toBe(`${HOST_A.origin}${PAVRA_FAMILY_FILE_PATH}`);
      expect(init?.method).toBe("POST");
      const rawBody = String(init?.body ?? "");
      const headers = new Headers(init?.headers);
      const proof = headers.get("dpop");
      expect(proof).toBeTruthy();
      const payload = extractProofPayload(proof!);
      expect(
        verifyDpopProof({
          proof: proof!,
          method: "POST",
          url,
          expectedThumbprint: thumbprint,
          expectedAccessToken: pavraFamilyFileProofInput(rawBody),
          nowEpochSeconds: payload.iat,
        }),
      ).toMatchObject({ ok: true, thumbprint });

      return new Response(content, {
        status: 200,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "content-length": String(content.byteLength),
          "content-disposition": `attachment; filename="plan.txt"; filename*=UTF-8''%E8%A1%8C%E7%A8%8B.txt`,
          "x-content-type-options": "nosniff",
        },
      });
    };

    const downloaded = await downloadPavraFamilyFile({
      origin: HOST_A.origin,
      deviceId: DEVICE_ID,
      roomId: ROOM_ID,
      fileId: FILE_ID,
      expectedSha256: expectedSha,
      loadKey: () => Effect.succeed(key),
      cryptoLayer,
      fetch: fetchImpl,
    });
    expect(downloaded.bytes).toEqual(content);
    expect(downloaded.mimeType).toBe("text/plain");
    expect(downloaded.sha256).toBe(expectedSha);
    expect(downloaded.filename).toBe("行程.txt");

    // SHA-256 mismatch is rejected.
    await expect(
      downloadPavraFamilyFile({
        origin: HOST_A.origin,
        deviceId: DEVICE_ID,
        roomId: ROOM_ID,
        fileId: FILE_ID,
        expectedSha256: "f".repeat(64),
        loadKey: () => Effect.succeed(key),
        cryptoLayer,
        fetch: fetchImpl,
      }),
    ).rejects.toMatchObject({ code: "unavailable" });

    // Disallowed MIME (SVG/HTML) is rejected.
    await expect(
      downloadPavraFamilyFile({
        origin: HOST_A.origin,
        deviceId: DEVICE_ID,
        roomId: ROOM_ID,
        fileId: FILE_ID,
        loadKey: () => Effect.succeed(key),
        cryptoLayer,
        fetch: async () =>
          new Response("<svg/>", {
            status: 200,
            headers: { "content-type": "image/svg+xml" },
          }),
      }),
    ).rejects.toMatchObject({ code: "unavailable" });

    // Oversized > 2 MiB file is rejected with "limit".
    await expect(
      downloadPavraFamilyFile({
        origin: HOST_A.origin,
        deviceId: DEVICE_ID,
        roomId: ROOM_ID,
        fileId: FILE_ID,
        loadKey: () => Effect.succeed(key),
        cryptoLayer,
        fetch: async () =>
          new Response(new Uint8Array(16), {
            status: 200,
            headers: {
              "content-type": "application/pdf",
              "content-length": String(PAVRA_FAMILY_SHARED_FILE_MAX_BYTES + 1),
            },
          }),
      }),
    ).rejects.toMatchObject({ code: "limit" });

    // Unsafe Content-Disposition filenames (".", "..", C1 controls, BiDi override) are dropped.
    for (const badDisposition of [
      'attachment; filename="."',
      'attachment; filename=".."',
      `attachment; filename*=UTF-8''${encodeURIComponent("spoof\u202Efdp.png")}`,
      `attachment; filename*=UTF-8''${encodeURIComponent("bad\u0085name.txt")}`,
    ]) {
      const result = await downloadPavraFamilyFile({
        origin: HOST_A.origin,
        deviceId: DEVICE_ID,
        roomId: ROOM_ID,
        fileId: FILE_ID,
        expectedSha256: expectedSha,
        loadKey: () => Effect.succeed(key),
        cryptoLayer,
        fetch: async () =>
          new Response(content, {
            status: 200,
            headers: {
              "content-type": "text/plain",
              "content-disposition": badDisposition,
            },
          }),
      });
      expect(result.filename, `disposition=${badDisposition}`).toBeUndefined();
    }
  });

  it("handles in-band revoked event, aborts in-flight requests, and probes active socket on foreground", async () => {
    vi.useFakeTimers();
    const { key, cryptoLayer } = createNonWebCryptoProofSetup();
    const sockets: Array<FakeFamilyWebSocket> = [];
    const events: Array<PavraFamilyChatEvent> = [];

    const transport = createMemberFamilyChatTransport({
      origin: HOST_A.origin,
      deviceId: DEVICE_ID,
      loadKey: () => Effect.succeed(key),
      cryptoLayer,
      pingIntervalMs: 25_000,
      createWebSocket: (url) => {
        const ws = new FakeFamilyWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    transport.subscribe({ onEvent: (event) => events.push(event) });
    transport.start();

    const ws = sockets[0]!;
    ws.emitOpen();
    ws.emitMessage(
      JSON.stringify({
        type: "challenge",
        protocolVersion: 1,
        capabilities: [PAVRA_FAMILY_CHAT_CAPABILITY],
        hostId: HOST_A.hostId,
        nonce: NONCE,
      }),
    );
    await ws.waitForSent(1);
    ws.emitMessage(JSON.stringify({ type: "authOk", deviceId: DEVICE_ID, memberId: MEMBER_ID }));
    expect(transport.getState()).toBe("connected");

    // Foregrounding sends an immediate ping probe without replacing the healthy socket.
    transport.setAppActive?.(false);
    transport.setAppActive?.(true);
    expect(ws.sent).toHaveLength(2);
    expect(JSON.parse(ws.sent[1]!)).toMatchObject({ type: "ping" });
    ws.emitMessage(JSON.stringify({ type: "pong" }));

    // In-flight request is rejected with revoked when server pushes a revoked event frame.
    const pendingSync = transport.send({ command: "sync" });
    await ws.waitForSent(3);
    ws.emitMessage(JSON.stringify({ type: "event", event: { type: "revoked" } }));

    await expect(pendingSync).rejects.toMatchObject({ code: "revoked" });
    expect(transport.getState()).toBe("revoked");
    expect(events).toEqual([{ type: "revoked" }]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  });
});

describe("createOwnerFamilyChatTransport", () => {
  it("surfaces chatSupported: false on Phase 2 coordinators and wraps owner RPCs + readFile SHA-256 check on Phase 3", async () => {
    const { cryptoLayer } = createNonWebCryptoProofSetup();
    let subscribeCalls = 0;
    let activeHandlers: OwnerFamilyChatSubscribeHandlers | null = null;
    const commandsSent: Array<PavraFamilyChatOwnerCommand> = [];
    const fileBytes = new TextEncoder().encode("owner shared excerpt file");
    const fileSha = NodeCrypto.createHash("sha256").update(fileBytes).digest("hex");

    const transport = createOwnerFamilyChatTransport({
      chatSupported: false,
      cryptoLayer,
      executeCommand: async (command): Promise<PavraFamilyChatOwnerResult> => {
        commandsSent.push(command);
        if (command.command === "sync") {
          return { ...EMPTY_SYNC_RESULT, selfActorId: "owner" };
        }
        if (command.command === "readFile") {
          return {
            command: "readFile",
            roomId: command.roomId,
            file: {
              id: command.fileId,
              name: "notes.txt",
              mimeType: "text/plain",
              sizeBytes: fileBytes.byteLength,
              sha256: fileSha,
            },
            dataBase64: Base64.encode(fileBytes),
          };
        }
        throw new EnvironmentAuthorizationError({
          message: "Missing scope",
          requiredScope: "access:write",
          requiredPermission: "access:write",
        });
      },
      subscribeEvents: (handlers) => {
        subscribeCalls += 1;
        activeHandlers = handlers;
        return () => {
          if (activeHandlers === handlers) activeHandlers = null;
        };
      },
    });

    // Phase 2 coordinator: unsupported, zero stream subscriptions or RPCs.
    transport.start();
    expect(transport.isChatSupported()).toBe(false);
    expect(transport.getState()).toBe("unsupported");
    expect(subscribeCalls).toBe(0);
    await expect(transport.send({ command: "sync" })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(commandsSent).toHaveLength(0);

    // Upgrade to Phase 3 coordinator: opens stream, executes commands, verifies readFile SHA-256.
    const receivedEvents: Array<PavraFamilyChatEvent> = [];
    transport.subscribe({ onEvent: (event) => receivedEvents.push(event) });
    transport.setChatSupported(true);
    expect(subscribeCalls).toBe(1);
    expect(transport.getState()).toBe("connecting");

    activeHandlers!.onConnected();
    expect(transport.getState()).toBe("connected");

    const syncResult = await transport.send({ command: "sync" });
    expect(syncResult.selfActorId).toBe("owner");

    const event: PavraFamilyChatOwnerEvent = {
      type: "read.updated",
      roomId: ROOM_ID,
      actorId: MEMBER_ID,
      lastReadSeq: 2,
      readAt: NOW_UTC,
    };
    activeHandlers!.onEvent(event);
    expect(receivedEvents).toEqual([event]);

    const downloaded = await transport.downloadFile({
      roomId: ROOM_ID,
      fileId: FILE_ID,
      expectedSha256: fileSha,
    });
    expect(downloaded.bytes).toEqual(fileBytes);
    expect(downloaded.sha256).toBe(fileSha);
    expect(downloaded.filename).toBe("notes.txt");

    // Scope denial maps cleanly to PavraFamilyError("denied").
    try {
      await transport.send({ command: "setAssistantEnabled", roomId: ROOM_ID, enabled: true });
      expect.unreachable("expected denied error");
    } catch (error) {
      expect(error).toBeInstanceOf(PavraFamilyError);
      expect(familyErrorCode(error)).toBe("denied");
    }

    // Downgrading back to Phase 2 tears down stream cleanly.
    transport.setChatSupported(false);
    expect(transport.getState()).toBe("unsupported");
    expect(activeHandlers).toBeNull();
    transport.stop();
  });

  it("tracks workersSupported capability transitions and negotiates supportsWorkers on owner transport", async () => {
    const { cryptoLayer } = createNonWebCryptoProofSetup();
    let capChanges = 0;
    const sentCommands: Array<Record<string, unknown>> = [];
    const subscribeOptions: Array<{ readonly supportsWorkers?: boolean | undefined } | undefined> =
      [];
    const transport = createOwnerFamilyChatTransport({
      chatSupported: true,
      workersSupported: false,
      cryptoLayer,
      executeCommand: async (command) => {
        sentCommands.push(command as Record<string, unknown>);
        return { ...EMPTY_SYNC_RESULT, selfActorId: "owner" };
      },
      subscribeEvents: (handlers, opts) => {
        subscribeOptions.push(opts);
        handlers.onConnected();
        return () => {};
      },
    });
    transport.subscribe({
      onCapabilitiesChange: () => {
        capChanges += 1;
      },
    });
    expect(transport.isWorkersSupported?.()).toBe(false);
    // Legacy coordinator (workersSupported=false): omits supportsWorkers so 2.12.0 server accepts it.
    await transport.send({ command: "sync" });
    expect(sentCommands[0]).toEqual({ command: "sync" });
    expect("supportsWorkers" in sentCommands[0]!).toBe(false);

    transport.start();
    expect(subscribeOptions).toEqual([{ supportsWorkers: false }]);

    // Upgrading workersSupported=true reopens stream with supportsWorkers: true and tags sync.
    transport.setWorkersSupported(true);
    expect(transport.isWorkersSupported?.()).toBe(true);
    expect(capChanges).toBe(1);
    expect(subscribeOptions).toEqual([{ supportsWorkers: false }, { supportsWorkers: true }]);
    await transport.send({ command: "sync" });
    expect(sentCommands[1]).toEqual({ command: "sync", supportsWorkers: true });

    transport.setChatSupported(false);
    expect(transport.isWorkersSupported?.()).toBe(false);
    transport.stop();
  });

  it("includes capabilities:[family-workers-v1] in member auth frame ONLY when server challenge advertises it", async () => {
    const { key, cryptoLayer } = createNonWebCryptoProofSetup();
    const runAuth = async (serverCapabilities: readonly string[]) => {
      const sockets: Array<FakeFamilyWebSocket> = [];
      let capChanges = 0;
      const transport = createMemberFamilyChatTransport({
        origin: HOST_A.origin,
        deviceId: DEVICE_ID,
        loadKey: () => Effect.succeed(key),
        cryptoLayer,
        createWebSocket: (url) => {
          const ws = new FakeFamilyWebSocket(url);
          sockets.push(ws);
          return ws;
        },
      });
      transport.subscribe({
        onCapabilitiesChange: () => {
          capChanges += 1;
        },
      });
      transport.start();
      const ws = sockets[0]!;
      ws.emitOpen();
      ws.emitMessage(
        JSON.stringify({
          type: "challenge",
          protocolVersion: 1,
          capabilities: [...serverCapabilities],
          hostId: HOST_A.hostId,
          nonce: NONCE,
        }),
      );
      await ws.waitForSent(1);
      const authFrame = JSON.parse(ws.sent[0]!) as Record<string, unknown>;
      const workersSupported = transport.isWorkersSupported?.() ?? false;
      transport.stop();
      return { authFrame, workersSupported, capChanges };
    };

    // Against a 2.12.0 server (challenge omits family-workers-v1): auth frame omits `capabilities`.
    const legacy = await runAuth(["family-chat-v1"]);
    expect(legacy.workersSupported).toBe(false);
    expect("capabilities" in legacy.authFrame).toBe(false);

    // Against a worker-capable server: auth frame advertises `family-workers-v1`.
    const modern = await runAuth(["family-chat-v1", "family-workers-v1"]);
    expect(modern.workersSupported).toBe(true);
    expect(modern.capChanges).toBe(1);
    expect(modern.authFrame.capabilities).toEqual(["family-workers-v1"]);
  });
});
