import type { PavraFamilyInviteInfo, PavraFamilyMember } from "@t3tools/contracts/pavraFamily";
import * as Mac from "effect/crypto/Mac";
import {
  MAX_STORED_INVITES,
  MAX_STORED_PENDING,
  type StoredFamilyDevice,
  type StoredFamilyInvite,
  type StoredFamilyLedger,
  type StoredFamilyMember,
  type StoredPendingDevice,
} from "./familyStore.ts";

const utf8Encoder = new TextEncoder();
const THUMBPRINT_PATTERN = /^[A-Za-z0-9._~+/-]+={0,2}$/;

export function isValidThumbprint(value: string): boolean {
  return value.length >= 1 && value.length <= 256 && THUMBPRINT_PATTERN.test(value);
}

export function timingSafeEqualUtf8(left: string, right: string): boolean {
  const leftBytes = utf8Encoder.encode(left);
  const rightBytes = utf8Encoder.encode(right);
  return leftBytes.length === rightBytes.length && Mac.timingSafeEqual(leftBytes, rightBytes);
}

export function findInviteByKeyHash(
  invites: readonly StoredFamilyInvite[],
  keyHash: string,
): StoredFamilyInvite | undefined {
  let matched: StoredFamilyInvite | undefined;
  for (const invite of invites) {
    if (timingSafeEqualUtf8(invite.keyHash, keyHash)) {
      matched = invite;
    }
  }
  return matched;
}

export function findActiveDevice(
  ledger: StoredFamilyLedger,
  deviceId: string,
): { readonly member: StoredFamilyMember; readonly device: StoredFamilyDevice } | undefined {
  for (const member of ledger.members) {
    for (const device of member.devices) {
      if (device.id === deviceId) {
        return { member, device };
      }
    }
  }
  return undefined;
}

export function findPendingDevice(
  ledger: StoredFamilyLedger,
  deviceId: string,
): StoredPendingDevice | undefined {
  return ledger.pending.find((entry) => entry.id === deviceId);
}

export function findMemberPendingDevice(
  ledger: StoredFamilyLedger,
  memberId: string,
  nowMs: number,
): StoredPendingDevice | undefined {
  const entries = ledger.pending.filter((entry) => entry.memberId === memberId);
  const active = entries.find((entry) => nowMs < Date.parse(entry.expiresAt));
  if (active) return active;
  return entries.toSorted((a, b) => Date.parse(b.expiresAt) - Date.parse(a.expiresAt))[0];
}

export function hasActiveIdentityForThumbprint(
  ledger: StoredFamilyLedger,
  thumbprint: string,
  nowMs: number,
): boolean {
  for (const member of ledger.members) {
    for (const device of member.devices) {
      if (timingSafeEqualUtf8(device.thumbprint, thumbprint)) return true;
    }
  }
  for (const pending of ledger.pending) {
    if (
      nowMs < Date.parse(pending.expiresAt) &&
      timingSafeEqualUtf8(pending.thumbprint, thumbprint)
    ) {
      return true;
    }
  }
  return false;
}

function isInviteActive(
  ledger: StoredFamilyLedger,
  invite: StoredFamilyInvite,
  nowMs: number,
): boolean {
  if (invite.revokedAt !== null) return false;
  if (invite.kind === "join") {
    return invite.usedAt === null && nowMs < Date.parse(invite.expiresAt);
  }
  if (invite.memberId === null) return false;
  if (!ledger.members.some((member) => member.id === invite.memberId)) return false;
  if (invite.usedAt === null) {
    return nowMs < Date.parse(invite.expiresAt);
  }
  return ledger.pending.some(
    (entry) => entry.inviteId === invite.id && nowMs < Date.parse(entry.expiresAt),
  );
}

export function countActiveJoinInvites(ledger: StoredFamilyLedger, nowMs: number): number {
  let count = 0;
  for (const invite of ledger.invites) {
    if (invite.kind === "join" && isInviteActive(ledger, invite, nowMs)) count += 1;
  }
  return count;
}

export function countActiveMemberDeviceInvites(
  ledger: StoredFamilyLedger,
  memberId: string,
  nowMs: number,
): number {
  let count = 0;
  for (const invite of ledger.invites) {
    if (
      invite.kind === "device" &&
      invite.memberId === memberId &&
      isInviteActive(ledger, invite, nowMs)
    ) {
      count += 1;
    }
  }
  return count;
}

