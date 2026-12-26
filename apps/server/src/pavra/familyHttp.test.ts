// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test DPoP signature tampering with a generated P-256 key.
import * as NodeCrypto from "node:crypto";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import {
  PAVRA_FAMILY_DEVICE_PATH,
  PAVRA_FAMILY_MAX_BODY_BYTES,
  type PavraFamilyErrorCode,
  type PavraFamilyRequest,
  type PavraFamilySession,
  pavraFamilyProofInput,
} from "@t3tools/contracts/pavraFamily";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { computeDpopAccessTokenHash, type DpopPublicJwk } from "@t3tools/shared/dpop";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as RpcTest from "effect/rpc/RpcTest";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { DPOP_REPLAY_MARKER_PREFIX } from "../auth/dpop.ts";
import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as Ws from "../ws.ts";
import * as PavraAssistant from "./PavraAssistant.ts";
import * as PavraDeliveries from "./PavraDeliveries.ts";
import * as PavraFamily from "./PavraFamily.ts";
import * as PavraFamilyChat from "./PavraFamilyChat.ts";
import * as PavraFamilyGateway from "./PavraFamilyGateway.ts";
import * as PavraFamilyGatewayBridge from "./PavraFamilyGatewayBridge.ts";
import * as PavraFamilyResponder from "./PavraFamilyResponder.ts";
import * as PavraFleet from "./PavraFleet.ts";
import * as FamilyHttp from "./familyHttp.ts";
import * as PavraJournalService from "./PavraJournalService.ts";
import * as PavraMemoryService from "./PavraMemoryService.ts";
import { parseNetwork, type PavraNetwork } from "./network.ts";
import * as PavraRoutines from "./PavraRoutines.ts";
import * as PavraTaskEngine from "./PavraTaskEngine.ts";

type DpopKey = ReturnType<typeof makeDpopKey>;
type ActiveSession = Extract<PavraFamilySession, { readonly state: "active" }>;
type PendingSession = Extract<PavraFamilySession, { readonly state: "pending" }>;

const UNKNOWN_DEVICE_ID = "11111111-1111-4111-8111-111111111111";
const STATUS_PROBE: PavraFamilyRequest["command"] = {
  action: "status",
  deviceId: UNKNOWN_DEVICE_ID,
};
const SECRET_INVITE_KEY = "f".repeat(64);
const UTF8_ENCODER = new TextEncoder();

const ALL_OWNER_SCOPES = [
  AuthAccessWriteScope,
  AuthAccessReadScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
] as const;

const FamilyAdminOnlyGroup = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      typeof WS_METHODS.pavraFamilyAdmin
    > => tag !== WS_METHODS.pavraFamilyAdmin,
  ),
);

const makeTestNetworkJson = (role: "coordinator" | "member", seed = "a"): string =>
  JSON.stringify({
    version: 1,
    name: role === "coordinator" ? "Family Coordinator" : "Family Member",
    role,
    relayUrl: "ws://127.0.0.1:24931",
    secretKey: seed.repeat(64),
    registrationKey: "b".repeat(64),
    members: [],
    projects: [],
  });

const makeTestNetwork = (role: "coordinator" | "member", seed = "a"): PavraNetwork =>
  parseNetwork(makeTestNetworkJson(role, seed));

interface SendOptions {
  readonly key: DpopKey;
  readonly command?: PavraFamilyRequest["command"];
  readonly hostId?: string;
  readonly body?: string;
  readonly bodyBytes?: Uint8Array;
  readonly path?: string;
  readonly method?: string;
  readonly iatOffsetSeconds?: number;
  readonly dpopUrl?: string;
  readonly dpopMethod?: string;
  readonly dpopToken?: string;
  readonly dpopOverride?: string | null;
  readonly headers?: Readonly<Record<string, string>>;
  readonly omitForwardedProto?: boolean;
  readonly hostOverride?: string;
}

