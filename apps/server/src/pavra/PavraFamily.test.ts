// oxlint-disable effecttsgo/node-builtin-import -- Verify private ledger file permissions, symlink refusal, and restart persistence in isolated temp directories.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  PavraFamilyAdminResult,
  PavraFamilySession,
  type PavraFamilyAdminInput,
  type PavraFamilyAvatar,
  type PavraFamilyErrorCode,
  type PavraFamilyRequest,
} from "@t3tools/contracts/pavraFamily";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { ServerConfig } from "../config.ts";
import {
  DEVICE_INVITE_TTL_MS,
  JOIN_INVITE_TTL_MS,
  MAX_ACTIVE_JOIN_INVITES,
  MAX_CONFIRM_ATTEMPTS,
  MAX_DEVICES_PER_MEMBER,
  MAX_MEMBERS,
  MAX_STORED_INVITES,
  familyLedgerPath,
  familyStore,
} from "./familyStore.ts";
import type { PavraNetwork } from "./network.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraFamily from "./PavraFamily.ts";

const START_TIME_MS = Date.parse("2026-12-17T10:00:00.000Z");
const UNKNOWN_DEVICE_ID = "11111111-1111-4111-8111-111111111111";
const REPLAY_FAIL = Effect.fail(new PavraFamily.PavraFamilyFailure({ code: "denied" }));

const decodeAdmin = Schema.decodeUnknownSync(PavraFamilyAdminResult, {
  errors: "first",
  onExcessProperty: "error",
});
const decodeSession = Schema.decodeUnknownSync(PavraFamilySession, {
  errors: "first",
  onExcessProperty: "error",
});

const makeNetwork = (role: "coordinator" | "member" | null, seed = 7): PavraNetwork | null => {
  if (role === null) return null;
  const secretKey = new Uint8Array(32).fill(seed);
  const publicKey = noisePublicKey(secretKey);
  const relayUrl = "ws://127.0.0.1:24931";
  return {
    version: 1,
    id: pavraHostId(publicKey),
    name: role === "coordinator" ? "Spark" : "Mac",
    role,
    relayUrl,
    origin: pavraRelayOrigin(relayUrl, publicKey),
    secretKey,
    registrationKey: "1".repeat(64),
    projects: [],
    members: [],
  } as unknown as PavraNetwork;
};

const makeServiceLayer = (stateDir: string, network: PavraNetwork | null) =>
  PavraFamily.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerConfig, {
          stateDir,
          secretsDir: NodePath.join(stateDir, "secrets"),
        } as unknown as ServerConfig["Service"]),
        Layer.succeed(PavraAssistant, { network } as unknown as PavraAssistant["Service"]),
        NodeCrypto.layer,
      ),
    ),
  );

type FamilyCall = Effect.Effect<
  PavraFamilyAdminResult | PavraFamilySession,
  PavraFamily.PavraFamilyFailure
>;

const expectFail = (effect: FamilyCall, expected: PavraFamilyErrorCode) =>
  effect.pipe(
    Effect.flip,
    Effect.tap((error) =>
      Effect.sync(() => {
        expect(error).toBeInstanceOf(PavraFamily.PavraFamilyFailure);
        expect(error.code).toBe(expected);
      }),
    ),
  );

const expectSingleWinner = <A>(
  effects: ReadonlyArray<Effect.Effect<A, PavraFamily.PavraFamilyFailure>>,
  failureCode: PavraFamilyErrorCode,
) =>
  Effect.forEach(effects, Effect.result, { concurrency: "unbounded" }).pipe(
    Effect.map((outcomes) => {
      const ok = outcomes.filter((o) => o._tag === "Success");
      const err = outcomes.filter((o) => o._tag === "Failure");
      expect(ok).toHaveLength(1);
      expect(err).toHaveLength(1);
      expect(err[0]!.failure.code).toBe(failureCode);
      return ok[0]!.success;
    }),
  );

