// oxlint-disable effecttsgo/node-builtin-import -- CLI tests inspect private profile files and permissions.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { cli } from "../binCli.ts";
import {
  PAVRA_MACHINE_ADMIN_ERROR_MESSAGE,
  PavraMachineAdminError,
  type PavraMachineSummary,
} from "../pavra/machineAdmin.ts";
import { PAVRA_COORDINATOR_GRANTS_FILE, readNetwork } from "../pavra/network.ts";

// Strict legacy r11 `pavra-network.json` schema with `onExcessProperty: "error"` to guarantee
// rollback compatibility after `init`, `projects`, `link`, `pairing`, and `revoke`.
const legacyR11Secret = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const legacyR11Name = Schema.String.check(Schema.isPattern(/^[^\x00-\x1f\x7f]{1,64}$/));
const decodeLegacyR11Network = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      name: legacyR11Name,
      role: Schema.Literals(["coordinator", "member"]),
      relayUrl: Schema.String,
      secretKey: legacyR11Secret,
      registrationKey: legacyR11Secret,
      projects: Schema.Array(Schema.String),
      coordinatorDigest: Schema.optionalKey(legacyR11Secret),
      members: Schema.Array(
        Schema.Struct({
          name: legacyR11Name,
          origin: Schema.String,
          token: legacyR11Secret,
        }),
      ),
    }),
  ),
  { errors: "first", onExcessProperty: "error" },
);

const layerCliRuntime = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

const runCli = (args: ReadonlyArray<string>) => Command.runWith(cli, { version: "0.0.0" })(args);

const runAndCaptureJson = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  env: Record<string, string> = {},
) =>
  Effect.gen(function* () {
    yield* effect;
    const line =
      (yield* TestConsole.logLines).findLast(
        (entry): entry is string => typeof entry === "string",
      ) ?? "";
    return { raw: line, json: JSON.parse(line) as PavraMachineSummary };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerCliRuntime,
        TestConsole.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
      ),
    ),
  );

const runForExit = <A, E, R>(effect: Effect.Effect<A, E, R>, env: Record<string, string> = {}) =>
  Effect.exit(effect).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerCliRuntime,
        TestConsole.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
      ),
    ),
  );

const withTempDir = <A, E, R>(run: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pavra-machine-cli-"))),
    run,
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );

