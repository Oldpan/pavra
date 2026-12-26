// oxlint-disable effecttsgo/node-builtin-import -- Family credentials live in private atomic files inside secretsDir without following links.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_FAMILY_DEVICE_LABEL_MAX,
  PAVRA_FAMILY_NAME_MAX,
  PavraFamilyDevice,
  PavraFamilyMember,
} from "@t3tools/contracts/pavraFamily";
import * as Schema from "effect/Schema";
import {
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import { validInstant } from "./goalTracking.ts";

export const JOIN_INVITE_TTL_MS = 24 * 60 * 60 * 1_000;
export const DEVICE_INVITE_TTL_MS = 10 * 60 * 1_000;
export const MAX_MEMBERS = 32;
export const MAX_DEVICES_PER_MEMBER = 12;
export const MAX_ACTIVE_JOIN_INVITES = 16;
export const MAX_ACTIVE_DEVICE_INVITES_PER_MEMBER = 1;
export const MAX_STORED_INVITES = 512;
export const MAX_STORED_PENDING = 64;
export const MAX_CONFIRM_ATTEMPTS = 5;
const MAX_FAMILY_LEDGER_BYTES = 512 * 1024;

const utf8Encoder = new TextEncoder();

const hex64 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const hex32 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/));
const uuid = Schema.String.check(Schema.isUUID());
const thumbprintSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(256),
  Schema.isPattern(/^[A-Za-z0-9._~+/-]+={0,2}$/),
);

const UNSAFE_TEXT_PATTERN =
  /[\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/u;

export function isSafeDisplayText(value: string, maxLength: number): boolean {
  return (
    value.length >= 1 &&
    value.length <= maxLength &&
    value.trim() === value &&
    !UNSAFE_TEXT_PATTERN.test(value)
  );
}

const StoredFamilyDeviceSchema = Schema.Struct({
  id: uuid,
  label: PavraFamilyDevice.fields.label,
  addedAt: IsoDateTime,
  thumbprint: thumbprintSchema,
});
export type StoredFamilyDevice = typeof StoredFamilyDeviceSchema.Type;

const StoredFamilyMemberSchema = Schema.Struct({
  id: uuid,
  name: PavraFamilyMember.fields.name,
  avatar: PavraFamilyMember.fields.avatar,
  joinedAt: IsoDateTime,
  devices: Schema.Array(StoredFamilyDeviceSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_DEVICES_PER_MEMBER),
  ),
});
export type StoredFamilyMember = typeof StoredFamilyMemberSchema.Type;

const StoredFamilyInviteSchema = Schema.Struct({
  id: uuid,
  kind: Schema.Literals(["join", "device"]),
  memberId: Schema.NullOr(uuid),
  issuedByDeviceId: Schema.NullOr(uuid),
  keyHash: hex64,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  revokedAt: Schema.NullOr(IsoDateTime),
  usedAt: Schema.NullOr(IsoDateTime),
  usedByThumbprint: Schema.NullOr(thumbprintSchema),
  usedMemberId: Schema.NullOr(uuid),
  usedDeviceId: Schema.NullOr(uuid),
});
export type StoredFamilyInvite = typeof StoredFamilyInviteSchema.Type;

const StoredPendingDeviceSchema = Schema.Struct({
  id: uuid,
  memberId: uuid,
  inviteId: uuid,
  label: PavraFamilyDevice.fields.label,
  thumbprint: thumbprintSchema,
  codeSalt: hex32,
  codeHash: hex64,
  attempts: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_CONFIRM_ATTEMPTS - 1 })),
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type StoredPendingDevice = typeof StoredPendingDeviceSchema.Type;

const StoredFamilyLedgerSchema = Schema.Struct({
  version: Schema.Literal(1),
  coordinatorId: hex64,
  members: Schema.Array(StoredFamilyMemberSchema).check(Schema.isMaxLength(MAX_MEMBERS)),
  invites: Schema.Array(StoredFamilyInviteSchema).check(Schema.isMaxLength(MAX_STORED_INVITES)),
  pending: Schema.Array(StoredPendingDeviceSchema).check(Schema.isMaxLength(MAX_STORED_PENDING)),
});
export type StoredFamilyLedger = typeof StoredFamilyLedgerSchema.Type;

const ledgerJson = Schema.fromJsonString(StoredFamilyLedgerSchema);
const decodeStoredLedger = Schema.decodeUnknownSync(ledgerJson, {
  errors: "first",
  onExcessProperty: "error",
});
const encodeStoredLedger = Schema.encodeSync(ledgerJson);

class FamilyStoreError extends Schema.TaggedError<FamilyStoreError>()("FamilyStoreError", {}) {
  override get message(): string {
    return "Pavra family ledger is unavailable.";
  }
}

function defaultStoredFamilyLedger(coordinatorId: string): StoredFamilyLedger {
  return {
    version: 1,
    coordinatorId,
    members: [],
    invites: [],
    pending: [],
  };
}

