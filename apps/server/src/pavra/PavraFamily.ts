import {
  PAVRA_FAMILY_DEVICE_LABEL_MAX,
  PAVRA_FAMILY_NAME_MAX,
  PavraFamilyAdminInput,
  type PavraFamilyAdminResult,
  type PavraFamilyDevice,
  type PavraFamilyErrorCode,
  PavraFamilyFailure,
  type PavraFamilyInvitation,
  type PavraFamilyMember,
  PavraFamilyRequest,
  type PavraFamilySession,
} from "@t3tools/contracts/pavraFamily";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";
import * as PavraAssistant from "./PavraAssistant.ts";
import {
  cancelPendingInLedger,
  countActiveJoinInvites,
  countActiveMemberDeviceInvites,
  findActiveDevice,
  findInviteByKeyHash,
  findMemberPendingDevice,
  findPendingDevice,
  hasActiveIdentityForThumbprint,
  isValidThumbprint,
  projectAdminInvites,
  projectMember,
  projectMemberInvites,
  projectMembers,
  pruneLedger,
  removeExpiredPendingMatching,
  revokeDeviceInLedger,
  revokeInviteInLedger,
  revokeMemberInLedger,
  timingSafeEqualUtf8,
} from "./familyLogic.ts";
import {
  DEVICE_INVITE_TTL_MS,
  JOIN_INVITE_TTL_MS,
  MAX_ACTIVE_DEVICE_INVITES_PER_MEMBER,
  MAX_ACTIVE_JOIN_INVITES,
  MAX_CONFIRM_ATTEMPTS,
  MAX_DEVICES_PER_MEMBER,
  MAX_MEMBERS,
  familyStore,
  isSafeDisplayText,
  type StoredFamilyInvite,
  type StoredFamilyLedger,
  type StoredFamilyMember,
  type StoredPendingDevice,
} from "./familyStore.ts";

export { PavraFamilyFailure };

export interface PavraFamilyRevocationEvent {
  readonly version: number;
  readonly memberId: string;
  readonly deviceIds: readonly string[];
  readonly memberRemoved: boolean;
}

export interface PavraFamilyActiveDevice {
  readonly member: PavraFamilyMember;
  readonly device: PavraFamilyDevice;
  readonly revocationVersion: number;
}

export class PavraFamily extends Context.Service<
  PavraFamily,
  {
    readonly admin: (
      input: PavraFamilyAdminInput,
    ) => Effect.Effect<PavraFamilyAdminResult, PavraFamilyFailure>;
    readonly device: (
      input: PavraFamilyRequest,
      thumbprint: string,
      consume: Effect.Effect<void, PavraFamilyFailure>,
    ) => Effect.Effect<PavraFamilySession, PavraFamilyFailure>;
    readonly currentRevocationVersion: () => number;
    readonly verifyActiveDevice: (
      deviceId: string,
      thumbprint: string,
    ) => Effect.Effect<PavraFamilyActiveDevice, PavraFamilyFailure>;
    readonly listActiveMembers: () => Effect.Effect<
      readonly PavraFamilyMember[],
      PavraFamilyFailure
    >;
    readonly revocations: PubSub.PubSub<PavraFamilyRevocationEvent>;
    readonly directoryChanges: PubSub.PubSub<void>;
  }
>()("t3/pavra/PavraFamily") {}

const utf8Encoder = new TextEncoder();
const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const CODE_PATTERN = /^[0-9]{8}$/;
const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));
const CODE_SPACE = 100_000_000;
const CODE_REJECTION_LIMIT = Math.floor(0x1_0000_0000 / CODE_SPACE) * CODE_SPACE;

const decodeAdminInput = Schema.decodeUnknownOption(PavraFamilyAdminInput, {
  errors: "first",
  onExcessProperty: "error",
});
const decodeDeviceRequest = Schema.decodeUnknownOption(PavraFamilyRequest, {
  errors: "first",
  onExcessProperty: "error",
});

const fail = (code: PavraFamilyErrorCode) => Effect.fail(new PavraFamilyFailure({ code }));

