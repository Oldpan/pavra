import { AuthAccessWriteScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type PavraFleetFailure,
  type PavraFleetIssuePairingInput,
  type PavraFleetIssuePairingResult,
  type PavraFleetListResult,
  pavraFleetFailure,
} from "@t3tools/contracts/pavraFleet";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as Persistence from "../platform/persistence.ts";
import type { RpcSession } from "../rpc/session.ts";
import { BearerConnectionProfile, type ConnectionCatalogEntry } from "./catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "./model.ts";
import * as ConnectionOnboarding from "./onboarding.ts";
import * as PavraFleetSync from "./pavraFleetSync.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const SPARK_ENV = EnvironmentId.make("env-spark");
const MAC_ENV = EnvironmentId.make("env-mac");
const LINUX_ENV = EnvironmentId.make("env-linux");
const GPU_ENV = EnvironmentId.make("env-gpu");

const SPARK_ID = "1".repeat(64);
const MAC_ID = "2".repeat(64);
const LINUX_ID = "3".repeat(64);
const GPU_ID = "4".repeat(64);

const SPARK_ORIGIN = `https://${"a".repeat(32)}.${"a".repeat(32)}.72656c6179.pavra.invalid`;
const MAC_ORIGIN = `https://${"b".repeat(32)}.${"b".repeat(32)}.72656c6179.pavra.invalid`;
const LINUX_ORIGIN = `https://${"c".repeat(32)}.${"c".repeat(32)}.72656c6179.pavra.invalid`;
const GPU_ORIGIN = `https://${"d".repeat(32)}.${"d".repeat(32)}.72656c6179.pavra.invalid`;

function makeBearerEntry(
  environmentId: EnvironmentId,
  label: string,
  origin: string,
): ConnectionCatalogEntry {
  const connectionId = `bearer:${environmentId}:${origin}`;
  return {
    target: new BearerConnectionTarget({ environmentId, label, connectionId }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId,
        environmentId,
        label,
        httpBaseUrl: `${origin}/`,
        wsBaseUrl: `${origin.replace(/^https:/, "wss:")}/`,
      }),
    ),
    enabled: true,
  };
}

function makePrimaryEntry(environmentId: EnvironmentId, label: string): ConnectionCatalogEntry {
  return {
    target: new PrimaryConnectionTarget({
      environmentId,
      label,
      httpBaseUrl: "http://127.0.0.1:24873/",
      wsBaseUrl: "ws://127.0.0.1:24873/",
    }),
    profile: Option.none(),
    enabled: true,
  };
}

interface FakeEnvRuntime {
  readonly entry: ConnectionCatalogEntry;
  readonly sessionRef: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession>>;
  readonly stateRef: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>;
}

class FakeUnsupportedRpcError extends Schema.TaggedError<FakeUnsupportedRpcError>()(
  "FakeUnsupportedRpcError",
  { message: Schema.String },
) {}

type FakeFleetListError =
  | PavraFleetFailure
  | EnvironmentAuthorizationError
  | FakeUnsupportedRpcError;

function makeFakeSession(handlers: {
  readonly initialConfig?: Partial<ServerConfig>;
  readonly fleetList: () => Effect.Effect<PavraFleetListResult, FakeFleetListError>;
  readonly fleetIssuePairing?: (
    input: PavraFleetIssuePairingInput,
  ) => Effect.Effect<
    PavraFleetIssuePairingResult,
    PavraFleetFailure | EnvironmentAuthorizationError
  >;
}): RpcSession {
  return {
    ...(handlers.initialConfig !== undefined
      ? { initialConfig: Effect.succeed(handlers.initialConfig as ServerConfig) }
      : {}),
    client: {
      [WS_METHODS.pavraFleetList]: () => handlers.fleetList(),
      [WS_METHODS.pavraFleetIssuePairing]: (input: PavraFleetIssuePairingInput) =>
        handlers.fleetIssuePairing
          ? handlers.fleetIssuePairing(input)
          : Effect.fail(pavraFleetFailure("not_coordinator")),
    },
  } as unknown as RpcSession;
}