interface DeviceReply {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly json: () => unknown;
  readonly dpop: string | null;
  readonly body: string;
}

const expectError = (
  reply: DeviceReply,
  status: number,
  error: PavraFamilyErrorCode,
  forbidden: ReadonlyArray<string> = [],
) => {
  expect(reply.status).toBe(status);
  expect(reply.headers.get("cache-control")).toBe("no-store");
  expect(reply.json()).toEqual({ error });
  for (const secret of forbidden) {
    expect(reply.text).not.toContain(secret);
  }
};

const makeLeakedPrivateJwkProof = (url: string, body: string, iat: number) => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const privateJwk = privateKey.export({ format: "jwk" }) as DpopPublicJwk & { readonly d: string };
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = b64({
    typ: "dpop+jwt",
    alg: "ES256",
    jwk: { ...(publicKey.export({ format: "jwk" }) as DpopPublicJwk), d: privateJwk.d },
  });
  const payload = b64({
    htm: "POST",
    htu: url,
    jti: "private-key-jwk",
    iat,
    ath: computeDpopAccessTokenHash(pavraFamilyProofInput(body)),
  });
  const sig = NodeCrypto.sign("sha256", Buffer.from(`${header}.${payload}`), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return { proof: `${header}.${payload}.${sig}`, privateD: privateJwk.d };
};

