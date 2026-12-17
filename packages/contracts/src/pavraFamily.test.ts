import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  PAVRA_FAMILY_AVATARS,
  PAVRA_FAMILY_DEVICE_LABEL_MAX,
  PAVRA_FAMILY_DEVICE_PATH,
  PAVRA_FAMILY_NAME_MAX,
  PavraFamilyAction,
  PavraFamilyAdminInput,
  PavraFamilyAdminResult,
  PavraFamilyErrorCode,
  PavraFamilyErrorResponse,
  PavraFamilyInvitation,
  PavraFamilyRequest,
  PavraFamilySession,
  pavraFamilyProofInput,
} from "./pavraFamily.ts";

const STRICT = { onExcessProperty: "error" } as const;
const decodeAdminInput = Schema.decodeUnknownExit(PavraFamilyAdminInput);
const decodeAdminResult = Schema.decodeUnknownExit(PavraFamilyAdminResult);
const decodeAction = Schema.decodeUnknownExit(PavraFamilyAction);
const decodeRequest = Schema.decodeUnknownExit(PavraFamilyRequest);
const decodeSession = Schema.decodeUnknownExit(PavraFamilySession);
const decodeInvitation = Schema.decodeUnknownExit(PavraFamilyInvitation);
const decodeErrorCode = Schema.decodeUnknownExit(PavraFamilyErrorCode);
const decodeErrorResponse = Schema.decodeUnknownExit(PavraFamilyErrorResponse);

const HOST_ID = "a".repeat(64);
const INVITE_KEY = "b".repeat(64);
const MEMBER_ID = "11111111-1111-4111-8111-111111111111";
const DEVICE_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_DEVICE_ID = "33333333-3333-4333-8333-333333333333";
const INVITE_ID = "44444444-4444-4444-8444-444444444444";
const VALID_ORIGIN = `https://${"1".repeat(32)}.${"2".repeat(32)}.3172656c61792e6578616d706c65.pavra.invalid`;
const NOW_UTC = "2026-12-17T14:30:00.000Z";

const SAMPLE_MEMBER = {
  id: MEMBER_ID,
  name: "小明",
  avatar: "🐱" as const,
  joinedAt: NOW_UTC,
  devices: [{ id: DEVICE_ID, label: "Mac", addedAt: NOW_UTC }],
};

const SAMPLE_INVITATION = {
  origin: VALID_ORIGIN,
  key: INVITE_KEY,
  kind: "join" as const,
  expiresAt: "2026-12-18T14:30:00.000Z",
};