const makeHarness = Effect.fn("PavraFleetSyncTest.makeHarness")(function* (options?: {
  readonly initialRemovedIds?: ReadonlyArray<EnvironmentId>;
  readonly onRegisterPairing?: (
    input: ConnectionOnboarding.PairingConnectionInput,
    defaultRegister: () => Effect.Effect<EnvironmentId>,
  ) => Effect.Effect<EnvironmentId, FakeUnsupportedRpcError | ConnectionTransientError>;
}) {
  const entriesRef = yield* SubscriptionRef.make<
    ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
  >(new Map());
  const removedIdsRef = yield* Ref.make<ReadonlyArray<EnvironmentId>>(
    options?.initialRemovedIds ?? [],
  );
  const wakeupsPubSub = yield* PubSub.unbounded<ConnectionWakeups.ConnectionWakeup>();
  const envs = new Map<EnvironmentId, FakeEnvRuntime>();
  const pairingCalls: Array<ConnectionOnboarding.PairingConnectionInput> = [];

  const connectedState: SupervisorConnectionState = {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase: "connected",
  };

  const addEnvironment = Effect.fn("Harness.addEnvironment")(function* (
    entry: ConnectionCatalogEntry,
    session?: RpcSession,
  ) {
    const sessionRef = yield* SubscriptionRef.make(
      session === undefined ? Option.none<RpcSession>() : Option.some(session),
    );
    const stateRef = yield* SubscriptionRef.make(
      session === undefined ? AVAILABLE_CONNECTION_STATE : connectedState,
    );
    envs.set(entry.target.environmentId, { entry, sessionRef, stateRef });
    yield* SubscriptionRef.update(entriesRef, (current) => {
      const next = new Map(current);
      next.set(entry.target.environmentId, entry);
      return next;
    });
    return { sessionRef, stateRef };
  });

  const removeEnvironment = Effect.fn("Harness.removeEnvironment")(function* (
    environmentId: EnvironmentId,
  ) {
    envs.delete(environmentId);
    yield* Ref.update(removedIdsRef, (current) =>
      current.includes(environmentId) ? current : [...current, environmentId],
    );
    yield* SubscriptionRef.update(entriesRef, (current) => {
      const next = new Map(current);
      next.delete(environmentId);
      return next;
    });
  });

  const makeSupervisor = (
    env: FakeEnvRuntime,
  ): EnvironmentSupervisor.EnvironmentSupervisor["Service"] =>
    ({
      target: env.entry.target,
      session: env.sessionRef,
      state: env.stateRef,
    }) as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];

  const registry = {
    entries: entriesRef,
    state: (environmentId: EnvironmentId) => {
      const env = envs.get(environmentId);
      if (env === undefined) {
        return Effect.fail(
          new EnvironmentRegistry.EnvironmentNotRegisteredError({ environmentId }),
        );
      }
      return SubscriptionRef.get(env.stateRef);
    },
    run: <A, E, R>(environmentId: EnvironmentId, effect: Effect.Effect<A, E, R>) => {
      const env = envs.get(environmentId);
      if (env === undefined) {
        return Effect.fail(
          new EnvironmentRegistry.EnvironmentNotRegisteredError({ environmentId }),
        );
      }
      return Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        makeSupervisor(env),
      );
    },
    followStream: <A, E, R>(environmentId: EnvironmentId, stream: Stream.Stream<A, E, R>) => {
      const env = envs.get(environmentId);
      if (env === undefined) return Stream.empty;
      return Stream.provideService(
        stream,
        EnvironmentSupervisor.EnvironmentSupervisor,
        makeSupervisor(env),
      );
    },
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];

  const onboarding = {
    registerPairing: (input: ConnectionOnboarding.PairingConnectionInput) =>
      Effect.gen(function* () {
        pairingCalls.push(input);
        const defaultRegister = () =>
          Effect.gen(function* () {
            const envId = input.expectedEnvironmentId ?? EnvironmentId.make("env-paired");
            const origin = new URL(input.pairingUrl!).origin;
            yield* Ref.update(removedIdsRef, (current) => current.filter((id) => id !== envId));
            yield* addEnvironment(makeBearerEntry(envId, "Auto Paired", origin));
            return envId;
          });
        if (options?.onRegisterPairing) {
          return yield* options.onRegisterPairing(input, defaultRegister);
        }
        return yield* defaultRegister();
      }),
  } as unknown as ConnectionOnboarding.ConnectionOnboarding["Service"];

  const targetStore = Persistence.ConnectionTargetStore.of({
    list: Effect.succeed([]),
    listDisabled: Effect.succeed([]),
    listRemoved: Ref.get(removedIdsRef),
    listPinned: Effect.succeed([]),
    listLastConnectedRoutes: Effect.succeed(new Map()),
  });

  const layer = PavraFleetSync.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry),
        Layer.succeed(ConnectionOnboarding.ConnectionOnboarding, onboarding),
        Layer.succeed(Persistence.ConnectionTargetStore, targetStore),
        ConnectionWakeups.layer({ changes: Stream.fromPubSub(wakeupsPubSub) }),
      ),
    ),
  );

  const emitWakeup = (reason: ConnectionWakeups.ConnectionWakeup) =>
    PubSub.publish(wakeupsPubSub, reason).pipe(Effect.asVoid);

  return {
    layer,
    entriesRef,
    removedIdsRef,
    pairingCalls,
    addEnvironment,
    removeEnvironment,
    emitWakeup,
  };
});