const makeFamilyHarness = Effect.fn("TestFamilyHttp.makeFamilyHarness")(function* (
  role: "coordinator" | "member" | "unbound" = "coordinator",
  startup?: ServerRuntimeStartup.ServerRuntimeStartup["Service"],
) {
  yield* TestClock.setTime(Date.parse("2026-12-17T12:00:00Z"));
  const requestContext = Context.make(Clock.Clock, yield* Clock.Clock);
  const layerSeedNetwork = Layer.effectDiscard(
    Effect.gen(function* () {
      if (role === "unbound") return;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(config.secretsDir, { recursive: true, mode: 0o700 });
      const networkPath = path.join(config.secretsDir, "pavra-network.json");
      yield* fs.writeFileString(networkPath, makeTestNetworkJson(role));
      yield* fs.chmod(networkPath, 0o600);
    }),
  );
  // One shared PavraFamily.layer instance feeds both WS admin RPC and the HTTP device route.
  const layerShared = Layer.mergeAll(
    PavraFamilyChat.layer,
    PavraFamilyGateway.layer,
    PavraFamilyGatewayBridge.layer,
    PavraFleet.layer,
    PavraMemoryService.layer.pipe(Layer.provideMerge(PavraJournalService.layer)),
    PavraRoutines.layer,
    PavraDeliveries.layer,
    HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak)),
  ).pipe(
    Layer.provideMerge(PavraFamily.layer),
    Layer.provideMerge(
      Layer.succeed(PavraFamilyResponder.PavraFamilyResponder, {
        generateReply: () => Effect.succeed("ok"),
      }),
    ),
    Layer.provideMerge(PavraTaskEngine.layer),
    Layer.provideMerge(PavraAssistant.layer),
    Layer.provideMerge(
      Layer.succeed(
        ServerRuntimeStartup.ServerRuntimeStartup,
        startup ?? {
          awaitCommandReady: Effect.void,
          markHttpListening: Effect.void,
          enqueueCommand: (effect) => effect,
        },
      ),
    ),
    Layer.provideMerge(
      layerSeedNetwork.pipe(
        Layer.provideMerge(makeMcpTestBaseLayer({ prefix: "t3-pavra-family-http-" })),
      ),
    ),
  );
  const env = yield* Layer.build(layerShared);
  const config = Context.get(env, ServerConfig.ServerConfig);
  const fs = Context.get(env, FileSystem.FileSystem);
  const network = Context.get(env, PavraAssistant.PavraAssistant).network;
  const target = network ?? makeTestNetwork("coordinator");

  const webHandler = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        FamilyHttp.layer.pipe(Layer.provideMerge(Layer.succeedContext(env))),
        { disableLogger: true },
      ),
    ),
    (handle) => Effect.promise(() => handle.dispose()),
  );
  const wsClient = yield* RpcTest.makeClient(FamilyAdminOnlyGroup).pipe(
    Effect.provide(
      Ws.layerPavraWsRpc.pipe(
        Layer.provide(Layer.succeedContext(env)),
        Layer.merge(RpcAuthorization.layer(ALL_OWNER_SCOPES)),
      ),
    ),
  );

  const nowEpochSeconds = () =>
    DateTime.now.pipe(Effect.map((now) => Math.floor(now.epochMilliseconds / 1_000)));
  const replayMarkers = () =>
    fs.readDirectory(config.secretsDir).pipe(
      Effect.map((entries) => entries.filter((name) => name.startsWith(DPOP_REPLAY_MARKER_PREFIX))),
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
    );

  const send = Effect.fn("TestFamilyHttp.send")(function* (input: SendOptions) {
    const method = input.method ?? "POST";
    const path = input.path ?? PAVRA_FAMILY_DEVICE_PATH;
    const body =
      input.body ??
      (input.command
        ? JSON.stringify({
            hostId: input.hostId ?? target.id,
            command: input.command,
          } satisfies PavraFamilyRequest)
        : "");
    const iat = (yield* nowEpochSeconds()) + (input.iatOffsetSeconds ?? 0);
    const dpop =
      input.dpopOverride === undefined
        ? input.key.sign({
            method: input.dpopMethod ?? "POST",
            url: input.dpopUrl ?? `${target.origin}${PAVRA_FAMILY_DEVICE_PATH}`,
            token: input.dpopToken ?? pavraFamilyProofInput(body),
            iat,
          })
        : input.dpopOverride;
    const headers: Record<string, string> = {
      host: input.hostOverride ?? new URL(target.origin).host,
      "content-type": "application/json",
      ...(input.omitForwardedProto ? {} : { "x-forwarded-proto": "https" }),
      ...(dpop !== null ? { dpop } : {}),
      ...input.headers,
    };
    const requestBody =
      method === "GET" || method === "HEAD" ? undefined : (input.bodyBytes ?? body);
    const response = yield* Effect.promise(() =>
      webHandler.handler(
        new Request(`http://127.0.0.1${path}`, {
          method,
          headers,
          ...(requestBody !== undefined ? { body: requestBody } : {}),
        }),
        requestContext,
      ),
    );
    const text = yield* Effect.promise(() => response.text());
    return {
      status: response.status,
      headers: response.headers,
      text,
      json: () => JSON.parse(text) as unknown,
      dpop,
      body,
    } satisfies DeviceReply;
  });

  const ownerAdmin = wsClient[WS_METHODS.pavraFamilyAdmin];

  const joinDevice = Effect.fn("TestFamilyHttp.joinDevice")(function* (
    key: DpopKey,
    inviteKey: string,
    profile = { name: "Alice", avatar: "🐱" as "🐱" | null, label: "Android" },
  ) {
    const reply = yield* send({ key, command: { action: "join", key: inviteKey, ...profile } });
    expect(reply.status).toBe(200);
    expect(reply.headers.get("cache-control")).toBe("no-store");
    const session = reply.json() as PavraFamilySession;
    expect(session.state).toBe("active");
    if (session.state !== "active") throw new Error("expected active session");
    return { session, reply };
  });

  const inviteAndClaim = Effect.fn("TestFamilyHttp.inviteAndClaim")(function* (
    ownerKey: DpopKey,
    ownerDeviceId: string,
    newKey: DpopKey,
    label = "Mac",
  ) {
    const invReply = yield* send({
      key: ownerKey,
      command: { action: "inviteDevice", deviceId: ownerDeviceId },
    });
    expect(invReply.status).toBe(200);
    const invited = invReply.json() as ActiveSession;
    expect(invited.invitation?.key).toBeDefined();
    const claimReply = yield* send({
      key: newKey,
      command: { action: "claim", key: invited.invitation!.key, label },
    });
    expect(claimReply.status).toBe(200);
    const pending = claimReply.json() as PendingSession;
    expect(pending.state).toBe("pending");
    expect(pending.code).toMatch(/^[0-9]{8}$/);
    return pending;
  });

  return {
    network: target,
    ownerAdmin,
    nowEpochSeconds,
    replayMarkers,
    send,
    joinDevice,
    inviteAndClaim,
  };
});