describe("pavra machine", () => {
  it.effect(
    "initializes, shows, invites, links, manages projects, and revokes machines without leaking secrets",
    () =>
      withTempDir((root) =>
        Effect.gen(function* () {
          const coordinatorHome = NodePath.join(root, "coordinator");
          const memberHome = NodePath.join(root, "member");
          const privateDir = NodePath.join(root, "private");
          NodeFS.mkdirSync(privateDir, { mode: 0o700, recursive: true });
          const grantPath = NodePath.join(privateDir, "member-grant.json");
          const relayUrl = "wss://relay.example";

          // Unbound profile returns a clean message on show.
          const unboundExit = yield* runForExit(
            runCli(["machine", "show", "--base-dir", coordinatorHome]),
          );
          expect(Exit.isFailure(unboundExit)).toBe(true);
          if (Exit.isFailure(unboundExit)) {
            const failure = Cause.squash(unboundExit.cause);
            expect(failure).toBeInstanceOf(PavraMachineAdminError);
            expect((failure as PavraMachineAdminError).message).toContain(
              "No Pavra machine binding found",
            );
          }

          // Initialize coordinator via --base-dir.
          const coordInit = yield* runAndCaptureJson(
            runCli([
              "machine",
              "init",
              "--base-dir",
              coordinatorHome,
              "--role",
              "coordinator",
              "--name",
              "Spark",
              "--relay",
              relayUrl,
            ]),
          );
          expect(coordInit.json.name).toBe("Spark");
          expect(coordInit.json.role).toBe("coordinator");
          expect(coordInit.json.linked).toEqual([]);
          expect(coordInit.json.projects).toEqual([]);
          expect(coordInit.json.allowClientPairing).toBeUndefined();

          const coordSecretFile = JSON.parse(
            NodeFS.readFileSync(
              NodePath.join(coordinatorHome, "userdata", "secrets", "pavra-network.json"),
              "utf8",
            ),
          ) as { secretKey: string; registrationKey: string };
          expect(coordInit.raw).not.toContain(coordSecretFile.secretKey);
          expect(coordInit.raw).not.toContain(coordSecretFile.registrationKey);

          // Initialize member via PAVRA_HOME env var and initial project grant.
          const memberInit = yield* runAndCaptureJson(
            runCli([
              "machine",
              "init",
              "--role",
              "member",
              "--name",
              "MacBook",
              "--relay",
              relayUrl,
              "--project",
              "proj-alpha",
            ]),
            { PAVRA_HOME: memberHome },
          );
          expect(memberInit.json.name).toBe("MacBook");
          expect(memberInit.json.role).toBe("member");
          expect(memberInit.json.projects).toEqual(["proj-alpha"]);
          expect(memberInit.json.allowClientPairing).toBe(true);
          expect(memberInit.json.linked).toBe(false);

          // Show via --home alias and PAVRA_HOME env var.
          const shownViaHomeAlias = yield* runAndCaptureJson(
            runCli(["machine", "show", "--home", memberHome]),
          );
          expect(shownViaHomeAlias.json).toEqual(memberInit.json);

          const shownViaEnv = yield* runAndCaptureJson(runCli(["machine", "show"]), {
            PAVRA_HOME: coordinatorHome,
          });
          expect(shownViaEnv.json).toEqual(coordInit.json);

          // Existing identity cannot be overwritten.
          const reinitExit = yield* runForExit(
            runCli([
              "machine",
              "init",
              "--base-dir",
              memberHome,
              "--role",
              "member",
              "--name",
              "MacBook2",
              "--relay",
              relayUrl,
            ]),
          );
          expect(Exit.isFailure(reinitExit)).toBe(true);

          // Invite on member -> writes owner-only grant -> link on coordinator.
          const inviteResult = yield* runAndCaptureJson(
            runCli(["machine", "invite", "--grant", grantPath]),
            { PAVRA_HOME: memberHome },
          );
          expect(inviteResult.json.linked).toBe(true);
          const grantStat = NodeFS.statSync(grantPath);
          expect(grantStat.mode & 0o077).toBe(0);
          const grantPayload = JSON.parse(NodeFS.readFileSync(grantPath, "utf8")) as {
            token: string;
          };
          expect(inviteResult.raw).not.toContain(grantPayload.token);

          const linkResult = yield* runAndCaptureJson(
            runCli(["machine", "link", "--base-dir", coordinatorHome, "--grant", grantPath]),
          );
          expect(linkResult.json.linked).toEqual([{ name: "MacBook", id: memberInit.json.id }]);
          expect(linkResult.raw).not.toContain(grantPayload.token);

          // Update and clear member projects.
          const updatedProjects = yield* runAndCaptureJson(
            runCli(["machine", "projects", "--project", "proj-a", "--project", "proj-b"]),
            { PAVRA_HOME: memberHome },
          );
          expect(updatedProjects.json.projects).toEqual(["proj-a", "proj-b"]);

          const wildcardProjects = yield* runAndCaptureJson(
            runCli(["machine", "projects", "--project", "*"]),
            { PAVRA_HOME: memberHome },
          );
          expect(wildcardProjects.json.projects).toEqual(["*"]);

          const clearedProjects = yield* runAndCaptureJson(runCli(["machine", "projects"]), {
            PAVRA_HOME: memberHome,
          });
          expect(clearedProjects.json.projects).toEqual([]);

          // Coordinator symmetrically accepts projects grants (2-tier direct workers) via sibling
          // `pavra-coordinator-grants.json` while keeping `pavra-network.json` strictly legacy r11-compatible.
          const coordSecretsDir = NodePath.join(coordinatorHome, "userdata", "secrets");
          const coordNetworkFile = NodePath.join(coordSecretsDir, "pavra-network.json");
          const coordGrantsMarkerFile = NodePath.join(
            coordSecretsDir,
            PAVRA_COORDINATOR_GRANTS_FILE,
          );
          const coordProjects = yield* runAndCaptureJson(
            runCli([
              "machine",
              "projects",
              "--base-dir",
              coordinatorHome,
              "--project",
              "proj-coord-b",
              "--project",
              "proj-coord-a",
              "--project",
              "proj-coord-b",
            ]),
          );
          expect(coordProjects.json.projects).toEqual([
            "proj-coord-b",
            "proj-coord-a",
            "proj-coord-b",
          ]);
          const rawCoordNetworkAfterProjects = NodeFS.readFileSync(coordNetworkFile, "utf8");
          expect(() => decodeLegacyR11Network(rawCoordNetworkAfterProjects)).not.toThrow();
          expect("grantsVersion" in JSON.parse(rawCoordNetworkAfterProjects)).toBe(false);
          expect(NodeFS.existsSync(coordGrantsMarkerFile)).toBe(true);
          expect(NodeFS.statSync(coordGrantsMarkerFile).mode & 0o077).toBe(0);
          expect(JSON.parse(NodeFS.readFileSync(coordGrantsMarkerFile, "utf8"))).toEqual({
            version: 2,
            machineId: coordProjects.json.id,
            projects: ["proj-coord-a", "proj-coord-b"],
          });
          expect(
            (yield* Effect.promise(() => readNetwork(NodePath.join(coordinatorHome, "userdata"))))
              ?.projects,
          ).toEqual(["proj-coord-b", "proj-coord-a", "proj-coord-b"]);

          // Simulating a rollback to r11 that edits `pavra-network.json` projects without updating
          // `pavra-coordinator-grants.json` fails closed (`projects: []`) on re-upgrade.
          const tamperedAfterRollback = JSON.parse(NodeFS.readFileSync(coordNetworkFile, "utf8"));
          tamperedAfterRollback.projects = ["proj-coord-a", "proj-coord-b", "proj-tampered"];
          NodeFS.writeFileSync(
            coordNetworkFile,
            `${JSON.stringify(tamperedAfterRollback, null, 2)}\n`,
          );
          const tamperedShown = yield* runAndCaptureJson(
            runCli(["machine", "show", "--base-dir", coordinatorHome]),
          );
          expect(tamperedShown.json.projects).toEqual([]);
          expect(
            (yield* Effect.promise(() => readNetwork(NodePath.join(coordinatorHome, "userdata"))))
              ?.projects,
          ).toEqual([]);

          const coordWildcard = yield* runAndCaptureJson(
            runCli(["machine", "projects", "--base-dir", coordinatorHome, "--project", "*"]),
          );
          expect(coordWildcard.json.projects).toEqual(["*"]);
          expect(JSON.parse(NodeFS.readFileSync(coordGrantsMarkerFile, "utf8"))).toEqual({
            version: 2,
            machineId: coordWildcard.json.id,
            projects: ["*"],
          });
          const coordCleared = yield* runAndCaptureJson(
            runCli(["machine", "projects", "--base-dir", coordinatorHome]),
          );
          expect(coordCleared.json.projects).toEqual([]);
          expect(JSON.parse(NodeFS.readFileSync(coordGrantsMarkerFile, "utf8"))).toEqual({
            version: 2,
            machineId: coordCleared.json.id,
            projects: [],
          });

          // Legacy coordinator files without sibling `pavra-coordinator-grants.json` (or with a
          // mismatched machineId, missing projects list, or mismatched projects) fail closed (`projects: []`).
          const legacyCoordPayload = JSON.parse(NodeFS.readFileSync(coordNetworkFile, "utf8"));
          legacyCoordPayload.projects = ["*"];
          NodeFS.writeFileSync(
            coordNetworkFile,
            `${JSON.stringify(legacyCoordPayload, null, 2)}\n`,
          );
          // Cleared marker (`projects: []`) does NOT authorize `projects: ["*"]` edited under r11.
          const clearedMarkerMismatch = yield* runAndCaptureJson(
            runCli(["machine", "show", "--base-dir", coordinatorHome]),
          );
          expect(clearedMarkerMismatch.json.projects).toEqual([]);

          // Pre-binding marker missing `projects` field also fails closed (`projects: []`).
          NodeFS.writeFileSync(
            coordGrantsMarkerFile,
            JSON.stringify({ version: 2, machineId: coordCleared.json.id }),
            { mode: 0o600 },
          );
          const missingProjectsMarkerShown = yield* runAndCaptureJson(
            runCli(["machine", "show", "--base-dir", coordinatorHome]),
          );
          expect(missingProjectsMarkerShown.json.projects).toEqual([]);
          expect(
            (yield* Effect.promise(() => readNetwork(NodePath.join(coordinatorHome, "userdata"))))
              ?.projects,
          ).toEqual([]);

          NodeFS.unlinkSync(coordGrantsMarkerFile);
          const legacyShown = yield* runAndCaptureJson(
            runCli(["machine", "show", "--base-dir", coordinatorHome]),
          );
          expect(legacyShown.json.projects).toEqual([]);
          expect(
            (yield* Effect.promise(() => readNetwork(NodePath.join(coordinatorHome, "userdata"))))
              ?.projects,
          ).toEqual([]);

          // Marker scoped to a different machineId also fails closed (`projects: []`).
          NodeFS.writeFileSync(
            coordGrantsMarkerFile,
            JSON.stringify({ version: 2, machineId: "0".repeat(64), projects: ["*"] }),
            { mode: 0o600 },
          );
          const mismatchedMarkerShown = yield* runAndCaptureJson(
            runCli(["machine", "show", "--base-dir", coordinatorHome]),
          );
          expect(mismatchedMarkerShown.json.projects).toEqual([]);

          // World-readable marker fails closed on readNetwork.
          NodeFS.chmodSync(coordGrantsMarkerFile, 0o644);
          const insecureMarkerErr = yield* Effect.promise(() =>
            readNetwork(NodePath.join(coordinatorHome, "userdata")).then(
              () => null,
              (err: unknown) => err,
            ),
          );
          expect(insecureMarkerErr).toBeInstanceOf(Error);
          NodeFS.unlinkSync(coordGrantsMarkerFile);

          const reauthorizedCoord = yield* runAndCaptureJson(
            runCli([
              "machine",
              "projects",
              "--base-dir",
              coordinatorHome,
              "--project",
              "proj-reauthorized",
            ]),
          );
          expect(reauthorizedCoord.json.projects).toEqual(["proj-reauthorized"]);
          const rawCoordReauth = NodeFS.readFileSync(coordNetworkFile, "utf8");
          expect(() => decodeLegacyR11Network(rawCoordReauth)).not.toThrow();
          expect("grantsVersion" in JSON.parse(rawCoordReauth)).toBe(false);
          expect(JSON.parse(NodeFS.readFileSync(coordGrantsMarkerFile, "utf8"))).toEqual({
            version: 2,
            machineId: reauthorizedCoord.json.id,
            projects: ["proj-reauthorized"],
          });
          expect(
            (yield* Effect.promise(() => readNetwork(NodePath.join(coordinatorHome, "userdata"))))
              ?.projects,
          ).toEqual(["proj-reauthorized"]);
          yield* runAndCaptureJson(runCli(["machine", "projects", "--base-dir", coordinatorHome]));

          // Coordinator `init --project` writes sibling marker and preserves legacy r11 `pavra-network.json`.
          const initWithProjHome = NodePath.join(root, "coordinator-init-proj");
          const coordInitWithProj = yield* runAndCaptureJson(
            runCli([
              "machine",
              "init",
              "--base-dir",
              initWithProjHome,
              "--role",
              "coordinator",
              "--name",
              "InitProjSpark",
              "--relay",
              "wss://relay.example.com",
              "--project",
              "proj-from-init",
            ]),
          );
          expect(coordInitWithProj.json.projects).toEqual(["proj-from-init"]);
          const initProjSecretsDir = NodePath.join(initWithProjHome, "userdata", "secrets");
          const rawInitProjNetwork = NodeFS.readFileSync(
            NodePath.join(initProjSecretsDir, "pavra-network.json"),
            "utf8",
          );
          expect(() => decodeLegacyR11Network(rawInitProjNetwork)).not.toThrow();
          expect("grantsVersion" in JSON.parse(rawInitProjNetwork)).toBe(false);
          expect(
            JSON.parse(
              NodeFS.readFileSync(
                NodePath.join(initProjSecretsDir, PAVRA_COORDINATOR_GRANTS_FILE),
                "utf8",
              ),
            ),
          ).toEqual({
            version: 2,
            machineId: coordInitWithProj.json.id,
            projects: ["proj-from-init"],
          });

          // Toggle coordinator-brokered client pairing on member (stored in sibling policy file so
          // pavra-network.json stays unchanged and rollback-compatible).
          const memberSecretsDir = NodePath.join(memberHome, "userdata", "secrets");
          const networkBeforePairing = NodeFS.readFileSync(
            NodePath.join(memberSecretsDir, "pavra-network.json"),
            "utf8",
          );
          expect(() => decodeLegacyR11Network(networkBeforePairing)).not.toThrow();
          const policyFilePath = NodePath.join(memberSecretsDir, "pavra-client-pairing.json");

          const pairingOff = yield* runAndCaptureJson(runCli(["machine", "pairing", "off"]), {
            PAVRA_HOME: memberHome,
          });
          expect(pairingOff.json.allowClientPairing).toBe(false);
          expect(
            NodeFS.readFileSync(NodePath.join(memberSecretsDir, "pavra-network.json"), "utf8"),
          ).toBe(networkBeforePairing);
          expect(NodeFS.existsSync(policyFilePath)).toBe(true);
          expect(NodeFS.statSync(policyFilePath).mode & 0o077).toBe(0);

          const shownAfterOff = yield* runAndCaptureJson(
            runCli(["machine", "show", "--base-dir", memberHome]),
          );
          expect(shownAfterOff.json.allowClientPairing).toBe(false);

          const pairingOn = yield* runAndCaptureJson(
            runCli(["machine", "pairing", "on", "--base-dir", memberHome]),
          );
          expect(pairingOn.json.allowClientPairing).toBe(true);
          expect(NodeFS.existsSync(policyFilePath)).toBe(false);

          // Coordinator rejects pairing toggle.
          const coordPairingOff = yield* runForExit(
            runCli(["machine", "pairing", "off", "--base-dir", coordinatorHome]),
          );
          expect(Exit.isFailure(coordPairingOff)).toBe(true);
          const coordPairingOn = yield* runForExit(
            runCli(["machine", "pairing", "on", "--base-dir", coordinatorHome]),
          );
          expect(Exit.isFailure(coordPairingOn)).toBe(true);

          // Member rejects revoke --machine.
          const badMemberRevoke = yield* runForExit(
            runCli([
              "machine",
              "revoke",
              "--base-dir",
              memberHome,
              "--machine",
              memberInit.json.id,
            ]),
          );
          expect(Exit.isFailure(badMemberRevoke)).toBe(true);

          // Revoke on both sides.
          const revokedCoord = yield* runAndCaptureJson(
            runCli([
              "machine",
              "revoke",
              "--base-dir",
              coordinatorHome,
              "--machine",
              memberInit.json.id,
            ]),
          );
          expect(revokedCoord.json.linked).toEqual([]);

          const revokedMember = yield* runAndCaptureJson(
            runCli(["machine", "revoke", "--base-dir", memberHome]),
          );
          expect(revokedMember.json.linked).toBe(false);
        }),
      ),
  );

  it.effect(
    "refuses unmarked foreign profiles and sanitizes schema failures without leaking keys",
    () =>
      withTempDir((root) =>
        Effect.gen(function* () {
          const foreignHome = NodePath.join(root, "foreign");
          NodeFS.mkdirSync(NodePath.join(foreignHome, "userdata"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(foreignHome, "userdata", "settings.json"), "{}\n");

          const foreignExit = yield* runForExit(
            runCli([
              "machine",
              "init",
              "--base-dir",
              foreignHome,
              "--role",
              "coordinator",
              "--name",
              "Bad",
              "--relay",
              "wss://relay.example",
            ]),
          );
          expect(Exit.isFailure(foreignExit)).toBe(true);
          if (Exit.isFailure(foreignExit)) {
            const failure = Cause.squash(foreignExit.cause);
            expect(failure).toBeInstanceOf(PavraMachineAdminError);
            expect((failure as PavraMachineAdminError).message).toBe(
              PAVRA_MACHINE_ADMIN_ERROR_MESSAGE,
            );
          }

          // Corrupted binding containing a secret key must never leak the secret key in error text.
          const corruptHome = NodePath.join(root, "corrupt");
          const secretSentinel = "a".repeat(64);
          NodeFS.mkdirSync(NodePath.join(corruptHome, ".pavra-profile-v1"), {
            recursive: true,
            mode: 0o700,
          });
          const secretsDir = NodePath.join(corruptHome, "userdata", "secrets");
          NodeFS.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
          NodeFS.writeFileSync(
            NodePath.join(secretsDir, "pavra-network.json"),
            JSON.stringify({ version: 1, secretKey: secretSentinel, role: "invalid-role" }),
            { mode: 0o600 },
          );

          const corruptExit = yield* runForExit(
            runCli(["machine", "show", "--base-dir", corruptHome]),
          );
          expect(Exit.isFailure(corruptExit)).toBe(true);
          if (Exit.isFailure(corruptExit)) {
            const pretty = Cause.pretty(corruptExit.cause);
            expect(pretty).not.toContain(secretSentinel);
            const failure = Cause.squash(corruptExit.cause);
            expect(failure).toBeInstanceOf(PavraMachineAdminError);
            expect((failure as PavraMachineAdminError).message).toBe(
              PAVRA_MACHINE_ADMIN_ERROR_MESSAGE,
            );
          }
        }),
      ),
  );
});