const mountHarness = (stateDir: string, network: PavraNetwork | null) =>
  Effect.gen(function* () {
    const secretsDir = NodePath.join(stateDir, "secrets");
    const ledgerPath = familyLedgerPath(secretsDir);
    const hostId = network?.id ?? "a".repeat(64);
    let consumes = 0;

    const service = yield* Effect.scoped(
      Layer.build(makeServiceLayer(stateDir, network)).pipe(
        Effect.flatMap((ctx) => Effect.service(PavraFamily.PavraFamily).pipe(Effect.provide(ctx))),
      ),
    );
    const defaultConsume: Effect.Effect<void, PavraFamily.PavraFamilyFailure> = Effect.sync(() => {
      consumes += 1;
    });

    const admin = (input: PavraFamilyAdminInput) =>
      service.admin(input).pipe(Effect.tap((res) => Effect.sync(() => decodeAdmin(res))));
    const rawAdmin = (input: unknown) => service.admin(input as PavraFamilyAdminInput);
    const device = (
      command: PavraFamilyRequest["command"],
      thumbprint: string,
      opts?: {
        readonly hostId?: string;
        readonly consume?: Effect.Effect<void, PavraFamily.PavraFamilyFailure>;
      },
    ) =>
      service
        .device(
          { hostId: opts?.hostId ?? hostId, command },
          thumbprint,
          opts?.consume ?? defaultConsume,
        )
        .pipe(Effect.tap((res) => Effect.sync(() => decodeSession(res))));
    const rawDevice = (request: unknown, thumbprint: string) =>
      service.device(request as PavraFamilyRequest, thumbprint, defaultConsume);

    const joinMember = (
      thumbprint: string,
      profile: {
        readonly name: string;
        readonly avatar: PavraFamilyAvatar;
        readonly label: string;
      } = { name: "Alice", avatar: "🐱", label: "Phone" },
    ) =>
      Effect.gen(function* () {
        const invited = yield* admin({ action: "invite" });
        const key = invited.invitation!.key;
        const session = yield* device({ action: "join", key, ...profile }, thumbprint);
        expect(session.state).toBe("active");
        if (session.state !== "active") throw new Error("expected active session");
        return { key, inviteId: invited.invites.at(-1)!.id, session };
      });

    const issueDeviceInvite = (deviceId: string, thumbprint: string) =>
      Effect.gen(function* () {
        const session = yield* device({ action: "inviteDevice", deviceId }, thumbprint);
        expect(session.state).toBe("active");
        if (session.state !== "active" || !session.invitation) {
          throw new Error("expected active device invitation");
        }
        return { key: session.invitation.key, inviteId: session.invites[0]!.id, session };
      });

    const claimDevice = (key: string, thumbprint: string, label = "Mac") =>
      Effect.gen(function* () {
        const pending = yield* device({ action: "claim", key, label }, thumbprint);
        expect(pending.state).toBe("pending");
        if (pending.state !== "pending") throw new Error("expected pending session");
        return pending;
      });

    const addConfirmedDevice = (
      approverId: string,
      approverThumb: string,
      newThumb: string,
      label = "Mac",
    ) =>
      Effect.gen(function* () {
        const invite = yield* issueDeviceInvite(approverId, approverThumb);
        const pending = yield* claimDevice(invite.key, newThumb, label);
        const confirmed = yield* device(
          { action: "confirm", deviceId: approverId, code: pending.code },
          approverThumb,
        );
        expect(confirmed.state).toBe("active");
        if (confirmed.state !== "active") throw new Error("expected confirmed active session");
        return { deviceId: pending.deviceId, inviteKey: invite.key, confirmed };
      });

    return {
      service,
      stateDir,
      secretsDir,
      ledgerPath,
      hostId,
      origin: network?.origin ?? "",
      consumeCount: () => consumes,
      resetConsumes: () => {
        consumes = 0;
      },
      admin,
      rawAdmin,
      device,
      rawDevice,
      status: (deviceId: string, thumb: string) => device({ action: "status", deviceId }, thumb),
      confirm: (
        deviceId: string,
        code: string,
        thumb: string,
        opts?: { readonly consume?: Effect.Effect<void, PavraFamily.PavraFamilyFailure> },
      ) => device({ action: "confirm", deviceId, code }, thumb, opts),
      logout: (deviceId: string, thumb: string) => device({ action: "logout", deviceId }, thumb),
      joinMember,
      issueDeviceInvite,
      claimDevice,
      addConfirmedDevice,
      readRaw: () => Effect.promise(() => NodeFSP.readFile(ledgerPath, "utf8")),
      writeRaw: (content: string) =>
        Effect.promise(() => NodeFSP.writeFile(ledgerPath, content, { mode: 0o600 })),
      restart: (networkOverride?: PavraNetwork | null) =>
        mountHarness(stateDir, networkOverride !== undefined ? networkOverride : network),
    };
  });

