import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { AuthAccessWriteScope, AuthStandardClientScopes } from "./auth.ts";
import { EnvironmentId } from "./baseSchemas.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import {
  PavraFleetErrorCode,
  PavraFleetFailure,
  PavraFleetIssuePairingInput,
  PavraFleetIssuePairingResult,
  PavraFleetListResult,
  pavraFleetErrorMessage,
  pavraFleetFailure,
} from "./pavraFleet.ts";
import { WS_METHODS } from "./rpc.ts";

const MACHINE_ID = "a".repeat(64);
const ORIGIN = `https://${"b".repeat(32)}.${"c".repeat(32)}.6578616d706c65.pavra.invalid`;

describe("pavraFleet contracts", () => {
  it("decodes coordinator, member, and standalone fleet list results", () => {
    const decode = Schema.decodeUnknownSync(PavraFleetListResult);
    expect(decode({ role: "standalone", members: [] })).toEqual({
      role: "standalone",
      members: [],
    });
    expect(
      decode({
        role: "member",
        selfMachineId: MACHINE_ID,
        selfOrigin: ORIGIN,
        allowClientPairing: true,
        members: [],
      }),
    ).toEqual({
      role: "member",
      selfMachineId: MACHINE_ID,
      selfOrigin: ORIGIN,
      allowClientPairing: true,
      members: [],
    });
    expect(
      decode({
        role: "coordinator",
        selfMachineId: MACHINE_ID,
        selfOrigin: ORIGIN,
        members: [
          {
            machineId: "d".repeat(64),
            name: "MacBook",
            origin: ORIGIN,
            environmentId: EnvironmentId.make("env-mac"),
            lastContactAt: "2026-12-19T00:00:00.000Z",
          },
        ],
      }),
    ).toMatchObject({
      role: "coordinator",
      members: [
        {
          machineId: "d".repeat(64),
          name: "MacBook",
          environmentId: "env-mac",
        },
      ],
    });
  });

  it("validates pairing request input bounds and result shape", () => {
    const decodeInput = Schema.decodeUnknownSync(PavraFleetIssuePairingInput);
    expect(
      decodeInput({
        machineId: MACHINE_ID,
        clientLabel: "Mac Desktop",
        knownEnvironmentIds: [EnvironmentId.make("env-mac")],
      }),
    ).toEqual({
      machineId: MACHINE_ID,
      clientLabel: "Mac Desktop",
      knownEnvironmentIds: ["env-mac"],
    });
    expect(() => decodeInput({ machineId: "not-hex64" })).toThrow();
    expect(() => decodeInput({ machineId: MACHINE_ID, clientLabel: "x".repeat(121) })).toThrow();
    expect(() =>
      decodeInput({
        machineId: MACHINE_ID,
        knownEnvironmentIds: Array.from({ length: 257 }, (_, i) => EnvironmentId.make(`env-${i}`)),
      }),
    ).toThrow();

    const decodeResult = Schema.decodeUnknownSync(PavraFleetIssuePairingResult);
    expect(
      decodeResult({
        machineId: MACHINE_ID,
        name: "MacBook",
        origin: ORIGIN,
        environmentId: EnvironmentId.make("env-mac"),
        label: "MacBook",
        token: "one-time-token-secret",
        expiresAt: "2026-12-19T00:02:00.000Z",
      }),
    ).toMatchObject({
      machineId: MACHINE_ID,
      environmentId: "env-mac",
      token: "one-time-token-secret",
    });

    // Metadata-only reply when member environmentId is already known to the client.
    expect(
      decodeResult({
        machineId: MACHINE_ID,
        name: "MacBook",
        origin: ORIGIN,
        environmentId: EnvironmentId.make("env-mac"),
        label: "MacBook",
      }),
    ).toEqual({
      machineId: MACHINE_ID,
      name: "MacBook",
      origin: ORIGIN,
      environmentId: "env-mac",
      label: "MacBook",
    });
  });

  it("produces sanitized error messages for every PavraFleetErrorCode", () => {
    for (const code of PavraFleetErrorCode.literals) {
      const error = pavraFleetFailure(code);
      expect(error).toBeInstanceOf(PavraFleetFailure);
      expect(error._tag).toBe("PavraFleetFailure");
      expect(error.code).toBe(code);
      expect(error.message).toBe(pavraFleetErrorMessage(code));
      expect(error.message.length).toBeGreaterThan(0);
    }
  });

  it("guards both fleet RPCs behind access:write and prevents scope escalation on issuance", () => {
    expect(clientRpcRequiredScopes(WS_METHODS.pavraFleetList, {})).toEqual([AuthAccessWriteScope]);
    const issueScopes = clientRpcRequiredScopes(WS_METHODS.pavraFleetIssuePairing, {
      machineId: MACHINE_ID,
    });
    expect(issueScopes[0]).toBe(AuthAccessWriteScope);
    expect(new Set(issueScopes)).toEqual(new Set(AuthStandardClientScopes));
  });
});