describe("Pavra family HTTP device transport", () => {
  it.effect(
    "shares one PavraFamily.layer across owner WS admin and device HTTP lifecycle with immediate revocation",
    () =>
      Effect.gen(function* () {
        const ctx = yield* makeFamilyHarness("coordinator");
        const phoneKey = makeDpopKey();
        const tabletKey = makeDpopKey();

        const created = yield* ctx.ownerAdmin({ action: "invite" });
        expect(created.invitation).toMatchObject({ origin: ctx.network.origin, kind: "join" });

        const { session: joined } = yield* ctx.joinDevice(phoneKey, created.invitation!.key, {
          name: "小明",
          avatar: "🐱",
          label: "Android",
        });
        expect(joined.member.name).toBe("小明");

        const listed = yield* ctx.ownerAdmin({ action: "list" });
        expect(listed.members).toHaveLength(1);
        expect(listed.members[0]?.id).toBe(joined.member.id);
        expect(listed.members[0]?.devices[0]?.id).toBe(joined.deviceId);

        const pending = yield* ctx.inviteAndClaim(phoneKey, joined.deviceId, tabletKey);
        const confirmReply = yield* ctx.send({
          key: phoneKey,
          command: { action: "confirm", deviceId: joined.deviceId, code: pending.code },
        });
        expect(confirmReply.status).toBe(200);

        yield* ctx.ownerAdmin({ action: "revokeMember", memberId: joined.member.id });
        const revoked = yield* ctx.send({
          key: phoneKey,
          command: { action: "status", deviceId: joined.deviceId },
        });
        expect(revoked.status).toBe(200);
        expect(revoked.json()).toEqual({ state: "signedOut" });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces single-use DPoP replay protection on join, active status, and failed confirm",
    () =>
      Effect.gen(function* () {
        const ctx = yield* makeFamilyHarness("coordinator");
        const phoneKey = makeDpopKey();
        const tabletKey = makeDpopKey();
        const created = yield* ctx.ownerAdmin({ action: "invite" });

        const { session: joined, reply: joinReply } = yield* ctx.joinDevice(
          phoneKey,
          created.invitation!.key,
        );
        expect(yield* ctx.replayMarkers()).toHaveLength(1);
        expectError(
          yield* ctx.send({ key: phoneKey, body: joinReply.body, dpopOverride: joinReply.dpop }),
          401,
          "denied",
        );
        expect(yield* ctx.replayMarkers()).toHaveLength(1);

        const statusReply = yield* ctx.send({
          key: phoneKey,
          command: { action: "status", deviceId: joined.deviceId },
        });
        expect(statusReply.status).toBe(200);
        expect(statusReply.headers.get("cache-control")).toBe("no-store");
        expectError(
          yield* ctx.send({
            key: phoneKey,
            body: statusReply.body,
            dpopOverride: statusReply.dpop,
          }),
          401,
          "denied",
        );

        const pending = yield* ctx.inviteAndClaim(phoneKey, joined.deviceId, tabletKey);
        const wrongCode = pending.code === "00000000" ? "99999999" : "00000000";
        const badConfirm = yield* ctx.send({
          key: phoneKey,
          command: { action: "confirm", deviceId: joined.deviceId, code: wrongCode },
        });
        expectError(badConfirm, 403, "invalidCode", [wrongCode]);
        const markersAfterBadConfirm = (yield* ctx.replayMarkers()).length;
        expectError(
          yield* ctx.send({ key: phoneKey, body: badConfirm.body, dpopOverride: badConfirm.dpop }),
          401,
          "denied",
        );
        expect(yield* ctx.replayMarkers()).toHaveLength(markersAfterBadConfirm);

        expect(
          (yield* ctx.send({
            key: phoneKey,
            command: { action: "confirm", deviceId: joined.deviceId, code: pending.code },
          })).status,
        ).toBe(200);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "rejects wrong origins, protocols, proxy headers, query strings, methods, and alias paths without markers",
    () =>
      Effect.gen(function* () {
        const ctx = yield* makeFamilyHarness("coordinator");
        const key = makeDpopKey();
        const otherHost = new URL(makeTestNetwork("coordinator", "c").origin).host;

        const deniedCases: ReadonlyArray<Partial<SendOptions>> = [
          { omitForwardedProto: true },
          { hostOverride: "127.0.0.1:24873" },
          { hostOverride: otherHost },
          { headers: { "x-forwarded-host": otherHost } },
          { headers: { forwarded: `host=${otherHost};proto=https` } },
          { headers: { origin: "https://evil.example" } },
        ];
        for (const overrides of deniedCases) {
          expectError(yield* ctx.send({ key, command: STATUS_PROBE, ...overrides }), 403, "denied");
        }

        expectError(
          yield* ctx.send({
            key,
            command: STATUS_PROBE,
            path: `${PAVRA_FAMILY_DEVICE_PATH}?secret=${SECRET_INVITE_KEY}`,
          }),
          400,
          "invalid",
          [SECRET_INVITE_KEY],
        );
        expect((yield* ctx.send({ key, method: "GET", body: "" })).status).toBe(404);
        expect(
          (yield* ctx.send({
            key,
            command: STATUS_PROBE,
            path: `${PAVRA_FAMILY_DEVICE_PATH}/alias`,
          })).status,
        ).toBe(404);
        expect(yield* ctx.replayMarkers()).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "rejects ordinary auth headers, invalid content headers, and oversized bodies without markers",
    () =>
      Effect.gen(function* () {
        const ctx = yield* makeFamilyHarness("coordinator");
        const key = makeDpopKey();

        for (const headers of [
          { authorization: "Bearer env-secret-token" },
          { authorization: "DPoP env-secret-token" },
          { cookie: "pavra_next_session=env-cookie-secret" },
        ] as ReadonlyArray<Readonly<Record<string, string>>>) {
          expectError(yield* ctx.send({ key, command: STATUS_PROBE, headers }), 401, "denied", [
            "env-secret-token",
            "env-cookie-secret",
          ]);
        }

        const badContentCases: ReadonlyArray<Partial<SendOptions>> = [
          { command: STATUS_PROBE, headers: { "content-type": "text/plain" } },
          { command: STATUS_PROBE, headers: { "content-encoding": "gzip" } },
          { body: "" },
        ];
        for (const overrides of badContentCases) {
          expectError(yield* ctx.send({ key, ...overrides }), 400, "invalid");
        }

        const oversizedBody = JSON.stringify({
          hostId: ctx.network.id,
          command: {
            action: "join",
            key: SECRET_INVITE_KEY,
            name: "A".repeat(PAVRA_FAMILY_MAX_BODY_BYTES + 128),
            avatar: null,
            label: "Android",
          },
        });
        expectError(
          yield* ctx.send({
            key,
            body: oversizedBody,
            headers: { "content-length": String(UTF8_ENCODER.encode(oversizedBody).byteLength) },
          }),
          413,
          "invalid",
          [SECRET_INVITE_KEY],
        );
        expectError(yield* ctx.send({ key, body: oversizedBody }), 413, "invalid");
        expect(yield* ctx.replayMarkers()).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "binds DPoP ath strictly to raw UTF-8 bytes and rejects BOM-prefixed or non-canonical UTF-8 without markers",
    () =>
      Effect.gen(function* () {
        const ctx = yield* makeFamilyHarness("coordinator");
        const key = makeDpopKey();
        const created = yield* ctx.ownerAdmin({ action: "invite" });
        const joinBody = JSON.stringify({
          hostId: ctx.network.id,
          command: {
            action: "join",
            key: created.invitation!.key,
            name: "小明",
            avatar: "🐱",
            label: "Android",
          },
        } satisfies PavraFamilyRequest);
        const rawBytes = UTF8_ENCODER.encode(joinBody);
        const bomBytes = Uint8Array.of(0xef, 0xbb, 0xbf, ...rawBytes);
        const validProof = key.sign({
          method: "POST",
          url: `${ctx.network.origin}${PAVRA_FAMILY_DEVICE_PATH}`,
          token: pavraFamilyProofInput(joinBody),
          iat: yield* ctx.nowEpochSeconds(),
        });

        // Prepending a UTF-8 BOM to a signed body must fail `ath` without writing a marker.
        expectError(
          yield* ctx.send({ key, body: joinBody, bodyBytes: bomBytes, dpopOverride: validProof }),
          401,
          "denied",
          [created.invitation!.key],
        );
        // Signing a BOM-prefixed body matches raw bytes but fails strict JSON without writing a marker.
        expectError(
          yield* ctx.send({ key, body: `\uFEFF${joinBody}`, bodyBytes: bomBytes }),
          400,
          "invalid",
        );

        for (const bodyBytes of [
          Uint8Array.of(0xff, 0xfe, 0xfd), // invalid lead bytes
          Uint8Array.of(0xc0, 0xaf), // overlong '/'
          Uint8Array.of(0xed, 0xa0, 0x80), // UTF-16 high surrogate
          Uint8Array.of(0xe2, 0x82), // truncated 3-byte sequence
        ]) {
          expectError(
            yield* ctx.send({ key, bodyBytes, dpopOverride: validProof }),
            400,
            "invalid",
          );
        }
        expect(yield* ctx.replayMarkers()).toEqual([]);

        // Original unprefixed signed request still succeeds once (invite and jti stayed clean).
        const exact = yield* ctx.send({
          key,
          body: joinBody,
          bodyBytes: rawBytes,
          dpopOverride: validProof,
          headers: { "content-type": "application/json; charset=UTF-8" },
        });
        expect(exact.status).toBe(200);
        expect((exact.json() as PavraFamilySession).state).toBe("active");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "rejects invalid DPoP proofs and tampered bodies without echoing secrets or writing markers",
    () =>
      Effect.gen(function* () {
        const ctx = yield* makeFamilyHarness("coordinator");
        const otherNetwork = makeTestNetwork("coordinator", "c");
        const key = makeDpopKey();
        const iat = yield* ctx.nowEpochSeconds();
        const statusBody = JSON.stringify({
          hostId: ctx.network.id,
          command: STATUS_PROBE,
        } satisfies PavraFamilyRequest);
        const url = `${ctx.network.origin}${PAVRA_FAMILY_DEVICE_PATH}`;
        const validProof = key.sign({
          method: "POST",
          url,
          token: pavraFamilyProofInput(statusBody),
          iat,
        });
        const [headerPart, payloadPart, sigPart] = validProof.split(".");
        const tamperedSig = `${headerPart}.${payloadPart}.${sigPart!.slice(0, -2)}${sigPart!.endsWith("AA") ? "BB" : "AA"}`;
        const leaked = makeLeakedPrivateJwkProof(url, statusBody, iat);

        const badProofCases: ReadonlyArray<Partial<SendOptions>> = [
          { dpopOverride: null },
          { dpopOverride: "not-a-jwt" },
          { dpopOverride: tamperedSig },
          { body: `${statusBody} `, dpopToken: pavraFamilyProofInput(statusBody) },
          { dpopToken: statusBody },
          { dpopUrl: `${otherNetwork.origin}${PAVRA_FAMILY_DEVICE_PATH}` },
          { dpopMethod: "GET" },
          { iatOffsetSeconds: -600 },
          { dpopOverride: leaked.proof },
        ];
        for (const overrides of badProofCases) {
          expectError(yield* ctx.send({ key, body: statusBody, ...overrides }), 401, "denied", [
            validProof,
            leaked.privateD,
          ]);
        }
        expect(yield* ctx.replayMarkers()).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "rejects strict-schema violations, wrong hostId, and unauthorized probes without writing markers",
    () =>
      Effect.gen(function* () {
        const ctx = yield* makeFamilyHarness("coordinator");
        const otherNetwork = makeTestNetwork("coordinator", "c");
        const key = makeDpopKey();

        for (const body of [
          "{not-json",
          JSON.stringify({
            hostId: ctx.network.id,
            command: STATUS_PROBE,
            extra: SECRET_INVITE_KEY,
          }),
          JSON.stringify({
            hostId: ctx.network.id,
            command: {
              action: "join",
              key: SECRET_INVITE_KEY,
              name: "Alice",
              avatar: null,
              label: "Android",
              role: "owner",
            },
          }),
        ]) {
          expectError(yield* ctx.send({ key, body }), 400, "invalid", [
            SECRET_INVITE_KEY,
            "extra",
            "role",
          ]);
        }

        expectError(
          yield* ctx.send({ key, hostId: otherNetwork.id, command: STATUS_PROBE }),
          403,
          "denied",
        );
        expectError(
          yield* ctx.send({
            key,
            command: {
              action: "join",
              key: SECRET_INVITE_KEY,
              name: "Probe",
              avatar: null,
              label: "Web",
            },
          }),
          400,
          "invalid",
          [SECRET_INVITE_KEY],
        );

        const unknownStatus = yield* ctx.send({ key, command: STATUS_PROBE });
        expect(unknownStatus.status).toBe(200);
        expect(unknownStatus.json()).toEqual({ state: "signedOut" });
        expect(yield* ctx.replayMarkers()).toEqual([]);

        // Unauthorized probe against an active device leaves zero extra markers.
        const created = yield* ctx.ownerAdmin({ action: "invite" });
        const { session: joined } = yield* ctx.joinDevice(key, created.invitation!.key);
        const markerCount = (yield* ctx.replayMarkers()).length;
        expectError(
          yield* ctx.send({
            key: makeDpopKey(),
            command: { action: "status", deviceId: joined.deviceId },
          }),
          403,
          "denied",
        );
        expect(yield* ctx.replayMarkers()).toHaveLength(markerCount);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["unbound", "member"] as const)(
    "denies %s hosts before reading body or writing replay markers",
    (role) =>
      Effect.gen(function* () {
        const ctx = yield* makeFamilyHarness(role);
        expectError(yield* ctx.send({ key: makeDpopKey(), command: STATUS_PROBE }), 403, "denied");
        expect(yield* ctx.replayMarkers()).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "returns 503 unavailable when ServerRuntimeStartup rejects commands during shutdown",
    () =>
      Effect.gen(function* () {
        const ctx = yield* makeFamilyHarness("coordinator", {
          awaitCommandReady: Effect.void,
          markHttpListening: Effect.void,
          enqueueCommand: () =>
            Effect.fail(
              new ServerRuntimeStartup.ServerRuntimeStartupError({
                mode: "web",
                host: "127.0.0.1",
                port: 0,
                cause: "shutting down",
              }),
            ),
        });
        expectError(
          yield* ctx.send({ key: makeDpopKey(), command: STATUS_PROBE }),
          503,
          "unavailable",
        );
      }).pipe(Effect.scoped),
  );
});