const settle = Effect.gen(function* () {
  for (let i = 0; i < 12; i++) {
    yield* Effect.yieldNow;
  }
});

describe("PavraFleetSync", () => {
  it.effect(
    "silently pairs online fleet members while recognizing local Mac self without minting a token",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const macGate = yield* Deferred.make<void>();
        const issuedFor: Array<string> = [];

        // Even if the local Mac's fleetList resolves slightly after Spark's, single-flight
        // probing ensures Spark waits for Mac's selfMachineId before minting any token.
        yield* harness.addEnvironment(
          makePrimaryEntry(MAC_ENV, "MacBook"),
          makeFakeSession({
            fleetList: () =>
              Deferred.await(macGate).pipe(
                Effect.as({
                  role: "member" as const,
                  selfMachineId: MAC_ID,
                  selfOrigin: MAC_ORIGIN,
                  allowClientPairing: true,
                  members: [],
                }),
              ),
          }),
        );

        yield* harness.addEnvironment(
          makeBearerEntry(SPARK_ENV, "Spark", SPARK_ORIGIN),
          makeFakeSession({
            fleetList: () =>
              Effect.succeed({
                role: "coordinator" as const,
                selfMachineId: SPARK_ID,
                selfOrigin: SPARK_ORIGIN,
                members: [
                  { machineId: MAC_ID, name: "MacBook", origin: MAC_ORIGIN, lastContactAt: null },
                  {
                    machineId: LINUX_ID,
                    name: "LinuxBox",
                    origin: LINUX_ORIGIN,
                    lastContactAt: null,
                  },
                ],
              }),
            fleetIssuePairing: (input) => {
              issuedFor.push(input.machineId);
              return Effect.succeed({
                machineId: input.machineId,
                name: "LinuxBox",
                origin: LINUX_ORIGIN,
                environmentId: LINUX_ENV,
                label: "LinuxBox",
                token: "one-time-linux-token",
                expiresAt: "2026-12-19T00:02:00.000Z",
              });
            },
          }),
        );

        yield* Effect.gen(function* () {
          const sync = yield* PavraFleetSync.PavraFleetSync;
          yield* sync.start;
          yield* settle;
          // While Mac's fleetList is still pending, Spark must not have minted for Mac yet.
          expect(issuedFor).toEqual([]);

          yield* Deferred.succeed(macGate, undefined);
          yield* settle;

          // Only LinuxBox should have been minted and paired; MacBook is recognized as local!
          expect(issuedFor).toEqual([LINUX_ID]);
          expect(harness.pairingCalls).toEqual([
            {
              pairingUrl: `${LINUX_ORIGIN}/#token=one-time-linux-token`,
              expectedEnvironmentId: LINUX_ENV,
            },
          ]);

          const state = yield* SubscriptionRef.get(sync.state);
          const sparkMembers = state.coordinators.get(SPARK_ENV) ?? [];
          expect(sparkMembers.map((m) => [m.machineId, m.status])).toEqual([
            [MAC_ID, "local"],
            [LINUX_ID, "paired"],
          ]);
          expect(PavraFleetSync.nonActivePavraFleetMembers(state)).toEqual([]);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "retries offline members on 60s timer and on wakeup, then pauses retries once online",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        let online = false;
        let issueAttempts = 0;

        yield* harness.addEnvironment(
          makeBearerEntry(SPARK_ENV, "Spark", SPARK_ORIGIN),
          makeFakeSession({
            fleetList: () =>
              Effect.succeed({
                role: "coordinator" as const,
                selfMachineId: SPARK_ID,
                selfOrigin: SPARK_ORIGIN,
                members: [
                  { machineId: GPU_ID, name: "GpuBox", origin: GPU_ORIGIN, lastContactAt: null },
                ],
              }),
            fleetIssuePairing: () => {
              issueAttempts += 1;
              if (!online) {
                return Effect.fail(pavraFleetFailure("unreachable"));
              }
              return Effect.succeed({
                machineId: GPU_ID,
                name: "GpuBox",
                origin: GPU_ORIGIN,
                environmentId: GPU_ENV,
                label: "GpuBox",
                token: "gpu-token",
                expiresAt: "2026-12-19T00:02:00.000Z",
              });
            },
          }),
        );

        yield* Effect.gen(function* () {
          const sync = yield* PavraFleetSync.PavraFleetSync;
          yield* sync.start;
          yield* settle;

          expect(issueAttempts).toBe(1);
          let state = yield* SubscriptionRef.get(sync.state);
          expect(state.coordinators.get(SPARK_ENV)?.[0]?.status).toBe("offline");

          // Before 60s elapses, no extra retry occurs.
          yield* TestClock.adjust("30 seconds");
          yield* settle;
          expect(issueAttempts).toBe(1);

          // At 60s, bounded interval retries once (still offline).
          yield* TestClock.adjust("30 seconds");
          yield* settle;
          expect(issueAttempts).toBe(2);

          // Member comes online and network-changed wakeup fires -> pairs immediately!
          online = true;
          yield* harness.emitWakeup("network-changed");
          yield* settle;
          expect(issueAttempts).toBe(3);

          state = yield* SubscriptionRef.get(sync.state);
          expect(state.coordinators.get(SPARK_ENV)?.[0]?.status).toBe("paired");

          // Once no offline members remain, advancing clock triggers zero extra attempts.
          yield* TestClock.adjust("180 seconds");
          yield* settle;
          expect(issueAttempts).toBe(3);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "marks manually removed fleet members as dismissed and reconnects only on explicit connectMember",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        let issueAttempts = 0;

        yield* harness.addEnvironment(
          makeBearerEntry(SPARK_ENV, "Spark", SPARK_ORIGIN),
          makeFakeSession({
            fleetList: () =>
              Effect.succeed({
                role: "coordinator" as const,
                selfMachineId: SPARK_ID,
                selfOrigin: SPARK_ORIGIN,
                members: [
                  {
                    machineId: LINUX_ID,
                    name: "LinuxBox",
                    origin: LINUX_ORIGIN,
                    lastContactAt: null,
                  },
                ],
              }),
            fleetIssuePairing: () => {
              issueAttempts += 1;
              return Effect.succeed({
                machineId: LINUX_ID,
                name: "LinuxBox",
                origin: LINUX_ORIGIN,
                environmentId: LINUX_ENV,
                label: "LinuxBox",
                token: `linux-token-${issueAttempts}`,
                expiresAt: "2026-12-19T00:02:00.000Z",
              });
            },
          }),
        );

        yield* Effect.gen(function* () {
          const sync = yield* PavraFleetSync.PavraFleetSync;
          yield* sync.start;
          yield* settle;
          expect(issueAttempts).toBe(1);
          expect(
            (yield* SubscriptionRef.get(sync.state)).coordinators.get(SPARK_ENV)?.[0]?.status,
          ).toBe("paired");

          // User manually removes LinuxBox from Environments settings.
          yield* harness.removeEnvironment(LINUX_ENV);
          yield* settle;

          let state = yield* SubscriptionRef.get(sync.state);
          expect(state.coordinators.get(SPARK_ENV)?.[0]?.status).toBe("dismissed");

          // Neither wakeups nor refresh() may fight the user and re-add it.
          yield* harness.emitWakeup("application-active");
          yield* sync.refresh;
          yield* TestClock.adjust("120 seconds");
          yield* settle;
          expect(issueAttempts).toBe(1);
          expect(
            (yield* SubscriptionRef.get(sync.state)).coordinators.get(SPARK_ENV)?.[0]?.status,
          ).toBe("dismissed");

          // Explicit connectMember clears dismissed and re-pairs immediately.
          yield* sync.connectMember(SPARK_ENV, LINUX_ID);
          yield* settle;
          expect(issueAttempts).toBe(2);
          state = yield* SubscriptionRef.get(sync.state);
          expect(state.coordinators.get(SPARK_ENV)?.[0]?.status).toBe("paired");
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "reports disabled and unsupported members without looping, and skips older/unauthorized coordinators gracefully",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        let olderListCalls = 0;
        let unauthListCalls = 0;
        let issueCalls = 0;

        // 1. Older server where pavra.fleetList fails (method not found).
        yield* harness.addEnvironment(
          makeBearerEntry(EnvironmentId.make("env-old"), "LegacyServer", "https://old.example"),
          makeFakeSession({
            fleetList: () => {
              olderListCalls += 1;
              return Effect.fail(
                new FakeUnsupportedRpcError({ message: "Unknown RPC method pavra.fleetList" }),
              );
            },
          }),
        );

        // 2. Unauthorized client (read-only session).
        yield* harness.addEnvironment(
          makeBearerEntry(EnvironmentId.make("env-ro"), "ReadOnlyCoord", "https://ro.example"),
          makeFakeSession({
            fleetList: () => {
              unauthListCalls += 1;
              return Effect.fail(
                new EnvironmentAuthorizationError({
                  message: "Missing access:write",
                  requiredScope: AuthAccessWriteScope,
                  requiredPermission: AuthAccessWriteScope,
                }),
              );
            },
          }),
        );

        // 3. Coordinator with one disabled member and one legacy unsupported member.
        yield* harness.addEnvironment(
          makeBearerEntry(SPARK_ENV, "Spark", SPARK_ORIGIN),
          makeFakeSession({
            fleetList: () =>
              Effect.succeed({
                role: "coordinator" as const,
                selfMachineId: SPARK_ID,
                selfOrigin: SPARK_ORIGIN,
                members: [
                  {
                    machineId: LINUX_ID,
                    name: "DisabledBox",
                    origin: LINUX_ORIGIN,
                    lastContactAt: null,
                  },
                  {
                    machineId: GPU_ID,
                    name: "LegacyMember",
                    origin: GPU_ORIGIN,
                    lastContactAt: null,
                  },
                ],
              }),
            fleetIssuePairing: (input) => {
              issueCalls += 1;
              return Effect.fail(
                pavraFleetFailure(input.machineId === LINUX_ID ? "disabled" : "unsupported"),
              );
            },
          }),
        );

        yield* Effect.gen(function* () {
          const sync = yield* PavraFleetSync.PavraFleetSync;
          yield* sync.start;
          yield* settle;

          expect(olderListCalls).toBe(1);
          expect(unauthListCalls).toBe(1);
          expect(issueCalls).toBe(2);

          const state = yield* SubscriptionRef.get(sync.state);
          expect([...state.coordinators.keys()]).toEqual([SPARK_ENV]);
          expect(state.coordinators.get(SPARK_ENV)?.map((m) => [m.name, m.status])).toEqual([
            ["DisabledBox", "disabled"],
            ["LegacyMember", "unsupported"],
          ]);

          // Disabled & unsupported members do NOT trigger 60s background retry loops.
          yield* TestClock.adjust("180 seconds");
          yield* settle;
          expect(issueCalls).toBe(2);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "skips already-paired environments matching by origin and deduplicates concurrent in-flight pairing",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const issueGate = yield* Deferred.make<void>();
        const issuedFor: Array<string> = [];

        // LinuxBox was already paired manually before sync started.
        yield* harness.addEnvironment(makeBearerEntry(LINUX_ENV, "LinuxBox", LINUX_ORIGIN));

        yield* harness.addEnvironment(
          makeBearerEntry(SPARK_ENV, "Spark", SPARK_ORIGIN),
          makeFakeSession({
            fleetList: () =>
              Effect.succeed({
                role: "coordinator" as const,
                selfMachineId: SPARK_ID,
                selfOrigin: SPARK_ORIGIN,
                members: [
                  {
                    machineId: LINUX_ID,
                    name: "LinuxBox",
                    origin: LINUX_ORIGIN,
                    lastContactAt: null,
                  },
                  { machineId: GPU_ID, name: "GpuBox", origin: GPU_ORIGIN, lastContactAt: null },
                ],
              }),
            fleetIssuePairing: (input) => {
              issuedFor.push(input.machineId);
              return Deferred.await(issueGate).pipe(
                Effect.as({
                  machineId: input.machineId,
                  name: "GpuBox",
                  origin: GPU_ORIGIN,
                  environmentId: GPU_ENV,
                  label: "GpuBox",
                  token: "gpu-token",
                  expiresAt: "2026-12-19T00:02:00.000Z",
                }),
              );
            },
          }),
        );

        yield* Effect.gen(function* () {
          const sync = yield* PavraFleetSync.PavraFleetSync;
          yield* sync.start;
          yield* settle;

          // LinuxBox was matched by origin -> never minted; GpuBox is currently in-flight ("pairing").
          expect(issuedFor).toEqual([GPU_ID]);
          expect(
            (yield* SubscriptionRef.get(sync.state)).coordinators
              .get(SPARK_ENV)
              ?.map((m) => [m.machineId, m.status]),
          ).toEqual([
            [LINUX_ID, "paired"],
            [GPU_ID, "pairing"],
          ]);

          // Triggering refresh + connectMember while GpuBox is already in-flight must NOT mint twice.
          yield* sync.refresh;
          yield* sync.connectMember(SPARK_ENV, GPU_ID);
          yield* settle;
          expect(issuedFor).toEqual([GPU_ID]);

          yield* Deferred.succeed(issueGate, undefined);
          yield* settle;

          expect(harness.pairingCalls).toHaveLength(1);
          expect(
            (yield* SubscriptionRef.get(sync.state)).coordinators
              .get(SPARK_ENV)
              ?.map((m) => [m.machineId, m.status]),
          ).toEqual([
            [LINUX_ID, "paired"],
            [GPU_ID, "paired"],
          ]);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "skips redeeming a minted token if the environment was added concurrently and cleans up when coordinator is removed",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const issueGate = yield* Deferred.make<void>();

        yield* harness.addEnvironment(
          makeBearerEntry(SPARK_ENV, "Spark", SPARK_ORIGIN),
          makeFakeSession({
            fleetList: () =>
              Effect.succeed({
                role: "coordinator" as const,
                selfMachineId: SPARK_ID,
                selfOrigin: SPARK_ORIGIN,
                members: [
                  { machineId: GPU_ID, name: "GpuBox", origin: GPU_ORIGIN, lastContactAt: null },
                ],
              }),
            fleetIssuePairing: () =>
              Deferred.await(issueGate).pipe(
                Effect.as({
                  machineId: GPU_ID,
                  name: "GpuBox",
                  origin: GPU_ORIGIN,
                  environmentId: GPU_ENV,
                  label: "GpuBox",
                  token: "gpu-token",
                  expiresAt: "2026-12-19T00:02:00.000Z",
                }),
              ),
          }),
        );

        yield* Effect.gen(function* () {
          const sync = yield* PavraFleetSync.PavraFleetSync;
          yield* sync.start;
          yield* settle;

          // User manually pairs GpuBox while fleetIssuePairing is still in-flight.
          yield* harness.addEnvironment(makeBearerEntry(GPU_ENV, "GpuBox", GPU_ORIGIN));
          yield* Deferred.succeed(issueGate, undefined);
          yield* settle;

          // registerPairing must NOT be called because GPU_ENV is already registered.
          expect(harness.pairingCalls).toEqual([]);
          expect(
            (yield* SubscriptionRef.get(sync.state)).coordinators.get(SPARK_ENV)?.[0]?.status,
          ).toBe("paired");

          // Removing the coordinator clears its fleet state completely.
          yield* harness.removeEnvironment(SPARK_ENV);
          yield* settle;
          expect((yield* SubscriptionRef.get(sync.state)).coordinators.size).toBe(0);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "gates pavra.fleetList behind advertised ServerConfig.pavraFleet and extracts legacy self identities from ServerConfig",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        let upstreamFleetListCalls = 0;
        let legacyMemberFleetListCalls = 0;
        const issuedFor: Array<string> = [];

        // Upstream T3 server with no `pavraFleet`: never probed.
        yield* harness.addEnvironment(
          makeBearerEntry(GPU_ENV, "UpstreamT3", "https://upstream.example"),
          makeFakeSession({
            initialConfig: {},
            fleetList: () => {
              upstreamFleetListCalls += 1;
              return Effect.fail(new FakeUnsupportedRpcError({ message: "Unknown RPC" }));
            },
          }),
        );

        // Legacy local Mac member (`pavraMemberId`, no `pavraFleet`): never probed, still identified as local.
        yield* harness.addEnvironment(
          makePrimaryEntry(MAC_ENV, "LegacyMac"),
          makeFakeSession({
            initialConfig: { pavraMemberId: MAC_ID },
            fleetList: () => {
              legacyMemberFleetListCalls += 1;
              return Effect.fail(new FakeUnsupportedRpcError({ message: "Unknown RPC" }));
            },
          }),
        );

        // Modern coordinator advertising `pavraFleet: "coordinator"`.
        yield* harness.addEnvironment(
          makeBearerEntry(SPARK_ENV, "Spark", SPARK_ORIGIN),
          makeFakeSession({
            initialConfig: { pavraFleet: "coordinator" },
            fleetList: () =>
              Effect.succeed({
                role: "coordinator" as const,
                selfMachineId: SPARK_ID,
                selfOrigin: SPARK_ORIGIN,
                members: [
                  { machineId: MAC_ID, name: "LegacyMac", origin: MAC_ORIGIN, lastContactAt: null },
                  {
                    machineId: LINUX_ID,
                    name: "LinuxBox",
                    origin: LINUX_ORIGIN,
                    lastContactAt: null,
                  },
                ],
              }),
            fleetIssuePairing: (input) => {
              issuedFor.push(input.machineId);
              return Effect.succeed({
                machineId: input.machineId,
                name: "LinuxBox",
                origin: LINUX_ORIGIN,
                environmentId: LINUX_ENV,
                label: "LinuxBox",
                token: "linux-token",
                expiresAt: "2026-12-19T00:02:00.000Z",
              });
            },
          }),
        );

        yield* Effect.gen(function* () {
          const sync = yield* PavraFleetSync.PavraFleetSync;
          yield* sync.start;
          yield* settle;

          expect(upstreamFleetListCalls).toBe(0);
          expect(legacyMemberFleetListCalls).toBe(0);
          expect(issuedFor).toEqual([LINUX_ID]);
          expect(
            (yield* SubscriptionRef.get(sync.state)).coordinators
              .get(SPARK_ENV)
              ?.map((m) => [m.machineId, m.status]),
          ).toEqual([
            [MAC_ID, "local"],
            [LINUX_ID, "paired"],
          ]);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "persists dismissed removals across full restart using ConnectionTargetStore.listRemoved and skips minting via knownEnvironmentIds",
    () =>
      Effect.gen(function* () {
        // Simulate a restarted client where LINUX_ENV was previously removed on disk,
        // and the coordinator also restarted (so fleetList does not cache LINUX_ENV yet).
        const harness = yield* makeHarness({ initialRemovedIds: [LINUX_ENV] });
        const issueInputs: Array<PavraFleetIssuePairingInput> = [];

        yield* harness.addEnvironment(
          makeBearerEntry(SPARK_ENV, "Spark", SPARK_ORIGIN),
          makeFakeSession({
            initialConfig: { pavraFleet: "coordinator" },
            fleetList: () =>
              Effect.succeed({
                role: "coordinator" as const,
                selfMachineId: SPARK_ID,
                selfOrigin: SPARK_ORIGIN,
                members: [
                  {
                    machineId: LINUX_ID,
                    name: "LinuxBox",
                    origin: LINUX_ORIGIN,
                    lastContactAt: null,
                  },
                ],
              }),
            fleetIssuePairing: (input) => {
              issueInputs.push(input);
              if (input.knownEnvironmentIds?.includes(LINUX_ENV)) {
                // Coordinator resolved environmentId via describeFleetMember without minting a token.
                return Effect.succeed({
                  machineId: LINUX_ID,
                  name: "LinuxBox",
                  origin: LINUX_ORIGIN,
                  environmentId: LINUX_ENV,
                  label: "LinuxBox",
                });
              }
              return Effect.succeed({
                machineId: LINUX_ID,
                name: "LinuxBox",
                origin: LINUX_ORIGIN,
                environmentId: LINUX_ENV,
                label: "LinuxBox",
                token: "linux-reconnect-token",
                expiresAt: "2026-12-19T00:02:00.000Z",
              });
            },
          }),
        );

        yield* Effect.gen(function* () {
          const sync = yield* PavraFleetSync.PavraFleetSync;
          yield* sync.start;
          yield* settle;

          // Sent knownEnvironmentIds including LINUX_ENV -> coordinator returned no token -> marked dismissed!
          expect(issueInputs).toHaveLength(1);
          expect(issueInputs[0]?.knownEnvironmentIds).toContain(LINUX_ENV);
          expect(harness.pairingCalls).toEqual([]);
          expect(
            (yield* SubscriptionRef.get(sync.state)).coordinators.get(SPARK_ENV)?.[0]?.status,
          ).toBe("dismissed");

          // Explicit refresh keeps dismissed member dismissed.
          yield* sync.refresh;
          yield* settle;
          expect(issueInputs).toHaveLength(1);
          expect(harness.pairingCalls).toEqual([]);

          // Explicit connectMember omits LINUX_ENV from knownEnvironmentIds so coordinator mints a token.
          yield* sync.connectMember(SPARK_ENV, LINUX_ID);
          yield* settle;
          expect(issueInputs).toHaveLength(2);
          expect(issueInputs[1]?.knownEnvironmentIds ?? []).not.toContain(LINUX_ENV);
          expect(harness.pairingCalls).toHaveLength(1);
          expect(
            (yield* SubscriptionRef.get(sync.state)).coordinators.get(SPARK_ENV)?.[0]?.status,
          ).toBe("paired");
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "uses exponential backoff for offline members, avoids focus retries right after mint-then-redeem failure, refuses mismatched replies, and retries unsupported/disabled on explicit refresh",
    () =>
      Effect.gen(function* () {
        let mintAttempts = 0;
        let redeemSucceeds = false;
        const harness = yield* makeHarness({
          onRegisterPairing: (_input, defaultRegister) =>
            redeemSucceeds
              ? defaultRegister()
              : Effect.fail(
                  new ConnectionTransientError({
                    reason: "transport",
                    detail: "relay timeout",
                    hop: "server",
                    via: "direct",
                  }),
                ),
        });

        let gpuState: "mismatched" | "unsupported" | "ready" = "mismatched";
        let gpuAttempts = 0;

        yield* harness.addEnvironment(
          makeBearerEntry(SPARK_ENV, "Spark", SPARK_ORIGIN),
          makeFakeSession({
            initialConfig: { pavraFleet: "coordinator" },
            fleetList: () =>
              Effect.succeed({
                role: "coordinator" as const,
                selfMachineId: SPARK_ID,
                selfOrigin: SPARK_ORIGIN,
                members: [
                  {
                    machineId: LINUX_ID,
                    name: "LinuxBox",
                    origin: LINUX_ORIGIN,
                    lastContactAt: null,
                  },
                  {
                    machineId: GPU_ID,
                    name: "GpuBox",
                    origin: GPU_ORIGIN,
                    lastContactAt: null,
                  },
                ],
              }),
            fleetIssuePairing: (input) => {
              if (input.machineId === LINUX_ID) {
                mintAttempts += 1;
                return Effect.succeed({
                  machineId: LINUX_ID,
                  name: "LinuxBox",
                  origin: LINUX_ORIGIN,
                  environmentId: LINUX_ENV,
                  label: "LinuxBox",
                  token: `linux-tok-${mintAttempts}`,
                  expiresAt: "2026-12-19T00:02:00.000Z",
                });
              }
              gpuAttempts += 1;
              if (gpuState === "mismatched") {
                return Effect.succeed({
                  machineId: GPU_ID,
                  name: "GpuBox",
                  origin: "https://wrong.example",
                  environmentId: GPU_ENV,
                  label: "GpuBox",
                  token: "bad-origin-token",
                  expiresAt: "2026-12-19T00:02:00.000Z",
                });
              }
              if (gpuState === "unsupported") {
                return Effect.fail(pavraFleetFailure("unsupported"));
              }
              return Effect.succeed({
                machineId: GPU_ID,
                name: "GpuBox",
                origin: GPU_ORIGIN,
                environmentId: GPU_ENV,
                label: "GpuBox",
                token: "gpu-ok",
                expiresAt: "2026-12-19T00:02:00.000Z",
              });
            },
          }),
        );

        yield* Effect.gen(function* () {
          const sync = yield* PavraFleetSync.PavraFleetSync;
          yield* sync.start;
          yield* settle;

          // LinuxBox minted & failed redeem (transient -> offline); GpuBox had mismatched origin -> error (never redeemed!).
          expect(mintAttempts).toBe(1);
          expect(gpuAttempts).toBe(1);
          expect(harness.pairingCalls.map((c) => c.expectedEnvironmentId)).toEqual([LINUX_ENV]);
          expect(
            (yield* SubscriptionRef.get(sync.state)).coordinators
              .get(SPARK_ENV)
              ?.map((m) => [m.machineId, m.status]),
          ).toEqual([
            [LINUX_ID, "offline"],
            [GPU_ID, "error"],
          ]);

          // Window focus right after mint-then-redeem failure must NOT re-mint immediately.
          yield* harness.emitWakeup("application-focused");
          yield* settle;
          expect(mintAttempts).toBe(1);

          // 1st backoff = 60s -> fires at 60s.
          yield* TestClock.adjust("60 seconds");
          yield* settle;
          expect(mintAttempts).toBe(2);

          // 2nd backoff = 120s -> does NOT fire after another 60s!
          yield* TestClock.adjust("60 seconds");
          yield* settle;
          expect(mintAttempts).toBe(2);

          // Fires once the full 120s second backoff elapses.
          redeemSucceeds = true;
          yield* TestClock.adjust("60 seconds");
          yield* settle;
          expect(mintAttempts).toBe(3);

          // Now verify explicit refresh retries unsupported -> recovers after member upgrade.
          gpuState = "unsupported";
          yield* sync.refresh;
          yield* settle;
          expect(
            (yield* SubscriptionRef.get(sync.state)).coordinators
              .get(SPARK_ENV)
              ?.find((m) => m.machineId === GPU_ID)?.status,
          ).toBe("unsupported");

          gpuState = "ready";
          yield* sync.refresh;
          yield* settle;
          expect(
            (yield* SubscriptionRef.get(sync.state)).coordinators
              .get(SPARK_ENV)
              ?.map((m) => [m.machineId, m.status]),
          ).toEqual([
            [LINUX_ID, "paired"],
            [GPU_ID, "paired"],
          ]);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped),
  );
});
