// oxlint-disable effecttsgo/node-builtin-import -- Tests construct signed Pavra network keys and run a loopback relay socket.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import {
  parseNetwork,
  PAVRA_CLIENT_PAIRING_POLICY_FILE,
  readNetwork,
  type PavraNetwork,
} from "./network.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import {
  isMemberPeerPairingRequest,
  layer as pavraFleetLayer,
  makeMemberPeerPairingHandler,
  PavraFleet,
  PavraFleetPeerSender,
  sanitizeFleetClientLabel,
} from "./PavraFleet.ts";
import { isPavraPeerRejectedError, sendPeer } from "./peer.ts";
import { startPavraRelayHost } from "./relayHost.ts";

const RELAY_URL = "wss://relay.example";

function randomHex32(): string {
  return NodeCrypto.randomBytes(32).toString("hex");
}

function makeMemberNetwork(options?: {
  readonly name?: string;
  readonly relayUrl?: string;
  readonly coordinatorToken?: string;
  readonly allowClientPairing?: boolean;
}): { readonly network: PavraNetwork; readonly coordinatorToken: string } {
  const secretKey = randomHex32();
  const coordinatorToken = options?.coordinatorToken ?? randomHex32();
  const coordinatorDigest = NodeCrypto.createHash("sha256").update(coordinatorToken).digest("hex");
  const json: Record<string, unknown> = {
    version: 1,
    name: options?.name ?? "MacBook",
    role: "member",
    relayUrl: options?.relayUrl ?? RELAY_URL,
    secretKey,
    registrationKey: randomHex32(),
    projects: [],
    coordinatorDigest,
    members: [],
  };
  return {
    network: parseNetwork(JSON.stringify(json), {
      allowClientPairing: options?.allowClientPairing,
    }),
    coordinatorToken,
  };
}

function makeCoordinatorNetwork(
  members: ReadonlyArray<{
    readonly name: string;
    readonly origin: string;
    readonly token: string;
  }>,
  relayUrl = RELAY_URL,
): PavraNetwork {
  return parseNetwork(
    JSON.stringify({
      version: 1,
      name: "Spark",
      role: "coordinator",
      relayUrl,
      secretKey: randomHex32(),
      registrationKey: randomHex32(),
      projects: [],
      members,
    }),
  );
}

function fakeAssistantLayer(network: PavraNetwork | null) {
  return Layer.succeed(PavraAssistant, { network } as unknown as PavraAssistant["Service"]);
}

function makeFakeMemberDeps(options?: {
  readonly environmentId?: EnvironmentId;
  readonly label?: string;
  readonly policy?: ManagedPolicyDocument;
  readonly onCreatePairingLink?: (input: {
    readonly scopes?: ReadonlyArray<string>;
    readonly subject?: string;
    readonly label?: string;
    readonly ttl?: Duration.Duration;
  }) => void;
}) {
  let issuedCount = 0;
  const environmentId = options?.environmentId ?? EnvironmentId.make("env-macbook");
  const label = options?.label ?? "MacBook Pro";
  const auth = {
    createPairingLink: (input?: {
      readonly scopes?: ReadonlyArray<string>;
      readonly subject?: string;
      readonly label?: string;
      readonly ttl?: Duration.Duration;
    }) =>
      Effect.gen(function* () {
        const policy = yield* ManagedPolicy.ManagedPolicy;
        if (!ManagedLimits.allowsRemoteClients(policy)) {
          return yield* ManagedLimits.refuseRemoteClients(policy, "remote clients disabled");
        }
        options?.onCreatePairingLink?.(input ?? {});
        issuedCount += 1;
        const now = yield* DateTime.now;
        const expiresAt = DateTime.addDuration(now, input?.ttl ?? Duration.minutes(2));
        return {
          id: `link-${issuedCount}`,
          credential: `pavra-token-${issuedCount}`,
          scopes: input?.scopes ?? AuthStandardClientScopes,
          subject: input?.subject ?? "one-time-token",
          ...(input?.label !== undefined ? { label: input.label } : {}),
          createdAt: now,
          expiresAt,
        };
      }).pipe(Effect.provide(ManagedPolicy.layerTest(options?.policy))),
  } as unknown as EnvironmentAuth.EnvironmentAuth["Service"];

  const serverEnvironment = {
    getEnvironmentId: Effect.succeed(environmentId),
    getDescriptor: Effect.succeed({
      environmentId,
      label,
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0",
      capabilities: {},
    }),
  } as unknown as ServerEnvironment.ServerEnvironment["Service"];

  return Layer.mergeAll(
    Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth),
    Layer.succeed(ServerEnvironment.ServerEnvironment, serverEnvironment),
    ManagedPolicy.layerTest(options?.policy),
  );
}