const make = Effect.gen(function* () {
  const { secretsDir } = yield* ServerConfig.ServerConfig;
  const assistant = yield* PavraAssistant.PavraAssistant;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const store = familyStore(secretsDir);
  const serial = yield* Semaphore.make(1);
  const lock = serial.withPermits(1);
  // Monotonic counter incremented inside `lock` before publishing so live sockets close TOCTOU-free.
  let revocationVersion = 0;
  const revocations = yield* PubSub.unbounded<PavraFamilyRevocationEvent>();
  const directoryChanges = yield* PubSub.sliding<void>(32);
  // Raw confirmation codes stay in memory only; the ledger persists salted hashes.
  const pendingCodes = new Map<string, { readonly code: string; readonly codeHash: string }>();

  const emitRevocation = (input: {
    readonly memberId: string;
    readonly deviceIds: readonly string[];
    readonly memberRemoved: boolean;
  }) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        revocationVersion += 1;
        yield* PubSub.publish(revocations, {
          version: revocationVersion,
          memberId: input.memberId,
          deviceIds: input.deviceIds,
          memberRemoved: input.memberRemoved,
        });
        if (input.memberRemoved) {
          yield* PubSub.publish(directoryChanges, undefined);
        }
      }),
    );

  const emitDirectoryChange = () =>
    Effect.uninterruptible(PubSub.publish(directoryChanges, undefined).pipe(Effect.asVoid));

  const syncPendingCodeCache = (
    ledger: StoredFamilyLedger,
    removedIds?: readonly string[],
  ): void => {
    if (removedIds) {
      for (const id of removedIds) pendingCodes.delete(id);
    }
    const activeIds = new Set(ledger.pending.map((entry) => entry.id));
    for (const id of pendingCodes.keys()) {
      if (!activeIds.has(id)) pendingCodes.delete(id);
    }
  };

  const requireCoordinator = () => {
    const network = assistant.network;
    if (network?.role !== "coordinator") {
      return fail("denied");
    }
    return Effect.succeed(network);
  };

  const readLedger = (coordinatorId: string) =>
    Effect.tryPromise({
      try: () => store.read(coordinatorId),
      catch: () => new PavraFamilyFailure({ code: "unavailable" }),
    });

  const commitLedger = (
    coordinatorId: string,
    ledger: StoredFamilyLedger,
    nowMs: number,
    removedIds?: readonly string[],
  ) => {
    const pruned = pruneLedger(ledger, nowMs);
    const allRemoved = removedIds
      ? [...removedIds, ...pruned.removedPendingIds]
      : pruned.removedPendingIds;
    return Effect.uninterruptible(
      Effect.tryPromise({
        try: () => store.write(coordinatorId, pruned.ledger),
        catch: () => new PavraFamilyFailure({ code: "unavailable" }),
      }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            syncPendingCodeCache(pruned.ledger, allRemoved);
          }),
        ),
        Effect.as(pruned.ledger),
      ),
    );
  };

  const mapCryptoUnavailable = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      // oxlint-disable-next-line t3code/require-error-cause -- PavraFamilyFailure carries only a safe error code and must never retain raw crypto causes or inputs.
      Effect.mapError(() => new PavraFamilyFailure({ code: "unavailable" })),
    );

  const hashInviteKey = (coordinatorId: string, rawKey: string) =>
    mapCryptoUnavailable(
      digest.digestHex(
        Digest.sha256,
        utf8Encoder.encode(`pavra-family-invite-v1:${coordinatorId}:${rawKey}`),
      ),
    );

  const hashConfirmCode = (coordinatorId: string, deviceId: string, salt: string, code: string) =>
    mapCryptoUnavailable(
      digest.digestHex(
        Digest.sha256,
        utf8Encoder.encode(`pavra-family-code-v1:${coordinatorId}:${deviceId}:${salt}:${code}`),
      ),
    );

  const generateHex = (bytesLength: number) =>
    mapCryptoUnavailable(
      random.randomBytes(bytesLength).pipe(Effect.map((bytes) => Hex.encode(bytes).toLowerCase())),
    );

  const generateUuid = () => mapCryptoUnavailable(random.uuidV4());

  // Untraced: tight rejection-sampling loop inside already-traced claim/status operations.
  const generateConfirmCode = Effect.fnUntraced(function* () {
    while (true) {
      const bytes = yield* mapCryptoUnavailable(random.randomBytes(4));
      const value =
        (((bytes[0] ?? 0) << 24) |
          ((bytes[1] ?? 0) << 16) |
          ((bytes[2] ?? 0) << 8) |
          (bytes[3] ?? 0)) >>>
        0;
      if (value < CODE_REJECTION_LIMIT) {
        return String(value % CODE_SPACE).padStart(8, "0");
      }
    }
  });

  // Untraced: shares the enclosing claim or status span.
  const resolvePendingSession = Effect.fnUntraced(function* (
    coordinatorId: string,
    ledger: StoredFamilyLedger,
    pending: StoredPendingDevice,
    nowMs: number,
  ): Effect.fn.Return<PavraFamilySession, PavraFamilyFailure> {
    const cached = pendingCodes.get(pending.id);
    if (cached && timingSafeEqualUtf8(cached.codeHash, pending.codeHash)) {
      return {
        state: "pending",
        deviceId: pending.id,
        code: cached.code,
        expiresAt: pending.expiresAt,
      };
    }
    // After a process restart the raw code is gone from RAM; rotate to a fresh code and hash.
    const code = yield* generateConfirmCode();
    const codeSalt = yield* generateHex(16);
    const codeHash = yield* hashConfirmCode(coordinatorId, pending.id, codeSalt, code);
    const updatedLedger: StoredFamilyLedger = {
      ...ledger,
      pending: ledger.pending.map((entry) =>
        entry.id === pending.id ? { ...entry, codeSalt, codeHash } : entry,
      ),
    };
    yield* commitLedger(coordinatorId, updatedLedger, nowMs);
    pendingCodes.set(pending.id, { code, codeHash });
    return {
      state: "pending",
      deviceId: pending.id,
      code,
      expiresAt: pending.expiresAt,
    };
  });

  const activeSession = (
    ledger: StoredFamilyLedger,
    member: StoredFamilyMember,
    deviceId: string,
    nowMs: number,
    invitation?: PavraFamilyInvitation,
  ): PavraFamilySession => ({
    state: "active",
    deviceId,
    member: projectMember(member),
    invites: projectMemberInvites(ledger, member.id, nowMs),
    ...(invitation ? { invitation } : {}),
  });

  const admin = Effect.fn("PavraFamily.admin")(function* (
    rawInput: PavraFamilyAdminInput,
  ): Effect.fn.Return<PavraFamilyAdminResult, PavraFamilyFailure> {
    const network = yield* requireCoordinator();
    const decoded = decodeAdminInput(rawInput);
    if (Option.isNone(decoded)) {
      return yield* fail("invalid");
    }
    const input = decoded.value;

    return yield* lock(
      Effect.gen(function* (): Effect.fn.Return<PavraFamilyAdminResult, PavraFamilyFailure> {
        const ledger = yield* readLedger(network.id);
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const nowIso = DateTime.formatIso(now);

        switch (input.action) {
          case "list":
            return {
              members: projectMembers(ledger),
              invites: projectAdminInvites(ledger, nowMs),
            };

          case "invite": {
            if (
              ledger.members.length >= MAX_MEMBERS ||
              countActiveJoinInvites(ledger, nowMs) >= MAX_ACTIVE_JOIN_INVITES
            ) {
              return yield* fail("limit");
            }
            const inviteId = yield* generateUuid();
            const rawKey = yield* generateHex(32);
            const keyHash = yield* hashInviteKey(network.id, rawKey);
            const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + JOIN_INVITE_TTL_MS));
            const invite: StoredFamilyInvite = {
              id: inviteId,
              kind: "join",
              memberId: null,
              issuedByDeviceId: null,
              keyHash,
              createdAt: nowIso,
              expiresAt,
              revokedAt: null,
              usedAt: null,
              usedByThumbprint: null,
              usedMemberId: null,
              usedDeviceId: null,
            };
            const committed = yield* commitLedger(
              network.id,
              { ...ledger, invites: [...ledger.invites, invite] },
              nowMs,
            );
            return {
              members: projectMembers(committed),
              invites: projectAdminInvites(committed, nowMs),
              invitation: {
                origin: network.origin,
                key: rawKey,
                kind: "join",
                expiresAt,
              },
            };
          }

          case "revokeInvite": {
            const invite = ledger.invites.find((entry) => entry.id === input.inviteId);
            if (!invite) return yield* fail("invalid");
            const hasPending = ledger.pending.some((entry) => entry.inviteId === invite.id);
            if (invite.revokedAt === null && invite.usedAt !== null && !hasPending) {
              const expiredUnconfirmed =
                invite.kind === "device" &&
                nowMs >= Date.parse(invite.expiresAt) &&
                (invite.usedDeviceId === null || !findActiveDevice(ledger, invite.usedDeviceId));
              return yield* fail(expiredUnconfirmed ? "expired" : "used");
            }
            if (invite.revokedAt !== null && !hasPending) {
              return {
                members: projectMembers(ledger),
                invites: projectAdminInvites(ledger, nowMs),
              };
            }
            const updated = revokeInviteInLedger(ledger, invite.id, nowIso);
            const committed = yield* commitLedger(
              network.id,
              updated.ledger,
              nowMs,
              updated.removedPendingIds,
            );
            return {
              members: projectMembers(committed),
              invites: projectAdminInvites(committed, nowMs),
            };
          }

          case "revokeMember": {
            const targetMember = ledger.members.find((member) => member.id === input.memberId);
            if (!targetMember) {
              return yield* fail("invalid");
            }
            const deviceIds = targetMember.devices.map((device) => device.id);
            const updated = revokeMemberInLedger(ledger, input.memberId, nowIso);
            const committed = yield* commitLedger(
              network.id,
              updated.ledger,
              nowMs,
              updated.removedPendingIds,
            );
            yield* emitRevocation({
              memberId: input.memberId,
              deviceIds,
              memberRemoved: true,
            });
            return {
              members: projectMembers(committed),
              invites: projectAdminInvites(committed, nowMs),
            };
          }

          case "revokeDevice": {
            const member = ledger.members.find((entry) => entry.id === input.memberId);
            if (!member || !member.devices.some((device) => device.id === input.deviceId)) {
              return yield* fail("invalid");
            }
            const updated = revokeDeviceInLedger(ledger, input.memberId, input.deviceId, nowIso);
            const committed = yield* commitLedger(
              network.id,
              updated.ledger,
              nowMs,
              updated.removedPendingIds,
            );
            const memberRemoved = !committed.members.some((entry) => entry.id === input.memberId);
            yield* emitRevocation({
              memberId: input.memberId,
              deviceIds: [input.deviceId],
              memberRemoved,
            });
            return {
              members: projectMembers(committed),
              invites: projectAdminInvites(committed, nowMs),
            };
          }
        }
      }),
    );
  });

  const device = Effect.fn("PavraFamily.device")(function* (
    rawInput: PavraFamilyRequest,
    thumbprint: string,
    consume: Effect.Effect<void, PavraFamilyFailure>,
  ): Effect.fn.Return<PavraFamilySession, PavraFamilyFailure> {
    const network = yield* requireCoordinator();
    if (!isValidThumbprint(thumbprint)) {
      return yield* fail("invalid");
    }
    const decoded = decodeDeviceRequest(rawInput);
    if (Option.isNone(decoded)) {
      return yield* fail("invalid");
    }
    const request = decoded.value;
    if (request.hostId !== network.id) {
      return yield* fail("denied");
    }

    const command = request.command;

    return yield* lock(
      Effect.gen(function* (): Effect.fn.Return<PavraFamilySession, PavraFamilyFailure> {
        const ledger = yield* readLedger(network.id);
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const nowIso = DateTime.formatIso(now);

        switch (command.action) {
          case "join": {
            if (
              !HEX64_PATTERN.test(command.key) ||
              !isSafeDisplayText(command.name, PAVRA_FAMILY_NAME_MAX) ||
              !isSafeDisplayText(command.label, PAVRA_FAMILY_DEVICE_LABEL_MAX)
            ) {
              return yield* fail("invalid");
            }
            const keyHash = yield* hashInviteKey(network.id, command.key);
            const invite = findInviteByKeyHash(ledger.invites, keyHash);
            if (!invite || invite.kind !== "join") return yield* fail("invalid");
            if (invite.revokedAt !== null) return yield* fail("revoked");

            if (invite.usedAt !== null) {
              if (
                !invite.usedByThumbprint ||
                !timingSafeEqualUtf8(invite.usedByThumbprint, thumbprint)
              ) {
                return yield* fail("used");
              }
              const active =
                invite.usedDeviceId !== null
                  ? findActiveDevice(ledger, invite.usedDeviceId)
                  : undefined;
              if (
                !active ||
                active.member.id !== invite.usedMemberId ||
                !timingSafeEqualUtf8(active.device.thumbprint, thumbprint)
              ) {
                return yield* fail("revoked");
              }
              if (nowMs >= Date.parse(invite.expiresAt)) {
                return yield* fail("expired");
              }
              yield* consume;
              return activeSession(ledger, active.member, active.device.id, nowMs);
            }

            if (nowMs >= Date.parse(invite.expiresAt)) return yield* fail("expired");
            if (hasActiveIdentityForThumbprint(ledger, thumbprint, nowMs)) {
              return yield* fail("conflict");
            }
            if (ledger.members.length >= MAX_MEMBERS) {
              return yield* fail("limit");
            }

            yield* consume;

            const memberId = yield* generateUuid();
            const deviceId = yield* generateUuid();
            const cleaned = removeExpiredPendingMatching(ledger, nowMs, (entry) =>
              timingSafeEqualUtf8(entry.thumbprint, thumbprint),
            );
            const newMember: StoredFamilyMember = {
              id: memberId,
              name: command.name,
              avatar: command.avatar,
              joinedAt: nowIso,
              devices: [
                {
                  id: deviceId,
                  label: command.label,
                  addedAt: nowIso,
                  thumbprint,
                },
              ],
            };
            const nextLedger: StoredFamilyLedger = {
              ...cleaned.ledger,
              members: [...cleaned.ledger.members, newMember],
              invites: cleaned.ledger.invites.map((entry) =>
                entry.id === invite.id
                  ? {
                      ...entry,
                      usedAt: nowIso,
                      usedByThumbprint: thumbprint,
                      usedMemberId: memberId,
                      usedDeviceId: deviceId,
                    }
                  : entry,
              ),
            };
            const committed = yield* commitLedger(
              network.id,
              nextLedger,
              nowMs,
              cleaned.removedPendingIds,
            );
            yield* emitDirectoryChange();
            return activeSession(committed, newMember, deviceId, nowMs);
          }

          case "claim": {
            if (
              !HEX64_PATTERN.test(command.key) ||
              !isSafeDisplayText(command.label, PAVRA_FAMILY_DEVICE_LABEL_MAX)
            ) {
              return yield* fail("invalid");
            }
            const keyHash = yield* hashInviteKey(network.id, command.key);
            const invite = findInviteByKeyHash(ledger.invites, keyHash);
            if (!invite || invite.kind !== "device") return yield* fail("invalid");
            if (invite.revokedAt !== null) return yield* fail("revoked");
            const member = ledger.members.find((entry) => entry.id === invite.memberId);
            if (!member) return yield* fail("revoked");

            if (invite.usedAt !== null) {
              if (
                !invite.usedByThumbprint ||
                !timingSafeEqualUtf8(invite.usedByThumbprint, thumbprint)
              ) {
                return yield* fail("used");
              }
              if (invite.usedDeviceId !== null) {
                const active = findActiveDevice(ledger, invite.usedDeviceId);
                if (
                  active &&
                  active.member.id === member.id &&
                  timingSafeEqualUtf8(active.device.thumbprint, thumbprint)
                ) {
                  if (nowMs >= Date.parse(invite.expiresAt)) return yield* fail("expired");
                  yield* consume;
                  return activeSession(ledger, active.member, active.device.id, nowMs);
                }
                const pending = findPendingDevice(ledger, invite.usedDeviceId);
                if (
                  pending &&
                  pending.inviteId === invite.id &&
                  pending.memberId === member.id &&
                  timingSafeEqualUtf8(pending.thumbprint, thumbprint)
                ) {
                  if (nowMs >= Date.parse(pending.expiresAt)) return yield* fail("expired");
                  yield* consume;
                  return yield* resolvePendingSession(network.id, ledger, pending, nowMs);
                }
              }
              if (nowMs >= Date.parse(invite.expiresAt)) return yield* fail("expired");
              return yield* fail("revoked");
            }

            if (nowMs >= Date.parse(invite.expiresAt)) return yield* fail("expired");
            if (hasActiveIdentityForThumbprint(ledger, thumbprint, nowMs)) {
              return yield* fail("conflict");
            }
            if (member.devices.length >= MAX_DEVICES_PER_MEMBER) {
              return yield* fail("limit");
            }

            yield* consume;

            const deviceId = yield* generateUuid();
            const code = yield* generateConfirmCode();
            const codeSalt = yield* generateHex(16);
            const codeHash = yield* hashConfirmCode(network.id, deviceId, codeSalt, code);
            const cleaned = removeExpiredPendingMatching(
              ledger,
              nowMs,
              (entry) =>
                entry.memberId === member.id || timingSafeEqualUtf8(entry.thumbprint, thumbprint),
            );
            const pendingEntry: StoredPendingDevice = {
              id: deviceId,
              memberId: member.id,
              inviteId: invite.id,
              label: command.label,
              thumbprint,
              codeSalt,
              codeHash,
              attempts: 0,
              createdAt: nowIso,
              expiresAt: invite.expiresAt,
            };
            const nextLedger: StoredFamilyLedger = {
              ...cleaned.ledger,
              invites: cleaned.ledger.invites.map((entry) =>
                entry.id === invite.id
                  ? {
                      ...entry,
                      usedAt: nowIso,
                      usedByThumbprint: thumbprint,
                      usedMemberId: member.id,
                      usedDeviceId: deviceId,
                    }
                  : entry,
              ),
              pending: [...cleaned.ledger.pending, pendingEntry],
            };
            yield* commitLedger(network.id, nextLedger, nowMs, cleaned.removedPendingIds);
            pendingCodes.set(deviceId, { code, codeHash });
            return {
              state: "pending",
              deviceId,
              code,
              expiresAt: invite.expiresAt,
            };
          }

          case "status": {
            const active = findActiveDevice(ledger, command.deviceId);
            if (active) {
              if (!timingSafeEqualUtf8(active.device.thumbprint, thumbprint)) {
                return yield* fail("denied");
              }
              yield* consume;
              return activeSession(ledger, active.member, active.device.id, nowMs);
            }
            const pending = findPendingDevice(ledger, command.deviceId);
            if (pending) {
              if (!timingSafeEqualUtf8(pending.thumbprint, thumbprint)) {
                return yield* fail("denied");
              }
              const invite = ledger.invites.find((entry) => entry.id === pending.inviteId);
              const memberExists = ledger.members.some((entry) => entry.id === pending.memberId);
              if (
                !memberExists ||
                !invite ||
                invite.revokedAt !== null ||
                nowMs >= Date.parse(pending.expiresAt)
              ) {
                return { state: "signedOut" };
              }
              yield* consume;
              return yield* resolvePendingSession(network.id, ledger, pending, nowMs);
            }
            return { state: "signedOut" };
          }

          case "profile": {
            if (!isSafeDisplayText(command.name, PAVRA_FAMILY_NAME_MAX)) {
              return yield* fail("invalid");
            }
            const active = findActiveDevice(ledger, command.deviceId);
            if (!active || !timingSafeEqualUtf8(active.device.thumbprint, thumbprint)) {
              return yield* fail("denied");
            }
            yield* consume;
            const updatedMember: StoredFamilyMember = {
              ...active.member,
              name: command.name,
              avatar: command.avatar,
            };
            const nextLedger: StoredFamilyLedger = {
              ...ledger,
              members: ledger.members.map((entry) =>
                entry.id === updatedMember.id ? updatedMember : entry,
              ),
            };
            const committed = yield* commitLedger(network.id, nextLedger, nowMs);
            yield* emitDirectoryChange();
            return activeSession(committed, updatedMember, active.device.id, nowMs);
          }

          case "inviteDevice": {
            const active = findActiveDevice(ledger, command.deviceId);
            if (!active || !timingSafeEqualUtf8(active.device.thumbprint, thumbprint)) {
              return yield* fail("denied");
            }
            if (
              active.member.devices.length >= MAX_DEVICES_PER_MEMBER ||
              countActiveMemberDeviceInvites(ledger, active.member.id, nowMs) >=
                MAX_ACTIVE_DEVICE_INVITES_PER_MEMBER
            ) {
              return yield* fail("limit");
            }
            yield* consume;

            const inviteId = yield* generateUuid();
            const rawKey = yield* generateHex(32);
            const keyHash = yield* hashInviteKey(network.id, rawKey);
            const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + DEVICE_INVITE_TTL_MS));
            const cleaned = removeExpiredPendingMatching(
              ledger,
              nowMs,
              (entry) => entry.memberId === active.member.id,
            );
            const invite: StoredFamilyInvite = {
              id: inviteId,
              kind: "device",
              memberId: active.member.id,
              issuedByDeviceId: active.device.id,
              keyHash,
              createdAt: nowIso,
              expiresAt,
              revokedAt: null,
              usedAt: null,
              usedByThumbprint: null,
              usedMemberId: null,
              usedDeviceId: null,
            };
            const nextLedger: StoredFamilyLedger = {
              ...cleaned.ledger,
              invites: [...cleaned.ledger.invites, invite],
            };
            const committed = yield* commitLedger(
              network.id,
              nextLedger,
              nowMs,
              cleaned.removedPendingIds,
            );
            return activeSession(committed, active.member, active.device.id, nowMs, {
              origin: network.origin,
              key: rawKey,
              kind: "device",
              expiresAt,
            });
          }

          case "confirm": {
            if (!CODE_PATTERN.test(command.code)) {
              return yield* fail("invalid");
            }
            const active = findActiveDevice(ledger, command.deviceId);
            if (!active || !timingSafeEqualUtf8(active.device.thumbprint, thumbprint)) {
              return yield* fail("denied");
            }

            const pending = findMemberPendingDevice(ledger, active.member.id, nowMs);
            if (!pending) {
              yield* consume;
              return yield* fail("invalidCode");
            }
            if (nowMs >= Date.parse(pending.expiresAt)) {
              yield* consume;
              return yield* fail("expired");
            }
            if (active.member.devices.length >= MAX_DEVICES_PER_MEMBER) {
              return yield* fail("limit");
            }
            const thumbprintAlreadyActive = ledger.members.some((member) =>
              member.devices.some((entry) =>
                timingSafeEqualUtf8(entry.thumbprint, pending.thumbprint),
              ),
            );
            if (thumbprintAlreadyActive) {
              return yield* fail("conflict");
            }

            // Consume before checking or incrementing attempts so every guess burns its DPoP jti.
            yield* consume;

            const candidateHash = yield* hashConfirmCode(
              network.id,
              pending.id,
              pending.codeSalt,
              command.code,
            );
            if (!timingSafeEqualUtf8(candidateHash, pending.codeHash)) {
              const nextAttempts = pending.attempts + 1;
              if (nextAttempts >= MAX_CONFIRM_ATTEMPTS) {
                const cancelled = cancelPendingInLedger(ledger, pending, nowIso);
                yield* commitLedger(
                  network.id,
                  cancelled.ledger,
                  nowMs,
                  cancelled.removedPendingIds,
                );
                return yield* fail("limit");
              }
              const nextLedger: StoredFamilyLedger = {
                ...ledger,
                pending: ledger.pending.map((entry) =>
                  entry.id === pending.id ? { ...entry, attempts: nextAttempts } : entry,
                ),
              };
              yield* commitLedger(network.id, nextLedger, nowMs);
              return yield* fail("invalidCode");
            }

            const promotedDevice = {
              id: pending.id,
              label: pending.label,
              addedAt: nowIso,
              thumbprint: pending.thumbprint,
            };
            const updatedMember: StoredFamilyMember = {
              ...active.member,
              devices: [...active.member.devices, promotedDevice],
            };
            const nextLedger: StoredFamilyLedger = {
              ...ledger,
              members: ledger.members.map((entry) =>
                entry.id === updatedMember.id ? updatedMember : entry,
              ),
              pending: ledger.pending.filter((entry) => entry.id !== pending.id),
            };
            const committed = yield* commitLedger(network.id, nextLedger, nowMs, [pending.id]);
            return activeSession(committed, updatedMember, active.device.id, nowMs);
          }

          case "revokeInvite": {
            const active = findActiveDevice(ledger, command.deviceId);
            if (!active || !timingSafeEqualUtf8(active.device.thumbprint, thumbprint)) {
              return yield* fail("denied");
            }
            const invite = ledger.invites.find((entry) => entry.id === command.inviteId);
            if (!invite) return yield* fail("invalid");
            if (invite.kind !== "device" || invite.memberId !== active.member.id) {
              return yield* fail("denied");
            }
            const hasPending = ledger.pending.some((entry) => entry.inviteId === invite.id);
            if (invite.revokedAt === null && invite.usedAt !== null && !hasPending) {
              const expiredUnconfirmed =
                nowMs >= Date.parse(invite.expiresAt) &&
                (invite.usedDeviceId === null || !findActiveDevice(ledger, invite.usedDeviceId));
              return yield* fail(expiredUnconfirmed ? "expired" : "used");
            }
            yield* consume;
            if (invite.revokedAt !== null && !hasPending) {
              return activeSession(ledger, active.member, active.device.id, nowMs);
            }
            const updated = revokeInviteInLedger(ledger, invite.id, nowIso);
            const committed = yield* commitLedger(
              network.id,
              updated.ledger,
              nowMs,
              updated.removedPendingIds,
            );
            return activeSession(committed, active.member, active.device.id, nowMs);
          }

          case "revokeDevice": {
            const active = findActiveDevice(ledger, command.deviceId);
            if (!active || !timingSafeEqualUtf8(active.device.thumbprint, thumbprint)) {
              return yield* fail("denied");
            }
            if (command.targetId === active.device.id) {
              return yield* fail("denied");
            }
            const target = findActiveDevice(ledger, command.targetId);
            if (!target) {
              return yield* fail("invalid");
            }
            if (target.member.id !== active.member.id) {
              return yield* fail("denied");
            }
            yield* consume;
            const updated = revokeDeviceInLedger(
              ledger,
              active.member.id,
              target.device.id,
              nowIso,
            );
            const committed = yield* commitLedger(
              network.id,
              updated.ledger,
              nowMs,
              updated.removedPendingIds,
            );
            const refreshedMember = committed.members.find(
              (entry) => entry.id === active.member.id,
            );
            yield* emitRevocation({
              memberId: active.member.id,
              deviceIds: [target.device.id],
              memberRemoved: !refreshedMember,
            });
            if (!refreshedMember) {
              return { state: "signedOut" };
            }
            return activeSession(committed, refreshedMember, active.device.id, nowMs);
          }

          case "logout": {
            const active = findActiveDevice(ledger, command.deviceId);
            if (active) {
              if (!timingSafeEqualUtf8(active.device.thumbprint, thumbprint)) {
                return yield* fail("denied");
              }
              yield* consume;
              const updated = revokeDeviceInLedger(
                ledger,
                active.member.id,
                active.device.id,
                nowIso,
              );
              const committed = yield* commitLedger(
                network.id,
                updated.ledger,
                nowMs,
                updated.removedPendingIds,
              );
              const memberRemoved = !committed.members.some(
                (entry) => entry.id === active.member.id,
              );
              yield* emitRevocation({
                memberId: active.member.id,
                deviceIds: [active.device.id],
                memberRemoved,
              });
              return { state: "signedOut" };
            }
            const pending = findPendingDevice(ledger, command.deviceId);
            if (pending) {
              if (!timingSafeEqualUtf8(pending.thumbprint, thumbprint)) {
                return yield* fail("denied");
              }
              yield* consume;
              const updated = cancelPendingInLedger(ledger, pending, nowIso);
              yield* commitLedger(network.id, updated.ledger, nowMs, updated.removedPendingIds);
              return { state: "signedOut" };
            }
            return { state: "signedOut" };
          }
        }
      }),
    );
  });

  const verifyActiveDevice = Effect.fn("PavraFamily.verifyActiveDevice")(function* (
    deviceId: string,
    thumbprint: string,
  ): Effect.fn.Return<PavraFamilyActiveDevice, PavraFamilyFailure> {
    const network = yield* requireCoordinator();
    if (!isUuid(deviceId) || !isValidThumbprint(thumbprint)) {
      return yield* fail("denied");
    }
    return yield* lock(
      Effect.gen(function* (): Effect.fn.Return<PavraFamilyActiveDevice, PavraFamilyFailure> {
        const ledger = yield* readLedger(network.id);
        const active = findActiveDevice(ledger, deviceId);
        if (!active || !timingSafeEqualUtf8(active.device.thumbprint, thumbprint)) {
          return yield* fail("denied");
        }
        return {
          member: projectMember(active.member),
          device: {
            id: active.device.id,
            label: active.device.label,
            addedAt: active.device.addedAt,
          },
          revocationVersion,
        };
      }),
    );
  });

  const listActiveMembers = Effect.fn("PavraFamily.listActiveMembers")(
    function* (): Effect.fn.Return<readonly PavraFamilyMember[], PavraFamilyFailure> {
      const network = yield* requireCoordinator();
      return yield* lock(
        Effect.gen(function* (): Effect.fn.Return<
          readonly PavraFamilyMember[],
          PavraFamilyFailure
        > {
          const ledger = yield* readLedger(network.id);
          return projectMembers(ledger);
        }),
      );
    },
  );

  return PavraFamily.of({
    admin,
    device,
    currentRevocationVersion: () => revocationVersion,
    verifyActiveDevice,
    listActiveMembers,
    revocations,
    directoryChanges,
  });
});

export const layer = Layer.effect(PavraFamily, make);