describe("Pavra family contracts", () => {
  it("exposes exact endpoint path, proof input prefix, and 8 emoji avatars", () => {
    expect(PAVRA_FAMILY_DEVICE_PATH).toBe("/api/pavra/family/device");
    expect(pavraFamilyProofInput('{"a":1}')).toBe('pavra-family-v1:{"a":1}');
    expect(PAVRA_FAMILY_AVATARS).toHaveLength(8);
    expect(new Set(PAVRA_FAMILY_AVATARS).size).toBe(8);
  });

  it("validates all PavraFamilyAction variants and rejects excess properties or forged authority fields", () => {
    const validActions = [
      { action: "join", key: INVITE_KEY, name: "  小明  ", avatar: "🐱", label: "  Mac  " },
      { action: "join", key: INVITE_KEY, name: "Alice", avatar: null, label: "Android" },
      { action: "claim", key: INVITE_KEY, label: "Web" },
      { action: "status", deviceId: DEVICE_ID },
      { action: "profile", deviceId: DEVICE_ID, name: "爸爸", avatar: "🌻" },
      { action: "profile", deviceId: DEVICE_ID, name: "爸爸", avatar: null },
      { action: "inviteDevice", deviceId: DEVICE_ID },
      { action: "confirm", deviceId: DEVICE_ID, code: "01234567" },
      { action: "revokeInvite", deviceId: DEVICE_ID, inviteId: INVITE_ID },
      { action: "revokeDevice", deviceId: DEVICE_ID, targetId: OTHER_DEVICE_ID },
      { action: "logout", deviceId: DEVICE_ID },
    ];

    for (const action of validActions) {
      const decoded = decodeRequest({ hostId: HOST_ID, command: action }, STRICT);
      expect(Exit.isSuccess(decoded)).toBe(true);
    }

    // Names and device labels are trimmed on decode.
    const trimmedJoin = decodeAction(
      { action: "join", key: INVITE_KEY, name: "  小明  ", avatar: null, label: "  Mac  " },
      STRICT,
    );
    expect(Exit.isSuccess(trimmedJoin)).toBe(true);
    if (Exit.isSuccess(trimmedJoin) && trimmedJoin.value.action === "join") {
      expect(trimmedJoin.value.name).toBe("小明");
      expect(trimmedJoin.value.label).toBe("Mac");
    }

    // Excess envelope fields or caller-claimed memberId/role must fail strict decoding.
    for (const badRequest of [
      { hostId: HOST_ID, command: { action: "status", deviceId: DEVICE_ID }, extra: true },
      {
        hostId: HOST_ID,
        command: { action: "status", deviceId: DEVICE_ID, memberId: MEMBER_ID },
      },
      {
        hostId: HOST_ID,
        command: {
          action: "join",
          key: INVITE_KEY,
          name: "A",
          avatar: null,
          label: "M",
          role: "owner",
        },
      },
      { hostId: "A".repeat(64), command: { action: "status", deviceId: DEVICE_ID } },
      { hostId: "short", command: { action: "status", deviceId: DEVICE_ID } },
      { hostId: HOST_ID, command: { action: "confirm", deviceId: DEVICE_ID, code: "1234567" } },
      { hostId: HOST_ID, command: { action: "confirm", deviceId: DEVICE_ID, code: "123456789" } },
      { hostId: HOST_ID, command: { action: "confirm", deviceId: DEVICE_ID, code: "1234abcd" } },
      { hostId: HOST_ID, command: { action: "status", deviceId: "not-a-uuid" } },
    ]) {
      expect(Exit.isFailure(decodeRequest(badRequest, STRICT))).toBe(true);
    }
  });

  it("rejects control characters, bidi overrides, oversized names/labels, and disallowed avatars", () => {
    for (const badName of [
      "",
      "   ",
      "a".repeat(PAVRA_FAMILY_NAME_MAX + 1),
      "Alice\nBob",
      "Alice\n",
      "\tAlice",
      "Alice\0Bob",
      "Alice\u202EBob",
      "Alice\u2066Bob",
      "Alice\u200EBob",
      "Alice\u200BBob",
      "Alice\uFEFFBob",
    ]) {
      expect(
        Exit.isFailure(
          decodeAction(
            { action: "profile", deviceId: DEVICE_ID, name: badName, avatar: null },
            STRICT,
          ),
        ),
      ).toBe(true);
    }

    for (const badLabel of [
      "",
      "   ",
      "x".repeat(PAVRA_FAMILY_DEVICE_LABEL_MAX + 1),
      "Mac\r\nEvil",
      "Mac\u202EBook",
    ]) {
      expect(
        Exit.isFailure(decodeAction({ action: "claim", key: INVITE_KEY, label: badLabel }, STRICT)),
      ).toBe(true);
    }

    for (const badAvatar of ["", "🚀", "🐱🐶", "https://example.com/a.png", "cat"]) {
      expect(
        Exit.isFailure(
          decodeAction(
            { action: "profile", deviceId: DEVICE_ID, name: "Alice", avatar: badAvatar },
            STRICT,
          ),
        ),
      ).toBe(true);
    }

    expect(
      Exit.isSuccess(
        decodeAction(
          {
            action: "join",
            key: INVITE_KEY,
            name: "a".repeat(PAVRA_FAMILY_NAME_MAX),
            avatar: PAVRA_FAMILY_AVATARS[0],
            label: "b".repeat(PAVRA_FAMILY_DEVICE_LABEL_MAX),
          },
          STRICT,
        ),
      ),
    ).toBe(true);
  });

  it("validates admin input/result, invitations, sessions, UTC timestamps, and error codes", () => {
    for (const input of [
      { action: "list" },
      { action: "invite" },
      { action: "revokeInvite", inviteId: INVITE_ID },
      { action: "revokeMember", memberId: MEMBER_ID },
      { action: "revokeDevice", memberId: MEMBER_ID, deviceId: DEVICE_ID },
    ]) {
      expect(Exit.isSuccess(decodeAdminInput(input, STRICT))).toBe(true);
    }
    expect(Exit.isFailure(decodeAdminInput({ action: "list", extra: 1 }, STRICT))).toBe(true);

    const adminResult = decodeAdminResult(
      {
        members: [SAMPLE_MEMBER],
        invites: [{ id: INVITE_ID, kind: "join", memberId: null, expiresAt: NOW_UTC }],
        invitation: SAMPLE_INVITATION,
      },
      STRICT,
    );
    expect(Exit.isSuccess(adminResult)).toBe(true);

    const activeSession = decodeSession(
      {
        state: "active",
        deviceId: DEVICE_ID,
        member: SAMPLE_MEMBER,
        invites: [{ id: INVITE_ID, kind: "device", memberId: MEMBER_ID, expiresAt: NOW_UTC }],
      },
      STRICT,
    );
    expect(Exit.isSuccess(activeSession)).toBe(true);
    expect(
      Exit.isSuccess(
        decodeSession(
          { state: "pending", deviceId: DEVICE_ID, code: "87654321", expiresAt: NOW_UTC },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(Exit.isSuccess(decodeSession({ state: "signedOut" }, STRICT))).toBe(true);
    expect(Exit.isFailure(decodeSession({ state: "signedOut", deviceId: DEVICE_ID }, STRICT))).toBe(
      true,
    );

    // Origin must be a strict canonical https://*.pavra.invalid origin; timestamps must be valid ISO UTC.
    for (const badInvitation of [
      { ...SAMPLE_INVITATION, origin: "https://example.com" },
      { ...SAMPLE_INVITATION, origin: VALID_ORIGIN.replace("https://", "http://") },
      { ...SAMPLE_INVITATION, origin: `${VALID_ORIGIN}/pair` },
      { ...SAMPLE_INVITATION, origin: `${VALID_ORIGIN}:443` },
      { ...SAMPLE_INVITATION, origin: VALID_ORIGIN.toUpperCase() },
      { ...SAMPLE_INVITATION, key: "B".repeat(64) },
      { ...SAMPLE_INVITATION, expiresAt: "2026-12-17T14:30:00+08:00" },
      { ...SAMPLE_INVITATION, expiresAt: "2026-02-30T00:00:00.000Z" },
      { ...SAMPLE_INVITATION, expiresAt: "2025-02-29T00:00:00.000Z" },
      { ...SAMPLE_INVITATION, redirect: "https://evil.example" },
    ]) {
      expect(Exit.isFailure(decodeInvitation(badInvitation, STRICT))).toBe(true);
    }

    for (const code of [
      "invalid",
      "expired",
      "revoked",
      "used",
      "conflict",
      "denied",
      "limit",
      "invalidCode",
      "unavailable",
    ] as const) {
      expect(Exit.isSuccess(decodeErrorCode(code))).toBe(true);
      expect(Exit.isSuccess(decodeErrorResponse({ error: code }, STRICT))).toBe(true);
    }
    expect(
      Exit.isFailure(decodeErrorResponse({ error: "revoked", echoedField: "secret" }, STRICT)),
    ).toBe(true);
    expect(Exit.isFailure(decodeErrorResponse({ error: "unauthorized" }, STRICT))).toBe(true);
  });
});