export function projectMember(member: StoredFamilyMember): PavraFamilyMember {
  return {
    id: member.id,
    name: member.name,
    avatar: member.avatar,
    joinedAt: member.joinedAt,
    devices: member.devices.map((device) => ({
      id: device.id,
      label: device.label,
      addedAt: device.addedAt,
    })),
  };
}

export function projectMembers(ledger: StoredFamilyLedger): readonly PavraFamilyMember[] {
  return ledger.members.map(projectMember);
}

function toInviteInfo(invite: StoredFamilyInvite): PavraFamilyInviteInfo {
  return {
    id: invite.id,
    kind: invite.kind,
    memberId: invite.memberId,
    expiresAt: invite.expiresAt,
  };
}

export function projectAdminInvites(
  ledger: StoredFamilyLedger,
  nowMs: number,
): readonly PavraFamilyInviteInfo[] {
  return ledger.invites.filter((invite) => isInviteActive(ledger, invite, nowMs)).map(toInviteInfo);
}

export function projectMemberInvites(
  ledger: StoredFamilyLedger,
  memberId: string,
  nowMs: number,
): readonly PavraFamilyInviteInfo[] {
  return ledger.invites
    .filter(
      (invite) =>
        invite.kind === "device" &&
        invite.memberId === memberId &&
        isInviteActive(ledger, invite, nowMs),
    )
    .map(toInviteInfo);
}

export function removeExpiredPendingMatching(
  ledger: StoredFamilyLedger,
  nowMs: number,
  predicate: (entry: StoredPendingDevice) => boolean,
): { readonly ledger: StoredFamilyLedger; readonly removedPendingIds: readonly string[] } {
  const removedPendingIds: string[] = [];
  const pending = ledger.pending.filter((entry) => {
    if (nowMs >= Date.parse(entry.expiresAt) && predicate(entry)) {
      removedPendingIds.push(entry.id);
      return false;
    }
    return true;
  });
  return {
    ledger: removedPendingIds.length > 0 ? { ...ledger, pending } : ledger,
    removedPendingIds,
  };
}