const makeHarness = Effect.fn("TestPavraFamily.makeHarness")(function* (
  role: "coordinator" | "member" | null = "coordinator",
  seed?: number,
) {
  yield* TestClock.setTime(START_TIME_MS);
  const stateDir = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-family-ledger-"))),
    (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
  return yield* mountHarness(stateDir, makeNetwork(role, seed));
});

describe("PavraFamily server ledger", () => {
  it.effect.each(["unbound", "member"] as const)(
    "starts cleanly on %s host and denies all calls before consume without writing a ledger",
    (role) =>
      Effect.gen(function* () {
        const h = yield* makeHarness(role === "unbound" ? null : role);
        for (const call of [
          h.admin({ action: "list" }),
          h.admin({ action: "invite" }),
          h.status(UNKNOWN_DEVICE_ID, "thumb-non-coord"),
          h.device(
            { action: "join", key: "b".repeat(64), name: "Alice", avatar: null, label: "Phone" },
            "thumb-non-coord",
          ),
        ]) {
          yield* expectFail(call, "denied");
        }
        expect(h.consumeCount()).toBe(0);
        const exists = yield* Effect.promise(() =>
          NodeFSP.access(h.ledgerPath).then(
            () => true,
            () => false,
          ),
        );
        expect(exists).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "rejects probes, wrong hostId, excess fields, and invalid text without calling consume",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const joinKey = (yield* h.admin({ action: "invite" })).invitation!.key;
        const baseJoin = {
          action: "join" as const,
          key: joinKey,
          name: "Alice",
          avatar: "🐱" as const,
          label: "Phone",
        };
        const cases: ReadonlyArray<readonly [FamilyCall, PavraFamilyErrorCode]> = [
          [h.device(baseJoin, "thumb-a", { hostId: "0".repeat(64) }), "denied"],
          [h.device(baseJoin, "bad thumbprint with spaces"), "invalid"],
          [h.rawDevice({ hostId: h.hostId, extra: true, command: baseJoin }, "thumb-a"), "invalid"],
          [
            h.rawDevice(
              { hostId: h.hostId, command: { ...baseJoin, name: "Alice\u202E", avatar: null } },
              "thumb-a",
            ),
            "invalid",
          ],
          [
            h.rawDevice(
              { hostId: h.hostId, command: { ...baseJoin, label: "Phone\n1", avatar: null } },
              "thumb-a",
            ),
            "invalid",
          ],
          [h.device({ ...baseJoin, key: "f".repeat(64), avatar: null }, "thumb-a"), "invalid"],
          [h.device({ action: "claim", key: joinKey, label: "Phone" }, "thumb-a"), "invalid"],
          [h.rawAdmin({ action: "list", extra: 1 }), "invalid"],
        ];
        for (const [effect, expected] of cases) yield* expectFail(effect, expected);
        expect(yield* h.status(UNKNOWN_DEVICE_ID, "thumb-probe")).toEqual({ state: "signedOut" });
        expect(h.consumeCount()).toBe(0);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "joins, updates profile without nickname recovery, and writes private 0600 ledger without raw keys or codes",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const created = yield* h.admin({ action: "invite" });
        expect(created.invitation).toMatchObject({ origin: h.origin, kind: "join" });
        expect(created.invitation!.key).toMatch(/^[0-9a-f]{64}$/);
        expect(created.invites).toHaveLength(1);
        expect(created.invites[0]!.id).not.toBe(created.invitation!.key);
        const listed = yield* h.admin({ action: "list" });
        expect(listed.invitation).toBeUndefined();
        expect(listed.invites).toHaveLength(1);

        const joined = yield* h.device(
          {
            action: "join",
            key: created.invitation!.key,
            name: "  小明  ",
            avatar: "🐱",
            label: "  Android  ",
          },
          "thumb-ming-1",
        );
        expect(joined).toMatchObject({
          state: "active",
          invites: [],
          member: { name: "小明", avatar: "🐱", devices: [{ label: "Android" }] },
        });
        if (joined.state !== "active") return;
        expect(joined.invitation).toBeUndefined();

        expect(
          yield* h.device(
            { action: "profile", deviceId: joined.deviceId, name: "Ming", avatar: null },
            "thumb-ming-1",
          ),
        ).toMatchObject({ state: "active", member: { name: "Ming", avatar: null } });

        const second = yield* h.joinMember("thumb-ming-2", {
          name: "Ming",
          avatar: "🐶",
          label: "Mac",
        });
        expect(second.session.member.id).not.toBe(joined.member.id);

        const devInvite = yield* h.issueDeviceInvite(joined.deviceId, "thumb-ming-1");
        const pending = yield* h.claimDevice(devInvite.key, "thumb-ming-ipad", "iPad");
        expect(pending.code).toMatch(/^[0-9]{8}$/);

        expect(yield* Effect.promise(() => NodeFSP.readdir(h.secretsDir))).toEqual([
          "pavra-family.json",
        ]);
        if (process.getuid !== undefined) {
          expect((yield* Effect.promise(() => NodeFSP.stat(h.ledgerPath))).mode & 0o777).toBe(
            0o600,
          );
        }
        const rawDisk = yield* h.readRaw();
        for (const secret of [created.invitation!.key, devInvite.key, pending.code]) {
          expect(rawDisk).not.toContain(secret);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("enforces single-use concurrency on parallel join, claim, and confirm races", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const joinKey = (yield* h.admin({ action: "invite" })).invitation!.key;
      h.resetConsumes();

      const winner = yield* expectSingleWinner(
        [
          h.device(
            { action: "join", key: joinKey, name: "Alice", avatar: "🐱", label: "Phone A" },
            "thumb-race-a",
          ),
          h.device(
            { action: "join", key: joinKey, name: "Bob", avatar: "🐶", label: "Phone B" },
            "thumb-race-b",
          ),
        ],
        "used",
      );
      expect(h.consumeCount()).toBe(1);
      if (winner.state !== "active") return;
      const winnerThumb = winner.member.name === "Alice" ? "thumb-race-a" : "thumb-race-b";

      const dev2 = yield* h.addConfirmedDevice(winner.deviceId, winnerThumb, "thumb-dev-2");
      const devInv2 = yield* h.issueDeviceInvite(winner.deviceId, winnerThumb);
      h.resetConsumes();

      const pending = yield* expectSingleWinner(
        [
          h.device({ action: "claim", key: devInv2.key, label: "Tablet C" }, "thumb-c"),
          h.device({ action: "claim", key: devInv2.key, label: "Tablet D" }, "thumb-d"),
        ],
        "used",
      );
      expect(h.consumeCount()).toBe(1);
      if (pending.state !== "pending") return;

      yield* expectSingleWinner(
        [
          h.confirm(winner.deviceId, pending.code, winnerThumb),
          h.confirm(dev2.deviceId, pending.code, "thumb-dev-2"),
        ],
        "invalidCode",
      );
      const after = yield* h.admin({ action: "list" });
      expect(after.members).toHaveLength(1);
      expect(after.members[0]!.devices).toHaveLength(3);
    }).pipe(Effect.scoped),
  );

  it.effect("enforces 24h join expiry and 10m device/pending expiry", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const joinKey = (yield* h.admin({ action: "invite" })).invitation!.key;
      const expiringKey = (yield* h.admin({ action: "invite" })).invitation!.key;

      yield* TestClock.adjust(JOIN_INVITE_TTL_MS - 1);
      const joined = yield* h.device(
        { action: "join", key: joinKey, name: "Alice", avatar: "🦊", label: "Phone" },
        "thumb-alice-1",
      );
      if (joined.state !== "active") return;

      yield* TestClock.adjust(1);
      h.resetConsumes();
      yield* expectFail(
        h.device(
          { action: "join", key: expiringKey, name: "Bob", avatar: null, label: "Web" },
          "thumb-bob-1",
        ),
        "expired",
      );
      expect(h.consumeCount()).toBe(0);
      expect((yield* h.admin({ action: "list" })).invites).toEqual([]);

      // Unused device invite expires at 10m and stops blocking a fresh invite.
      const unused = yield* h.issueDeviceInvite(joined.deviceId, "thumb-alice-1");
      yield* TestClock.adjust(DEVICE_INVITE_TTL_MS);
      h.resetConsumes();
      yield* expectFail(
        h.device({ action: "claim", key: unused.key, label: "Mac" }, "thumb-2"),
        "expired",
      );
      expect(h.consumeCount()).toBe(0);

      // Claimed pending device expires at 10m and frees its proof key for a fresh claim.
      const claimed = yield* h.issueDeviceInvite(joined.deviceId, "thumb-alice-1");
      const pending = yield* h.claimDevice(claimed.key, "thumb-alice-2");
      yield* TestClock.adjust(DEVICE_INVITE_TTL_MS);
      h.resetConsumes();
      expect(yield* h.status(pending.deviceId, "thumb-alice-2")).toEqual({ state: "signedOut" });
      yield* expectFail(
        h.device({ action: "claim", key: claimed.key, label: "Mac" }, "thumb-alice-2"),
        "expired",
      );
      expect(h.consumeCount()).toBe(0);
      yield* expectFail(h.confirm(joined.deviceId, pending.code, "thumb-alice-1"), "expired");
      expect((yield* h.admin({ action: "list" })).invites).toEqual([]);

      const fresh = yield* h.issueDeviceInvite(joined.deviceId, "thumb-alice-1");
      yield* h.claimDevice(fresh.key, "thumb-alice-2");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "recovers duplicate same-device join/claim retries across restart and blocks DPoP replay before mutation",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const { key: joinKey, session: joined } = yield* h.joinMember("thumb-alice-1");
        yield* h.device(
          { action: "profile", deviceId: joined.deviceId, name: "Alice Updated", avatar: "🌻" },
          "thumb-alice-1",
        );

        const retryJoin = {
          action: "join" as const,
          key: joinKey,
          name: "Other",
          avatar: null,
          label: "Other",
        };
        expect(yield* h.device(retryJoin, "thumb-alice-1")).toMatchObject({
          state: "active",
          deviceId: joined.deviceId,
          member: { id: joined.member.id, name: "Alice Updated", avatar: "🌻" },
        });

        const h2 = yield* h.restart();
        expect(yield* h2.device(retryJoin, "thumb-alice-1")).toMatchObject({
          state: "active",
          deviceId: joined.deviceId,
          member: { id: joined.member.id, name: "Alice Updated" },
        });
        yield* expectFail(h2.device(retryJoin, "thumb-mallory"), "used");

        // Replayed DPoP blocks both read and mutation before modifying state.
        yield* expectFail(
          h2.device({ action: "status", deviceId: joined.deviceId }, "thumb-alice-1", {
            consume: REPLAY_FAIL,
          }),
          "denied",
        );
        yield* expectFail(
          h2.device(
            { action: "profile", deviceId: joined.deviceId, name: "Hacked", avatar: null },
            "thumb-alice-1",
            { consume: REPLAY_FAIL },
          ),
          "denied",
        );
        expect(yield* h2.status(joined.deviceId, "thumb-alice-1")).toMatchObject({
          state: "active",
          member: { name: "Alice Updated" },
        });

        // Claim retry preserves code in-process, rotates cleanly across restart, recovers active, and fails once revoked.
        const devInv = yield* h2.issueDeviceInvite(joined.deviceId, "thumb-alice-1");
        const firstClaim = yield* h2.claimDevice(devInv.key, "thumb-alice-2", "Laptop");
        expect(
          yield* h2.device({ action: "claim", key: devInv.key, label: "Laptop" }, "thumb-alice-2"),
        ).toEqual(firstClaim);

        const h3 = yield* h2.restart();
        const rotated = yield* h3.claimDevice(devInv.key, "thumb-alice-2", "Laptop");
        expect(rotated.deviceId).toBe(firstClaim.deviceId);
        expect(rotated.expiresAt).toBe(firstClaim.expiresAt);
        expect(rotated.code).toMatch(/^[0-9]{8}$/);

        const confirmed = yield* h3.confirm(joined.deviceId, rotated.code, "thumb-alice-1");
        expect(confirmed.state === "active" && confirmed.member.devices).toHaveLength(2);
        expect(
          yield* h3.device({ action: "claim", key: devInv.key, label: "Laptop" }, "thumb-alice-2"),
        ).toMatchObject({ state: "active", deviceId: firstClaim.deviceId });

        yield* h3.admin({
          action: "revokeDevice",
          memberId: joined.member.id,
          deviceId: firstClaim.deviceId,
        });
        const h4 = yield* h3.restart();
        yield* expectFail(
          h4.device({ action: "claim", key: devInv.key, label: "Laptop" }, "thumb-alice-2"),
          "revoked",
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces one active device invite, zero pending authority, restart confirmation, and code rotation",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const { session: alice } = yield* h.joinMember("thumb-a1", {
          name: "Alice",
          avatar: "🐼",
          label: "Phone",
        });
        const inv1 = yield* h.issueDeviceInvite(alice.deviceId, "thumb-a1");
        yield* expectFail(
          h.device({ action: "inviteDevice", deviceId: alice.deviceId }, "thumb-a1"),
          "limit",
        );

        const pending1 = yield* h.claimDevice(inv1.key, "thumb-a2");
        const ownerView = yield* h.admin({ action: "list" });
        expect(ownerView.invites).toHaveLength(1);
        expect(ownerView.invites[0]).toMatchObject({ kind: "device", memberId: alice.member.id });
        expect(ownerView.members[0]!.devices).toHaveLength(1);
        const memberView = yield* h.status(alice.deviceId, "thumb-a1");
        expect(memberView.state === "active" && memberView.invites).toHaveLength(1);

        // Pending device holds zero authority before confirmation (no consume).
        h.resetConsumes();
        for (const command of [
          { action: "profile", deviceId: pending1.deviceId, name: "Evil", avatar: null },
          { action: "inviteDevice", deviceId: pending1.deviceId },
          { action: "confirm", deviceId: pending1.deviceId, code: pending1.code },
          {
            action: "revokeInvite",
            deviceId: pending1.deviceId,
            inviteId: ownerView.invites[0]!.id,
          },
          { action: "revokeDevice", deviceId: pending1.deviceId, targetId: alice.deviceId },
        ] satisfies ReadonlyArray<PavraFamilyRequest["command"]>) {
          yield* expectFail(h.device(command, "thumb-a2"), "denied");
        }
        expect(h.consumeCount()).toBe(0);

        // Pre-restart confirmation code works directly after restart.
        const h2 = yield* h.restart();
        const approved = yield* h2.confirm(alice.deviceId, pending1.code, "thumb-a1");
        expect(approved.state).toBe("active");
        if (approved.state !== "active") return;
        expect(approved.member.devices.map((d) => d.id)).toContain(pending1.deviceId);
        expect(approved.invites).toEqual([]);

        // Post-restart pending status rotates code off-disk and second active device (A2) confirms it.
        const invRot = yield* h2.issueDeviceInvite(alice.deviceId, "thumb-a1");
        const pendingRot = yield* h2.claimDevice(invRot.key, "thumb-a-rot", "Tablet");
        const h3 = yield* h2.restart();
        const refreshed = yield* h3.status(pendingRot.deviceId, "thumb-a-rot");
        expect(refreshed.state).toBe("pending");
        if (refreshed.state !== "pending") return;
        expect(refreshed.deviceId).toBe(pendingRot.deviceId);
        expect(refreshed.expiresAt).toBe(pendingRot.expiresAt);
        expect(yield* h3.readRaw()).not.toContain(refreshed.code);

        const approvedByA2 = yield* h3.confirm(pending1.deviceId, refreshed.code, "thumb-a2");
        expect(
          approvedByA2.state === "active" &&
            approvedByA2.member.devices.map((d) => d.id).includes(pendingRot.deviceId),
        ).toBe(true);
        yield* expectFail(h3.confirm(alice.deviceId, refreshed.code, "thumb-a1"), "invalidCode");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "persists confirmation brute-force attempts across restart and locks out at MAX_CONFIRM_ATTEMPTS",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const { session: alice } = yield* h.joinMember("thumb-a1");
        const dev2 = yield* h.addConfirmedDevice(alice.deviceId, "thumb-a1", "thumb-a2");
        const devInv = yield* h.issueDeviceInvite(dev2.deviceId, "thumb-a2");
        const pending = yield* h.claimDevice(devInv.key, "thumb-a3", "Web");
        const wrongCode = pending.code === "00000000" ? "99999999" : "00000000";

        // DPoP replay on wrong confirm must NOT burn attempts.
        yield* expectFail(
          h.confirm(alice.deviceId, wrongCode, "thumb-a1", { consume: REPLAY_FAIL }),
          "denied",
        );

        for (let i = 0; i < 3; i += 1) {
          yield* expectFail(h.confirm(alice.deviceId, wrongCode, "thumb-a1"), "invalidCode");
        }
        const h2 = yield* h.restart();
        for (let i = 3; i < MAX_CONFIRM_ATTEMPTS - 1; i += 1) {
          yield* expectFail(h2.confirm(dev2.deviceId, wrongCode, "thumb-a2"), "invalidCode");
        }
        yield* expectFail(h2.confirm(dev2.deviceId, wrongCode, "thumb-a2"), "limit");

        yield* expectFail(h2.confirm(alice.deviceId, pending.code, "thumb-a1"), "invalidCode");
        expect(yield* h2.status(pending.deviceId, "thumb-a3")).toEqual({ state: "signedOut" });
        yield* expectFail(
          h2.device({ action: "claim", key: devInv.key, label: "Web" }, "thumb-a3"),
          "revoked",
        );
      }).pipe(Effect.scoped),
  );

  it.effect("isolates members and rejects cross-identity impersonation and silent overwrite", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const { session: alice } = yield* h.joinMember("thumb-a1", {
        name: "Alice",
        avatar: "🐱",
        label: "Phone A",
      });
      const { session: bob } = yield* h.joinMember("thumb-b1", {
        name: "Bob",
        avatar: "🐻",
        label: "Phone B",
      });
      const ownerJoin = yield* h.admin({ action: "invite" });
      const ownerJoinId = ownerJoin.invites.find((inv) => inv.kind === "join")!.id;
      const bobInv = yield* h.issueDeviceInvite(bob.deviceId, "thumb-b1");
      const bobPending = yield* h.claimDevice(bobInv.key, "thumb-b2", "Laptop B");

      const aliceStatus = yield* h.status(alice.deviceId, "thumb-a1");
      expect(aliceStatus.state === "active" && aliceStatus.invites).toEqual([]);

      h.resetConsumes();
      for (const command of [
        { action: "status", deviceId: bob.deviceId },
        { action: "status", deviceId: bobPending.deviceId },
        { action: "profile", deviceId: bob.deviceId, name: "Hijack", avatar: null },
        { action: "logout", deviceId: bob.deviceId },
        { action: "revokeDevice", deviceId: alice.deviceId, targetId: bob.deviceId },
        { action: "revokeInvite", deviceId: alice.deviceId, inviteId: bobInv.inviteId },
        { action: "revokeInvite", deviceId: alice.deviceId, inviteId: ownerJoinId },
      ] satisfies ReadonlyArray<PavraFamilyRequest["command"]>) {
        yield* expectFail(h.device(command, "thumb-a1"), "denied");
      }
      expect(h.consumeCount()).toBe(0);

      const aliceInv = yield* h.issueDeviceInvite(alice.deviceId, "thumb-a1");
      const conflicts: ReadonlyArray<readonly [PavraFamilyRequest["command"], string]> = [
        [
          {
            action: "join",
            key: ownerJoin.invitation!.key,
            name: "Alice2",
            avatar: null,
            label: "Phone A",
          },
          "thumb-a1",
        ],
        [
          {
            action: "join",
            key: ownerJoin.invitation!.key,
            name: "Bob2",
            avatar: null,
            label: "Laptop B",
          },
          "thumb-b2",
        ],
        [{ action: "claim", key: aliceInv.key, label: "Steal" }, "thumb-b1"],
        [{ action: "claim", key: aliceInv.key, label: "Self" }, "thumb-a1"],
      ];
      for (const [command, thumb] of conflicts) {
        yield* expectFail(h.device(command, thumb), "conflict");
      }

      yield* expectFail(h.confirm(alice.deviceId, bobPending.code, "thumb-a1"), "invalidCode");
      const bobApproved = yield* h.confirm(bob.deviceId, bobPending.code, "thumb-b1");
      expect(bobApproved.state === "active" && bobApproved.member.devices).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "cascades device and pending-invite revocations immediately and blocks self-revokeDevice",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const { session: alice } = yield* h.joinMember("thumb-a1", {
          name: "Alice",
          avatar: "🐰",
          label: "Phone",
        });
        const devA2 = yield* h.addConfirmedDevice(alice.deviceId, "thumb-a1", "thumb-a2");
        const invA3 = yield* h.issueDeviceInvite(devA2.deviceId, "thumb-a2");
        const pendingA3 = yield* h.claimDevice(invA3.key, "thumb-a3", "Web");

        yield* expectFail(
          h.device(
            { action: "revokeDevice", deviceId: alice.deviceId, targetId: alice.deviceId },
            "thumb-a1",
          ),
          "denied",
        );

        const afterRevoke = yield* h.device(
          { action: "revokeDevice", deviceId: alice.deviceId, targetId: devA2.deviceId },
          "thumb-a1",
        );
        expect(afterRevoke.state === "active" && afterRevoke.member.devices).toHaveLength(1);
        expect(afterRevoke.state === "active" && afterRevoke.invites).toEqual([]);
        expect(yield* h.status(devA2.deviceId, "thumb-a2")).toEqual({ state: "signedOut" });
        expect(yield* h.status(pendingA3.deviceId, "thumb-a3")).toEqual({ state: "signedOut" });
        yield* expectFail(
          h.device(
            { action: "profile", deviceId: devA2.deviceId, name: "Nope", avatar: null },
            "thumb-a2",
          ),
          "denied",
        );
        yield* expectFail(h.confirm(alice.deviceId, pendingA3.code, "thumb-a1"), "invalidCode");

        // Owner revoking a pending device invite cancels the pending claim and revokes its key.
        const invOwner = yield* h.issueDeviceInvite(alice.deviceId, "thumb-a1");
        const pendOwner = yield* h.claimDevice(invOwner.key, "thumb-a-pend", "Guest");
        expect(
          (yield* h.admin({ action: "revokeInvite", inviteId: invOwner.inviteId })).invites,
        ).toEqual([]);
        expect(yield* h.status(pendOwner.deviceId, "thumb-a-pend")).toEqual({ state: "signedOut" });
        yield* expectFail(
          h.device({ action: "claim", key: invOwner.key, label: "Guest" }, "thumb-a-pend"),
          "revoked",
        );

        // Member revoking own pending device invite cancels the pending claim and invalidates its code.
        const invMember = yield* h.issueDeviceInvite(alice.deviceId, "thumb-a1");
        const pendMember = yield* h.claimDevice(invMember.key, "thumb-a-pend", "Guest 2");
        const revoked = yield* h.device(
          { action: "revokeInvite", deviceId: alice.deviceId, inviteId: invMember.inviteId },
          "thumb-a1",
        );
        expect(revoked.state === "active" && revoked.invites).toEqual([]);
        expect(yield* h.status(pendMember.deviceId, "thumb-a-pend")).toEqual({
          state: "signedOut",
        });
        yield* expectFail(h.confirm(alice.deviceId, pendMember.code, "thumb-a1"), "invalidCode");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "cleans up pending logout, last-device logout, and owner revocations across restart",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const { session: alice } = yield* h.joinMember("thumb-a1");

        const invA4 = yield* h.issueDeviceInvite(alice.deviceId, "thumb-a1");
        const pendA4 = yield* h.claimDevice(invA4.key, "thumb-a4", "Tablet");
        expect(yield* h.logout(pendA4.deviceId, "thumb-a4")).toEqual({ state: "signedOut" });
        expect((yield* h.admin({ action: "list" })).invites).toEqual([]);
        yield* expectFail(h.confirm(alice.deviceId, pendA4.code, "thumb-a1"), "invalidCode");

        // Last-device logout removes member & dangling invite; retry is idempotent without consume.
        const dangling = yield* h.issueDeviceInvite(alice.deviceId, "thumb-a1");
        expect(yield* h.logout(alice.deviceId, "thumb-a1")).toEqual({ state: "signedOut" });
        expect(yield* h.admin({ action: "list" })).toEqual({ members: [], invites: [] });
        yield* expectFail(
          h.device({ action: "claim", key: dangling.key, label: "Late" }, "thumb-a4"),
          "revoked",
        );
        h.resetConsumes();
        expect(yield* h.logout(alice.deviceId, "thumb-a1")).toEqual({ state: "signedOut" });
        expect(h.consumeCount()).toBe(0);

        // Owner revokeMember cascades to active & pending devices across restart.
        const { session: bob } = yield* h.joinMember("thumb-b1", {
          name: "Bob",
          avatar: "🐧",
          label: "Phone",
        });
        const bobInv = yield* h.issueDeviceInvite(bob.deviceId, "thumb-b1");
        const bobPend = yield* h.claimDevice(bobInv.key, "thumb-b2");
        yield* h.admin({ action: "revokeMember", memberId: bob.member.id });

        const h2 = yield* h.restart();
        expect(yield* h2.admin({ action: "list" })).toEqual({ members: [], invites: [] });
        expect(yield* h2.status(bob.deviceId, "thumb-b1")).toEqual({ state: "signedOut" });
        expect(yield* h2.status(bobPend.deviceId, "thumb-b2")).toEqual({ state: "signedOut" });

        // Owner revokeDevice on last device removes member & pending invite.
        const { session: carol } = yield* h2.joinMember("thumb-c1", {
          name: "Carol",
          avatar: null,
          label: "Phone",
        });
        yield* h2.issueDeviceInvite(carol.deviceId, "thumb-c1");
        expect(
          yield* h2.admin({
            action: "revokeDevice",
            memberId: carol.member.id,
            deviceId: carol.deviceId,
          }),
        ).toEqual({ members: [], invites: [] });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses foreign-coordinator, corrupt, tampered, world-readable, or symlinked ledger without overwriting",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.joinMember("thumb-a1");
        const originalRaw = yield* h.readRaw();

        const hForeign = yield* h.restart(makeNetwork("coordinator", 99));
        for (const call of [
          hForeign.admin({ action: "list" }),
          hForeign.admin({ action: "invite" }),
          hForeign.status(UNKNOWN_DEVICE_ID, "thumb-a1"),
        ]) {
          yield* expectFail(call, "unavailable");
        }
        expect(hForeign.consumeCount()).toBe(0);
        expect(yield* h.readRaw()).toBe(originalRaw);

        const parsed = JSON.parse(originalRaw) as {
          members: Array<{
            id: string;
            devices: Array<{ id: string; label: string; addedAt: string; thumbprint: string }>;
          }>;
        };
        parsed.members[0]!.devices.push({
          id: "22222222-2222-4222-8222-222222222222",
          label: "Clone",
          addedAt: parsed.members[0]!.devices[0]!.addedAt,
          thumbprint: parsed.members[0]!.devices[0]!.thumbprint,
        });
        for (const badContent of ["{not valid json", JSON.stringify(parsed)]) {
          yield* h.writeRaw(badContent);
          yield* expectFail(h.admin({ action: "list" }), "unavailable");
          yield* expectFail(h.admin({ action: "invite" }), "unavailable");
          expect(yield* h.readRaw()).toBe(badContent);
        }

        if (process.getuid !== undefined) {
          yield* h.writeRaw(originalRaw);
          yield* Effect.promise(() => NodeFSP.chmod(h.ledgerPath, 0o644));
          yield* expectFail(h.admin({ action: "list" }), "unavailable");
          expect((yield* Effect.promise(() => NodeFSP.stat(h.ledgerPath))).mode & 0o777).toBe(
            0o644,
          );

          const target = NodePath.join(h.stateDir, "outside.json");
          yield* Effect.promise(() => NodeFSP.writeFile(target, originalRaw, { mode: 0o600 }));
          yield* Effect.promise(() => NodeFSP.unlink(h.ledgerPath));
          yield* Effect.promise(() => NodeFSP.symlink(target, h.ledgerPath));
          yield* expectFail(h.admin({ action: "invite" }), "unavailable");
          expect((yield* Effect.promise(() => NodeFSP.lstat(h.ledgerPath))).isSymbolicLink()).toBe(
            true,
          );

          const outsideDir = NodePath.join(h.stateDir, "real-secrets");
          yield* Effect.promise(() => NodeFSP.mkdir(outsideDir, { mode: 0o700 }));
          yield* Effect.promise(() => NodeFSP.rm(h.secretsDir, { recursive: true, force: true }));
          yield* Effect.promise(() => NodeFSP.symlink(outsideDir, h.secretsDir, "dir"));
          yield* expectFail(h.admin({ action: "invite" }), "unavailable");
          expect(yield* Effect.promise(() => NodeFSP.readdir(outsideDir))).toEqual([]);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("enforces stored limits for join invites, devices per member, and members", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      for (let i = 0; i < MAX_ACTIVE_JOIN_INVITES; i += 1) yield* h.admin({ action: "invite" });
      yield* expectFail(h.admin({ action: "invite" }), "limit");
      for (const inv of (yield* h.admin({ action: "list" })).invites) {
        yield* h.admin({ action: "revokeInvite", inviteId: inv.id });
      }

      const { session: m0 } = yield* h.joinMember("thumb-m0-d0", {
        name: "Member 0",
        avatar: "🐱",
        label: "Device 0",
      });
      for (let d = 1; d < MAX_DEVICES_PER_MEMBER; d += 1) {
        yield* h.addConfirmedDevice(m0.deviceId, "thumb-m0-d0", `thumb-m0-d${d}`, `Device ${d}`);
      }
      yield* expectFail(
        h.device({ action: "inviteDevice", deviceId: m0.deviceId }, "thumb-m0-d0"),
        "limit",
      );

      for (let m = 1; m < MAX_MEMBERS; m += 1) {
        yield* h.joinMember(`thumb-m${m}`, { name: `Member ${m}`, avatar: null, label: "Phone" });
      }
      yield* expectFail(h.admin({ action: "invite" }), "limit");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "persists invite revocation across restart and prunes stale tombstones without evicting active or recoverable invites",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const {
          inviteId: usedId,
          key: usedKey,
          session: alice,
        } = yield* h.joinMember("thumb-alice-prune");
        yield* expectFail(h.admin({ action: "revokeInvite", inviteId: usedId }), "used");

        const toRevoke = yield* h.admin({ action: "invite" });
        const revokedKey = toRevoke.invitation!.key;
        yield* h.admin({ action: "revokeInvite", inviteId: toRevoke.invites.at(-1)!.id });
        const h2 = yield* h.restart();
        const failure = yield* expectFail(
          h2.device(
            { action: "join", key: revokedKey, name: "Bob", avatar: null, label: "Web" },
            "thumb-bob-rev",
          ),
          "revoked",
        );
        expect(failure.message).not.toContain(revokedKey);
        expect(failure.message).not.toContain("thumb-bob-rev");

        const activeJoin = yield* h2.admin({ action: "invite" });
        const activeKey = activeJoin.invitation!.key;
        const activeId = activeJoin.invites.at(-1)!.id;
        const store = familyStore(h2.secretsDir);
        const current = yield* Effect.promise(() => store.read(h2.hostId));
        const paddedInvites = [
          ...current.invites,
          ...Array.from({ length: MAX_STORED_INVITES - current.invites.length }, (_, index) => ({
            id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
            kind: "join" as const,
            memberId: null,
            issuedByDeviceId: null,
            keyHash: index.toString(16).padStart(64, "0"),
            createdAt: "2026-12-17T09:00:00.000Z",
            expiresAt: "2026-12-17T09:30:00.000Z",
            revokedAt: "2026-12-17T09:05:00.000Z",
            usedAt: null,
            usedByThumbprint: null,
            usedMemberId: null,
            usedDeviceId: null,
          })),
        ];
        yield* Effect.promise(() => store.write(h2.hostId, { ...current, invites: paddedInvites }));

        for (let i = 0; i < 6; i += 1) {
          const created = yield* h2.admin({ action: "invite" });
          const createdId = created.invites.find((entry) => entry.id !== activeId)!.id;
          yield* h2.admin({ action: "revokeInvite", inviteId: createdId });
        }
        expect(
          (yield* Effect.promise(() => store.read(h2.hostId))).invites.length,
        ).toBeLessThanOrEqual(MAX_STORED_INVITES);

        const h3 = yield* h2.restart();
        expect((yield* h3.admin({ action: "list" })).invites.map((e) => e.id)).toEqual([activeId]);
        expect(
          yield* h3.device(
            { action: "join", key: usedKey, name: "Alice", avatar: "🐱", label: "Phone" },
            "thumb-alice-prune",
          ),
        ).toMatchObject({ state: "active", deviceId: alice.deviceId });
        expect(
          (yield* h3.device(
            { action: "join", key: activeKey, name: "Bob", avatar: "🐶", label: "Mac" },
            "thumb-bob-prune",
          )).state,
        ).toBe("active");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "tracks monotonic revocationVersion, verifies active devices strictly, and publishes revocation events on revokeMember, revokeDevice, and logout",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        expect(h.service.currentRevocationVersion()).toBe(0);

        const subscription = yield* PubSub.subscribe(h.service.revocations);
        const { session: alice } = yield* h.joinMember("thumb-alice-1", {
          name: "Alice",
          avatar: "🐱",
          label: "Phone",
        });
        const aliceSecond = yield* h.addConfirmedDevice(
          alice.deviceId,
          "thumb-alice-1",
          "thumb-alice-2",
          "Tablet",
        );
        const pendingInvite = yield* h.issueDeviceInvite(alice.deviceId, "thumb-alice-1");
        const pending = yield* h.claimDevice(pendingInvite.key, "thumb-alice-pending", "Watch");

        // Active device verifies cleanly; pending and mismatched thumbprints fail closed with denied.
        const verified = yield* h.service.verifyActiveDevice(alice.deviceId, "thumb-alice-1");
        expect(verified.member.id).toBe(alice.member.id);
        expect(verified.device.id).toBe(alice.deviceId);
        expect(verified.revocationVersion).toBe(0);
        expect((yield* h.service.listActiveMembers()).map((m) => m.id)).toEqual([alice.member.id]);

        const wrongThumb = yield* Effect.flip(
          h.service.verifyActiveDevice(alice.deviceId, "thumb-wrong"),
        );
        expect(wrongThumb.code).toBe("denied");
        const pendingDenied = yield* Effect.flip(
          h.service.verifyActiveDevice(pending.deviceId, "thumb-alice-pending"),
        );
        expect(pendingDenied.code).toBe("denied");

        // Revoking one device increments revocationVersion without removing member.
        yield* h.admin({
          action: "revokeDevice",
          memberId: alice.member.id,
          deviceId: aliceSecond.deviceId,
        });
        expect(h.service.currentRevocationVersion()).toBe(1);
        expect(yield* PubSub.take(subscription)).toEqual({
          version: 1,
          memberId: alice.member.id,
          deviceIds: [aliceSecond.deviceId],
          memberRemoved: false,
        });

        // Logging out the last device cascades to memberRemoved=true.
        yield* h.logout(alice.deviceId, "thumb-alice-1");
        expect(h.service.currentRevocationVersion()).toBe(2);
        expect(yield* PubSub.take(subscription)).toEqual({
          version: 2,
          memberId: alice.member.id,
          deviceIds: [alice.deviceId],
          memberRemoved: true,
        });

        // Revoking a member with two devices publishes both deviceIds and memberRemoved=true.
        const { session: bob } = yield* h.joinMember("thumb-bob-1", {
          name: "Bob",
          avatar: "🐶",
          label: "Phone",
        });
        const bobSecond = yield* h.addConfirmedDevice(
          bob.deviceId,
          "thumb-bob-1",
          "thumb-bob-2",
          "Laptop",
        );
        yield* h.admin({ action: "revokeMember", memberId: bob.member.id });
        expect(h.service.currentRevocationVersion()).toBe(3);
        expect(yield* PubSub.take(subscription)).toEqual({
          version: 3,
          memberId: bob.member.id,
          deviceIds: [bob.deviceId, bobSecond.deviceId],
          memberRemoved: true,
        });
      }).pipe(Effect.scoped),
  );
});