function validateStoredFamilyLedger(
  data: StoredFamilyLedger,
  expectedCoordinatorId: string,
): boolean {
  if (data.version !== 1 || data.coordinatorId !== expectedCoordinatorId) return false;
  if (data.members.length > MAX_MEMBERS) return false;
  if (data.invites.length > MAX_STORED_INVITES) return false;
  if (data.pending.length > MAX_STORED_PENDING) return false;

  const memberIds = new Set<string>();
  const deviceIds = new Set<string>();
  const thumbprints = new Set<string>();

  for (const member of data.members) {
    if (memberIds.has(member.id)) return false;
    if (!validInstant(member.joinedAt) || !isSafeDisplayText(member.name, PAVRA_FAMILY_NAME_MAX)) {
      return false;
    }
    if (member.devices.length < 1 || member.devices.length > MAX_DEVICES_PER_MEMBER) return false;
    memberIds.add(member.id);

    for (const device of member.devices) {
      if (deviceIds.has(device.id) || thumbprints.has(device.thumbprint)) return false;
      if (
        !validInstant(device.addedAt) ||
        !isSafeDisplayText(device.label, PAVRA_FAMILY_DEVICE_LABEL_MAX)
      ) {
        return false;
      }
      deviceIds.add(device.id);
      thumbprints.add(device.thumbprint);
    }
  }

  const invitesById = new Map<string, StoredFamilyInvite>();
  const keyHashes = new Set<string>();

  for (const invite of data.invites) {
    if (invitesById.has(invite.id) || keyHashes.has(invite.keyHash)) return false;
    if (!validInstant(invite.createdAt) || !validInstant(invite.expiresAt)) return false;
    if (Date.parse(invite.expiresAt) < Date.parse(invite.createdAt)) return false;
    if (invite.revokedAt !== null && !validInstant(invite.revokedAt)) return false;
    if (invite.usedAt !== null && !validInstant(invite.usedAt)) return false;

    if (invite.kind === "join") {
      if (invite.memberId !== null || invite.issuedByDeviceId !== null) return false;
      const isUsed = invite.usedAt !== null;
      if (
        (invite.usedByThumbprint !== null) !== isUsed ||
        (invite.usedMemberId !== null) !== isUsed ||
        (invite.usedDeviceId !== null) !== isUsed
      ) {
        return false;
      }
    } else {
      if (invite.memberId === null) return false;
      const isUsed = invite.usedAt !== null;
      if (
        (invite.usedByThumbprint !== null) !== isUsed ||
        (invite.usedDeviceId !== null) !== isUsed
      ) {
        return false;
      }
      if (invite.usedMemberId !== null && invite.usedMemberId !== invite.memberId) return false;
      if (isUsed && invite.usedMemberId !== invite.memberId) return false;
    }

    invitesById.set(invite.id, invite);
    keyHashes.add(invite.keyHash);
  }

  const pendingInviteIds = new Set<string>();
  for (const pending of data.pending) {
    if (deviceIds.has(pending.id) || thumbprints.has(pending.thumbprint)) return false;
    if (!memberIds.has(pending.memberId)) return false;
    if (pendingInviteIds.has(pending.inviteId)) return false;
    if (!validInstant(pending.createdAt) || !validInstant(pending.expiresAt)) return false;
    if (Date.parse(pending.expiresAt) < Date.parse(pending.createdAt)) return false;
    if (!isSafeDisplayText(pending.label, PAVRA_FAMILY_DEVICE_LABEL_MAX)) return false;
    if (pending.attempts < 0 || pending.attempts >= MAX_CONFIRM_ATTEMPTS) return false;

    const invite = invitesById.get(pending.inviteId);
    if (
      !invite ||
      invite.kind !== "device" ||
      invite.memberId !== pending.memberId ||
      invite.revokedAt !== null ||
      invite.usedAt === null ||
      invite.usedDeviceId !== pending.id ||
      invite.usedByThumbprint !== pending.thumbprint
    ) {
      return false;
    }

    deviceIds.add(pending.id);
    thumbprints.add(pending.thumbprint);
    pendingInviteIds.add(pending.inviteId);
  }

  return true;
}

export function familyLedgerPath(secretsDir: string): string {
  return NodePath.join(secretsDir, "pavra-family.json");
}

async function assertSafeExistingTarget(path: string): Promise<void> {
  try {
    const stat = await NodeFSP.lstat(path);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (process.getuid !== undefined && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
    ) {
      throw new FamilyStoreError();
    }
  } catch (cause) {
    if (isMissingFileError(cause)) return;
    throw new FamilyStoreError();
  }
}

export function familyStore(secretsDir: string) {
  const path = familyLedgerPath(secretsDir);

  async function read(coordinatorId: string): Promise<StoredFamilyLedger> {
    try {
      await ensureLocalDirectory(secretsDir, false);
      const raw = await readPrivateFile(path, {
        maxBytes: MAX_FAMILY_LEDGER_BYTES,
        privateMode: true,
      });
      if (utf8Encoder.encode(raw).length > MAX_FAMILY_LEDGER_BYTES) {
        throw new FamilyStoreError();
      }
      const parsed = decodeStoredLedger(raw);
      if (!validateStoredFamilyLedger(parsed, coordinatorId)) {
        throw new FamilyStoreError();
      }
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) {
        return defaultStoredFamilyLedger(coordinatorId);
      }
      // Never propagate schema or filesystem error details; they can expose sensitive file content.
      throw new FamilyStoreError();
    }
  }

  async function write(coordinatorId: string, data: StoredFamilyLedger): Promise<void> {
    if (!validateStoredFamilyLedger(data, coordinatorId)) {
      throw new FamilyStoreError();
    }
    const raw = encodeStoredLedger(data);
    if (utf8Encoder.encode(raw).length > MAX_FAMILY_LEDGER_BYTES) {
      throw new FamilyStoreError();
    }
    try {
      await ensureLocalDirectory(secretsDir, true);
      await assertSafeExistingTarget(path);
      await replacePrivateFile(path, raw, { syncDir: true });
    } catch {
      throw new FamilyStoreError();
    }
  }

  return { read, write };
}