async function startMinimalLoopbackRelay() {
  const server = NodeHttp.createServer();
  const wss = new WebSocketServer({ server });
  const hosts = new Map<string, WebSocket>();
  const clients = new Map<number, WebSocket>();
  let nextChannel = 1;
  let resolveHostReady!: () => void;
  const hostReady = new Promise<void>((resolve) => {
    resolveHostReady = resolve;
  });

  wss.on("connection", (ws, req) => {
    const url = req.url ?? "";
    const hostMatch = /^\/v1\/host\/([a-f0-9]{64})$/.exec(url);
    if (hostMatch) {
      const hostId = hostMatch[1]!;
      let registered = false;
      ws.send(Buffer.concat([Buffer.from([16]), NodeCrypto.randomBytes(32)]));
      ws.on("message", (data: Buffer, isBinary) => {
        if (!isBinary) return;
        if (!registered) {
          registered = true;
          hosts.set(hostId, ws);
          ws.send(Buffer.from([18]));
          resolveHostReady();
          return;
        }
        const opcode = data[0];
        const channelId = data.readUInt32BE(1);
        const client = clients.get(channelId);
        if (!client) return;
        if (opcode === 2) {
          client.send(data.subarray(5));
        } else if (opcode === 3) {
          clients.delete(channelId);
          client.close();
        }
      });
      ws.once("close", () => hosts.delete(hostId));
      return;
    }

    const clientMatch = /^\/v1\/connect\/([a-f0-9]{64})$/.exec(url);
    if (!clientMatch) {
      ws.close();
      return;
    }
    const hostWs = hosts.get(clientMatch[1]!);
    if (!hostWs) {
      ws.close();
      return;
    }
    const channelId = nextChannel++;
    clients.set(channelId, ws);
    const open = Buffer.allocUnsafe(5);
    open[0] = 1;
    open.writeUInt32BE(channelId, 1);
    hostWs.send(open);

    ws.on("message", (data: Buffer, isBinary) => {
      if (!isBinary) return;
      const frame = Buffer.allocUnsafe(5 + data.length);
      frame[0] = 2;
      frame.writeUInt32BE(channelId, 1);
      data.copy(frame, 5);
      hostWs.send(frame);
    });
    ws.once("close", () => {
      clients.delete(channelId);
      if (hostWs.readyState === WebSocket.OPEN) {
        const close = Buffer.allocUnsafe(5);
        close[0] = 3;
        close.writeUInt32BE(channelId, 1);
        hostWs.send(close);
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    relayUrl: `ws://127.0.0.1:${addr.port}`,
    hostReady,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close(() => server.close(() => resolve()));
      }),
  };
}

describe("PavraFleet", () => {
  it("recognizes mintClientPairing and describeFleetMember requests and ignores task/delivery/malformed bodies", () => {
    expect(isMemberPeerPairingRequest(JSON.stringify({ action: "mintClientPairing" }))).toBe(true);
    expect(
      isMemberPeerPairingRequest(JSON.stringify({ action: "mintClientPairing", label: "iPhone" })),
    ).toBe(true);
    expect(isMemberPeerPairingRequest(JSON.stringify({ action: "describeFleetMember" }))).toBe(
      true,
    );
    expect(
      isMemberPeerPairingRequest(JSON.stringify({ action: "status", id: "a".repeat(64) })),
    ).toBe(false);
    expect(
      isMemberPeerPairingRequest(JSON.stringify({ action: "delivery", id: "a".repeat(64) })),
    ).toBe(false);
    expect(isMemberPeerPairingRequest("not-json")).toBe(false);
    expect(isMemberPeerPairingRequest("[]")).toBe(false);
  });

  it("sanitizes and bounds client labels", () => {
    expect(sanitizeFleetClientLabel(undefined)).toBeUndefined();
    expect(sanitizeFleetClientLabel("   \u0000\u202e\n\t  ")).toBeUndefined();
    expect(sanitizeFleetClientLabel("  Mac\u0007  Desktop\u200b\nApp  ")).toBe("Mac Desktop App");
    expect(sanitizeFleetClientLabel("a".repeat(100))?.length).toBe(64);
  });

  it.effect("lists standalone, member, and coordinator fleet metadata accurately", () =>
    Effect.gen(function* () {
      const standalone = yield* PavraFleet.pipe(
        Effect.flatMap((fleet) => fleet.list),
        Effect.provide(pavraFleetLayer.pipe(Layer.provide(fakeAssistantLayer(null)))),
      );
      expect(standalone).toEqual({ role: "standalone", members: [] });

      const { network: memberAllowed, coordinatorToken } = makeMemberNetwork();
      const memberList = yield* PavraFleet.pipe(
        Effect.flatMap((fleet) => fleet.list),
        Effect.provide(pavraFleetLayer.pipe(Layer.provide(fakeAssistantLayer(memberAllowed)))),
      );
      expect(memberList).toEqual({
        role: "member",
        selfMachineId: memberAllowed.id,
        selfOrigin: memberAllowed.origin,
        allowClientPairing: true,
        members: [],
      });

      const { network: memberDisabled } = makeMemberNetwork({ allowClientPairing: false });
      const memberDisabledList = yield* PavraFleet.pipe(
        Effect.flatMap((fleet) => fleet.list),
        Effect.provide(pavraFleetLayer.pipe(Layer.provide(fakeAssistantLayer(memberDisabled)))),
      );
      expect(memberDisabledList.allowClientPairing).toBe(false);

      const coordinator = makeCoordinatorNetwork([
        { name: memberAllowed.name, origin: memberAllowed.origin, token: coordinatorToken },
      ]);
      const coordList = yield* PavraFleet.pipe(
        Effect.flatMap((fleet) => fleet.list),
        Effect.provide(pavraFleetLayer.pipe(Layer.provide(fakeAssistantLayer(coordinator)))),
      );
      expect(coordList).toEqual({
        role: "coordinator",
        selfMachineId: coordinator.id,
        selfOrigin: coordinator.origin,
        members: [
          {
            machineId: memberAllowed.id,
            name: "MacBook",
            origin: memberAllowed.origin,
            lastContactAt: null,
          },
        ],
      });
    }),
  );

  it.effect(
    "mints single-use pairing token end-to-end and caches only non-secret member metadata",
    () =>
      Effect.gen(function* () {
        const { network: member, coordinatorToken } = makeMemberNetwork();
        const coordinator = makeCoordinatorNetwork([
          { name: member.name, origin: member.origin, token: coordinatorToken },
        ]);
        const recordedCalls: Array<{
          readonly scopes?: ReadonlyArray<string>;
          readonly subject?: string;
          readonly label?: string;
          readonly ttl?: Duration.Duration;
        }> = [];
        const memberHandler = yield* makeMemberPeerPairingHandler(member).pipe(
          Effect.provide(
            makeFakeMemberDeps({
              environmentId: EnvironmentId.make("env-mac-pro"),
              label: "MacBook Pro",
              onCreatePairingLink: (input) => recordedCalls.push(input),
            }),
          ),
        );

        const fleetLayer = pavraFleetLayer.pipe(
          Layer.provide(fakeAssistantLayer(coordinator)),
          Layer.provide(Layer.succeed(PavraFleetPeerSender, (_peer, body) => memberHandler(body))),
        );

        const { issued, afterList } = yield* Effect.gen(function* () {
          const fleet = yield* PavraFleet;
          const issued = yield* fleet.issueMemberPairing({
            machineId: member.id,
            clientLabel: "  My \u0007Phone\nClient ",
          });
          const afterList = yield* fleet.list;
          return { issued, afterList };
        }).pipe(Effect.provide(fleetLayer));

        expect(recordedCalls).toHaveLength(1);
        expect(recordedCalls[0]?.scopes).toEqual(AuthStandardClientScopes);
        expect(recordedCalls[0]?.subject).toBe("one-time-token");
        expect(recordedCalls[0]?.label).toBe("Pavra coordinator: My Phone Client");
        expect(recordedCalls[0]?.ttl).toEqual(Duration.minutes(2));

        expect(issued).toMatchObject({
          machineId: member.id,
          name: "MacBook",
          origin: member.origin,
          environmentId: "env-mac-pro",
          label: "MacBook Pro",
          token: "pavra-token-1",
        });

        expect(afterList.members).toHaveLength(1);
        expect(afterList.members[0]?.environmentId).toBe("env-mac-pro");
        expect(typeof afterList.members[0]?.lastContactAt).toBe("string");
        expect(JSON.stringify(afterList)).not.toContain("pavra-token-1");
      }),
  );

  it.effect(
    "enforces role, unknown machine, unreachable, legacy unsupported, disabled, policy denied, and rate limit",
    () =>
      Effect.gen(function* () {
        const { network: member, coordinatorToken } = makeMemberNetwork();
        const coordinator = makeCoordinatorNetwork([
          { name: member.name, origin: member.origin, token: coordinatorToken },
        ]);

        // 1. Standalone and member fail with not_coordinator.
        for (const nonCoordinator of [null, member]) {
          const err = yield* PavraFleet.pipe(
            Effect.flatMap((fleet) => fleet.issueMemberPairing({ machineId: member.id })),
            Effect.flip,
            Effect.provide(pavraFleetLayer.pipe(Layer.provide(fakeAssistantLayer(nonCoordinator)))),
          );
          expect(err.code).toBe("not_coordinator");
        }

        // 2. Unknown machine fails with unknown_machine.
        const unknownErr = yield* PavraFleet.pipe(
          Effect.flatMap((fleet) => fleet.issueMemberPairing({ machineId: "f".repeat(64) })),
          Effect.flip,
          Effect.provide(pavraFleetLayer.pipe(Layer.provide(fakeAssistantLayer(coordinator)))),
        );
        expect(unknownErr.code).toBe("unknown_machine");

        // 3. Unreachable peer fails with unreachable.
        const unreachableErr = yield* PavraFleet.pipe(
          Effect.flatMap((fleet) => fleet.issueMemberPairing({ machineId: member.id })),
          Effect.flip,
          Effect.provide(
            pavraFleetLayer.pipe(
              Layer.provide(fakeAssistantLayer(coordinator)),
              Layer.provide(
                Layer.succeed(PavraFleetPeerSender, () =>
                  Effect.fail({ _tag: "Unreachable" } as const),
                ),
              ),
            ),
          ),
        );
        expect(unreachableErr.code).toBe("unreachable");

        // 4. Legacy peer rejecting action via relayHost error OR unknown JSON -> unsupported.
        for (const sender of [
          () => Effect.fail({ _tag: "Rejected" } as const),
          () => Effect.succeed(JSON.stringify({ ok: false, error: "unknown action" })),
          () => Effect.succeed("plain error"),
        ]) {
          const err = yield* PavraFleet.pipe(
            Effect.flatMap((fleet) => fleet.issueMemberPairing({ machineId: member.id })),
            Effect.flip,
            Effect.provide(
              pavraFleetLayer.pipe(
                Layer.provide(fakeAssistantLayer(coordinator)),
                Layer.provide(Layer.succeed(PavraFleetPeerSender, sender)),
              ),
            ),
          );
          expect(err.code).toBe("unsupported");
        }

        // 5. Member with allowClientPairing: false -> disabled (never mints).
        const { network: disabledMember, coordinatorToken: disabledToken } = makeMemberNetwork({
          allowClientPairing: false,
        });
        const disabledCoord = makeCoordinatorNetwork([
          { name: disabledMember.name, origin: disabledMember.origin, token: disabledToken },
        ]);
        let mintsOnDisabled = 0;
        const disabledHandler = yield* makeMemberPeerPairingHandler(disabledMember).pipe(
          Effect.provide(
            makeFakeMemberDeps({
              onCreatePairingLink: () => {
                mintsOnDisabled += 1;
              },
            }),
          ),
        );
        const disabledErr = yield* PavraFleet.pipe(
          Effect.flatMap((fleet) => fleet.issueMemberPairing({ machineId: disabledMember.id })),
          Effect.flip,
          Effect.provide(
            pavraFleetLayer.pipe(
              Layer.provide(fakeAssistantLayer(disabledCoord)),
              Layer.provide(
                Layer.succeed(PavraFleetPeerSender, (_peer, body) => disabledHandler(body)),
              ),
            ),
          ),
        );
        expect(disabledErr.code).toBe("disabled");
        expect(mintsOnDisabled).toBe(0);

        // 6. Member whose ManagedPolicy disallows remote clients, linkedEnvironments, or full-access -> denied.
        for (const restrictedPolicy of [
          {
            schemaVersion: 1,
            organization: "Acme",
            limits: { clients: ["desktop"] },
          } satisfies ManagedPolicyDocument,
          {
            schemaVersion: 1,
            organization: "Acme",
            limits: { linkedEnvironments: false },
          } satisfies ManagedPolicyDocument,
          {
            schemaVersion: 1,
            organization: "Acme",
            limits: { maxRuntimeMode: "approval-required" },
          } satisfies ManagedPolicyDocument,
        ]) {
          const deniedHandler = yield* makeMemberPeerPairingHandler(member).pipe(
            Effect.provide(makeFakeMemberDeps({ policy: restrictedPolicy })),
          );
          const deniedErr = yield* PavraFleet.pipe(
            Effect.flatMap((fleet) => fleet.issueMemberPairing({ machineId: member.id })),
            Effect.flip,
            Effect.provide(
              pavraFleetLayer.pipe(
                Layer.provide(fakeAssistantLayer(coordinator)),
                Layer.provide(
                  Layer.succeed(PavraFleetPeerSender, (_peer, body) => deniedHandler(body)),
                ),
              ),
            ),
          );
          expect(deniedErr.code).toBe("denied");
        }

        // 6b. Internal defect on member maps to structured `denied` (never wire rejection / unsupported).
        const defectiveAuth = {
          createPairingLink: () => Effect.die(new Error("boom")),
        } as unknown as EnvironmentAuth.EnvironmentAuth["Service"];
        const defectiveHandler = yield* makeMemberPeerPairingHandler(member).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(EnvironmentAuth.EnvironmentAuth, defectiveAuth),
              Layer.succeed(ServerEnvironment.ServerEnvironment, {
                getEnvironmentId: Effect.succeed(EnvironmentId.make("env-defect")),
                getDescriptor: Effect.succeed({
                  environmentId: EnvironmentId.make("env-defect"),
                  label: "Defect",
                  platform: { os: "darwin", arch: "arm64" },
                  serverVersion: "0.0.0",
                  capabilities: {},
                }),
              } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
              ManagedPolicy.layerTest(),
            ),
          ),
        );
        const defectErr = yield* PavraFleet.pipe(
          Effect.flatMap((fleet) => fleet.issueMemberPairing({ machineId: member.id })),
          Effect.flip,
          Effect.provide(
            pavraFleetLayer.pipe(
              Layer.provide(fakeAssistantLayer(coordinator)),
              Layer.provide(
                Layer.succeed(PavraFleetPeerSender, (_peer, body) => defectiveHandler(body)),
              ),
            ),
          ),
        );
        expect(defectErr.code).toBe("denied");

        // 7. Member sliding-window rate limit: 10 mints per 60s, 11th -> rate_limited, recovers after 60s.
        const rateLimitedHandler = yield* makeMemberPeerPairingHandler(member).pipe(
          Effect.provide(makeFakeMemberDeps()),
        );
        const rateLimitedLayer = pavraFleetLayer.pipe(
          Layer.provide(fakeAssistantLayer(coordinator)),
          Layer.provide(
            Layer.succeed(PavraFleetPeerSender, (_peer, body) => rateLimitedHandler(body)),
          ),
        );
        yield* Effect.gen(function* () {
          const fleet = yield* PavraFleet;
          for (let i = 0; i < 10; i++) {
            const res = yield* fleet.issueMemberPairing({ machineId: member.id });
            expect(res.token).toBe(`pavra-token-${i + 1}`);
          }
          const eleventh = yield* fleet
            .issueMemberPairing({ machineId: member.id })
            .pipe(Effect.flip);
          expect(eleventh.code).toBe("rate_limited");

          yield* TestClock.adjust("61 seconds");
          const recovered = yield* fleet.issueMemberPairing({ machineId: member.id });
          expect(recovered.token).toBe("pavra-token-11");
        }).pipe(Effect.provide(rateLimitedLayer));
      }),
  );

  it.effect(
    "skips token minting via describeFleetMember when member environmentId is already known",
    () =>
      Effect.gen(function* () {
        const { network: member, coordinatorToken } = makeMemberNetwork();
        const coordinator = makeCoordinatorNetwork([
          { name: member.name, origin: member.origin, token: coordinatorToken },
        ]);
        let mintCount = 0;
        let peerSendCount = 0;
        const memberHandler = yield* makeMemberPeerPairingHandler(member).pipe(
          Effect.provide(
            makeFakeMemberDeps({
              environmentId: EnvironmentId.make("env-lan-mac"),
              label: "MacBook LAN",
              onCreatePairingLink: () => {
                mintCount += 1;
              },
            }),
          ),
        );
        const fleetLayer = pavraFleetLayer.pipe(
          Layer.provide(fakeAssistantLayer(coordinator)),
          Layer.provide(
            Layer.succeed(PavraFleetPeerSender, (_peer, body) => {
              peerSendCount += 1;
              return memberHandler(body);
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const fleet = yield* PavraFleet;
          // 1st call: coordinator cache is cold -> sends describeFleetMember, matches knownEnvironmentIds, mints 0 tokens.
          const first = yield* fleet.issueMemberPairing({
            machineId: member.id,
            knownEnvironmentIds: [EnvironmentId.make("env-lan-mac")],
          });
          expect(first).toEqual({
            machineId: member.id,
            name: "MacBook",
            origin: member.origin,
            environmentId: "env-lan-mac",
            label: "MacBook LAN",
          });
          expect(first.token).toBeUndefined();
          expect(mintCount).toBe(0);
          expect(peerSendCount).toBe(1);

          // 2nd call: coordinator cache is warm -> answers immediately with 0 peer round-trips and 0 mints.
          const second = yield* fleet.issueMemberPairing({
            machineId: member.id,
            knownEnvironmentIds: [EnvironmentId.make("env-lan-mac")],
          });
          expect(second.token).toBeUndefined();
          expect(mintCount).toBe(0);
          expect(peerSendCount).toBe(1);

          // 3rd call without knownEnvironmentIds (e.g. explicit Connect): mints a fresh one-time token.
          const third = yield* fleet.issueMemberPairing({ machineId: member.id });
          expect(third.token).toBe("pavra-token-1");
          expect(mintCount).toBe(1);
          expect(peerSendCount).toBe(2);
        }).pipe(Effect.provide(fleetLayer));
      }),
  );

  it.live(
    "reads sibling pavra-client-pairing.json without breaking pavra-network.json rollback and fails closed on invalid policy",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() =>
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pavra-fleet-policy-")),
        ),
        (stateDir) =>
          Effect.gen(function* () {
            const secretsDir = NodePath.join(stateDir, "secrets");
            NodeFS.mkdirSync(secretsDir, { mode: 0o700, recursive: true });
            const rawNetwork = JSON.stringify({
              version: 1,
              name: "MacBook",
              role: "member",
              relayUrl: RELAY_URL,
              secretKey: randomHex32(),
              registrationKey: randomHex32(),
              projects: [],
              coordinatorDigest: randomHex32(),
              members: [],
            });
            NodeFS.writeFileSync(NodePath.join(secretsDir, "pavra-network.json"), rawNetwork, {
              mode: 0o600,
            });

            // Default (policy file absent) -> allowClientPairing: true.
            const defaultNet = yield* Effect.promise(() => readNetwork(stateDir));
            expect(defaultNet?.allowClientPairing).toBe(true);

            // Explicit opt-out in sibling file -> allowClientPairing: false.
            const policyPath = NodePath.join(secretsDir, PAVRA_CLIENT_PAIRING_POLICY_FILE);
            NodeFS.writeFileSync(
              policyPath,
              JSON.stringify({ version: 1, allowClientPairing: false }),
              { mode: 0o600 },
            );
            const disabledNet = yield* Effect.promise(() => readNetwork(stateDir));
            expect(disabledNet?.allowClientPairing).toBe(false);

            // World-readable policy file -> fails closed.
            NodeFS.chmodSync(policyPath, 0o644);
            const insecureErr = yield* Effect.promise(() =>
              readNetwork(stateDir).then(
                () => null,
                (err: unknown) => err,
              ),
            );
            expect(insecureErr).toBeInstanceOf(Error);

            // Malformed policy file -> fails closed.
            NodeFS.chmodSync(policyPath, 0o600);
            NodeFS.writeFileSync(policyPath, "{not-json", { mode: 0o600 });
            const corruptErr = yield* Effect.promise(() =>
              readNetwork(stateDir).then(
                () => null,
                (err: unknown) => err,
              ),
            );
            expect(corruptErr).toBeInstanceOf(Error);
          }),
        (stateDir) => Effect.sync(() => NodeFS.rmSync(stateDir, { recursive: true, force: true })),
      ),
  );

  it.live(
    "distinguishes legacy member rejection (PavraPeerRejectedError -> unsupported) over real Noise relay",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => startMinimalLoopbackRelay()),
        (relay) =>
          Effect.gen(function* () {
            const secretKey = randomHex32();
            const token = randomHex32();
            const digest = NodeCrypto.createHash("sha256").update(token).digest("hex");
            const member = parseNetwork(
              JSON.stringify({
                version: 1,
                name: "LegacyMac",
                role: "member",
                relayUrl: relay.relayUrl,
                secretKey,
                registrationKey: randomHex32(),
                projects: [],
                coordinatorDigest: digest,
                members: [],
              }),
            );
            const publicKey = noisePublicKey(Uint8Array.from(Buffer.from(secretKey, "hex")));
            expect(member.id).toBe(pavraHostId(publicKey));
            expect(member.origin).toBe(pavraRelayOrigin(relay.relayUrl, publicKey));

            const coordinator = makeCoordinatorNetwork(
              [{ name: member.name, origin: member.origin, token }],
              relay.relayUrl,
            );
            const peer = coordinator.members[0]!;

            yield* Effect.acquireRelease(
              Effect.sync(() =>
                startPavraRelayHost({
                  network: member,
                  destination: { address: "127.0.0.1", port: 1 },
                  // Simulate a legacy member whose PavraTaskEngine rejects unknown peer actions.
                  receivePeer: () => Promise.reject(new Error("Unknown peer action")),
                }),
              ),
              (stop) => Effect.sync(() => stop()),
            );
            yield* Effect.promise(() => relay.hostReady);

            const caught = yield* Effect.promise(() =>
              sendPeer(
                peer,
                JSON.stringify({ action: "mintClientPairing" }),
                new AbortController().signal,
              ).then(
                () => null,
                (error: unknown) => error,
              ),
            );
            expect(isPavraPeerRejectedError(caught)).toBe(true);

            const failure = yield* PavraFleet.pipe(
              Effect.flatMap((fleet) => fleet.issueMemberPairing({ machineId: member.id })),
              Effect.flip,
              Effect.provide(pavraFleetLayer.pipe(Layer.provide(fakeAssistantLayer(coordinator)))),
            );
            expect(failure.code).toBe("unsupported");
          }).pipe(Effect.scoped),
        (relay) => Effect.promise(() => relay.close()),
      ),
  );
});