export function pruneLedger(
  ledger: StoredFamilyLedger,
  nowMs: number,
): { readonly ledger: StoredFamilyLedger; readonly removedPendingIds: readonly string[] } {
  const memberIds = new Set(ledger.members.map((member) => member.id));
  const invitesById = new Map(ledger.invites.map((invite) => [invite.id, invite]));
  const removedPendingIds: string[] = [];

  let pending = ledger.pending.filter((entry) => {
    const invite = invitesById.get(entry.inviteId);
    const valid =
      memberIds.has(entry.memberId) && invite !== undefined && invite.revokedAt === null;
    if (!valid) removedPendingIds.push(entry.id);
    return valid;
  });

  if (pending.length > MAX_STORED_PENDING) {
    const active = pending.filter((entry) => nowMs < Date.parse(entry.expiresAt));
    const expired = pending
      .filter((entry) => nowMs >= Date.parse(entry.expiresAt))
      .toSorted((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
    const dropCount = Math.max(0, pending.length - MAX_STORED_PENDING);
    const dropped = new Set(expired.slice(0, dropCount).map((entry) => entry.id));
    for (const id of dropped) removedPendingIds.push(id);
    pending = [...active, ...expired.slice(dropCount)];
  }

  const intermediate: StoredFamilyLedger = { ...ledger, pending };
  let invites = intermediate.invites;

  if (invites.length > MAX_STORED_INVITES) {
    const referencedByPending = new Set(pending.map((entry) => entry.inviteId));
    const activeDeviceIds = new Set<string>();
    for (const member of intermediate.members) {
      for (const device of member.devices) {
        activeDeviceIds.add(device.id);
      }
    }

    const isProtected = (invite: StoredFamilyInvite): boolean =>
      isInviteActive(intermediate, invite, nowMs) ||
      referencedByPending.has(invite.id) ||
      (invite.revokedAt === null &&
        invite.usedAt !== null &&
        nowMs < Date.parse(invite.expiresAt) &&
        invite.usedDeviceId !== null &&
        activeDeviceIds.has(invite.usedDeviceId));

    const evictable = invites
      .filter((invite) => !isProtected(invite))
      .toSorted((a, b) => {
        const aExpired = nowMs >= Date.parse(a.expiresAt) ? 0 : 1;
        const bExpired = nowMs >= Date.parse(b.expiresAt) ? 0 : 1;
        if (aExpired !== bExpired) return aExpired - bExpired;
        const expiryDiff = Date.parse(a.expiresAt) - Date.parse(b.expiresAt);
        if (expiryDiff !== 0) return expiryDiff;
        return Date.parse(a.createdAt) - Date.parse(b.createdAt);
      });

    const dropCount = Math.max(0, invites.length - MAX_STORED_INVITES);
    const droppedIds = new Set(evictable.slice(0, dropCount).map((invite) => invite.id));
    invites = invites.filter((invite) => !droppedIds.has(invite.id));
  }

  return {
    ledger: { ...intermediate, invites },
    removedPendingIds,
  };
}

export function revokeInviteInLedger(
  ledger: StoredFamilyLedger,
  inviteId: string,
  nowIso: string,
): { readonly ledger: StoredFamilyLedger; readonly removedPendingIds: readonly string[] } {
  const removedPendingIds: string[] = [];
  const pending = ledger.pending.filter((entry) => {
    if (entry.inviteId === inviteId) {
      removedPendingIds.push(entry.id);
      return false;
    }
    return true;
  });
  const invites = ledger.invites.map((invite) =>
    invite.id === inviteId && invite.revokedAt === null ? { ...invite, revokedAt: nowIso } : invite,
  );
  return {
    ledger: { ...ledger, invites, pending },
    removedPendingIds,
  };
}

export function revokeMemberInLedger(
  ledger: StoredFamilyLedger,
  memberId: string,
  nowIso: string,
): { readonly ledger: StoredFamilyLedger; readonly removedPendingIds: readonly string[] } {
  const removedPendingIds: string[] = [];
  const members = ledger.members.filter((member) => member.id !== memberId);
  const pending = ledger.pending.filter((entry) => {
    if (entry.memberId === memberId) {
      removedPendingIds.push(entry.id);
      return false;
    }
    return true;
  });
  const invites = ledger.invites.map((invite) =>
    (invite.memberId === memberId || invite.usedMemberId === memberId) && invite.revokedAt === null
      ? { ...invite, revokedAt: nowIso }
      : invite,
  );
  return {
    ledger: { ...ledger, members, invites, pending },
    removedPendingIds,
  };
}

export function revokeDeviceInLedger(
  ledger: StoredFamilyLedger,
  memberId: string,
  deviceId: string,
  nowIso: string,
): { readonly ledger: StoredFamilyLedger; readonly removedPendingIds: readonly string[] } {
  const member = ledger.members.find((entry) => entry.id === memberId);
  if (!member) return { ledger, removedPendingIds: [] };
  const remainingDevices = member.devices.filter((device) => device.id !== deviceId);
  if (remainingDevices.length === 0) {
    return revokeMemberInLedger(ledger, memberId, nowIso);
  }

  const revokedInviteIds = new Set<string>();
  const invites = ledger.invites.map((invite) => {
    const shouldRevoke = invite.usedDeviceId === deviceId || invite.issuedByDeviceId === deviceId;
    if (shouldRevoke) {
      revokedInviteIds.add(invite.id);
      return invite.revokedAt === null ? { ...invite, revokedAt: nowIso } : invite;
    }
    return invite;
  });

  const removedPendingIds: string[] = [];
  const pending = ledger.pending.filter((entry) => {
    if (revokedInviteIds.has(entry.inviteId)) {
      removedPendingIds.push(entry.id);
      return false;
    }
    return true;
  });

  const members = ledger.members.map((entry) =>
    entry.id === memberId ? { ...entry, devices: remainingDevices } : entry,
  );
  return {
    ledger: { ...ledger, members, invites, pending },
    removedPendingIds,
  };
}

export function cancelPendingInLedger(
  ledger: StoredFamilyLedger,
  pendingEntry: StoredPendingDevice,
  nowIso: string,
): { readonly ledger: StoredFamilyLedger; readonly removedPendingIds: readonly string[] } {
  return revokeInviteInLedger(ledger, pendingEntry.inviteId, nowIso);
}
