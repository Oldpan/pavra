import * as Schema from "effect/Schema";
import { EnvironmentId, IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PavraTaskId } from "./pavraAssistant.ts";

export const PavraFleetRole = Schema.Literals(["standalone", "coordinator", "member"]);
export type PavraFleetRole = typeof PavraFleetRole.Type;

export const PavraFleetMachine = Schema.Struct({
  machineId: PavraTaskId,
  name: TrimmedNonEmptyString,
  origin: Schema.String,
  environmentId: Schema.optionalKey(EnvironmentId),
  lastContactAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
});
export type PavraFleetMachine = typeof PavraFleetMachine.Type;

export const PavraFleetListResult = Schema.Struct({
  role: PavraFleetRole,
  selfMachineId: Schema.optionalKey(PavraTaskId),
  selfOrigin: Schema.optionalKey(Schema.String),
  allowClientPairing: Schema.optionalKey(Schema.Boolean),
  members: Schema.Array(PavraFleetMachine),
});
export type PavraFleetListResult = typeof PavraFleetListResult.Type;

export const PavraFleetIssuePairingInput = Schema.Struct({
  machineId: PavraTaskId,
  clientLabel: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  /**
   * Environment IDs already registered or explicitly removed on this client.
   * When provided and the member's environmentId matches, the coordinator skips
   * minting a one-time pairing token and returns only metadata (`token` omitted).
   */
  knownEnvironmentIds: Schema.optionalKey(
    Schema.Array(EnvironmentId).check(Schema.isMaxLength(256)),
  ),
});
export type PavraFleetIssuePairingInput = typeof PavraFleetIssuePairingInput.Type;

export const PavraFleetIssuePairingResult = Schema.Struct({
  machineId: PavraTaskId,
  name: TrimmedNonEmptyString,
  origin: Schema.String,
  environmentId: EnvironmentId,
  label: Schema.String,
  token: Schema.optionalKey(TrimmedNonEmptyString),
  expiresAt: Schema.optionalKey(IsoDateTime),
});
export type PavraFleetIssuePairingResult = typeof PavraFleetIssuePairingResult.Type;

export const PavraFleetErrorCode = Schema.Literals([
  "unavailable",
  "not_coordinator",
  "unknown_machine",
  "unreachable",
  "disabled",
  "unsupported",
  "rate_limited",
  "denied",
]);
export type PavraFleetErrorCode = typeof PavraFleetErrorCode.Type;

export function pavraFleetErrorMessage(code: PavraFleetErrorCode): string {
  switch (code) {
    case "unavailable":
      return "Pavra fleet service is currently unavailable.";
    case "not_coordinator":
      return "Fleet client pairing is only available on a Pavra coordinator.";
    case "unknown_machine":
      return "That machine is not bound to this coordinator.";
    case "unreachable":
      return "That member machine is currently unreachable.";
    case "disabled":
      return "Automatic client pairing is disabled on that member machine.";
    case "unsupported":
      return "That member machine does not support coordinator client pairing yet.";
    case "rate_limited":
      return "Too many pairing requests for that member machine. Try again shortly.";
    case "denied":
      return "Client pairing was denied by that member machine's policy.";
  }
}

export class PavraFleetFailure extends Schema.TaggedError<PavraFleetFailure>()(
  "PavraFleetFailure",
  {
    code: PavraFleetErrorCode,
    message: Schema.String,
  },
) {}

export function pavraFleetFailure(code: PavraFleetErrorCode): PavraFleetFailure {
  return new PavraFleetFailure({ code, message: pavraFleetErrorMessage(code) });
}
