import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PavraFleetFailure,
  type PavraFleetListResult,
  type PavraFleetMachine,
} from "@t3tools/contracts/pavraFleet";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { setPairingTokenOnUrl } from "@t3tools/shared/remote";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Persistence from "../platform/persistence.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as ConnectionOnboarding from "./onboarding.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { connectionRouteKind, connectionRoutes, routeHttpBaseUrl } from "./routes.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const OFFLINE_BACKOFF_MS = [60_000, 120_000, 300_000, 900_000, 1_800_000] as const;
const MIN_RETRY_DELAY_MS = 1_000;
const PRIMARY_SETTLE_TIMEOUT = Duration.seconds(10);
const FLEET_RPC_TIMEOUT = Duration.seconds(25);
const MAX_KNOWN_ENVIRONMENT_IDS = 256;

export type PavraFleetMemberStatus =
  | "pairing"
  | "paired"
  | "local"
  | "offline"
  | "disabled"
  | "unsupported"
  | "dismissed"
  | "error";

export interface PavraFleetMemberState {
  readonly coordinatorEnvironmentId: EnvironmentId;
  readonly coordinatorLabel: string;
  readonly machineId: string;
  readonly name: string;
  readonly origin: string;
  readonly status: PavraFleetMemberStatus;
  readonly environmentId?: EnvironmentId | undefined;
  readonly lastAttemptAt?: string | undefined;
}

export interface PavraFleetSyncState {
  readonly coordinators: ReadonlyMap<EnvironmentId, ReadonlyArray<PavraFleetMemberState>>;
  readonly refreshing: boolean;
}

export const EMPTY_PAVRA_FLEET_SYNC_STATE: PavraFleetSyncState = {
  coordinators: new Map(),
  refreshing: false,
};

const NON_ACTIVE_STATUSES: ReadonlySet<PavraFleetMemberStatus> = new Set([
  "pairing",
  "offline",
  "disabled",
  "unsupported",
  "dismissed",
  "error",
]);

export function isNonActivePavraFleetStatus(status: PavraFleetMemberStatus): boolean {
  return NON_ACTIVE_STATUSES.has(status);
}

export function nonActivePavraFleetMembers(
  state: PavraFleetSyncState,
): ReadonlyArray<PavraFleetMemberState> {
  const result: Array<PavraFleetMemberState> = [];
  for (const members of state.coordinators.values()) {
    for (const member of members) {
      if (isNonActivePavraFleetStatus(member.status)) {
        result.push(member);
      }
    }
  }
  return [...result].sort((left, right) => {
    const byName = left.name.localeCompare(right.name);
    if (byName !== 0) return byName;
    return left.coordinatorLabel.localeCompare(right.coordinatorLabel);
  });
}

export function normalizeFleetOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return null;
  }
}

export function buildPavraPairingUrl(origin: string, token: string): string {
  return setPairingTokenOnUrl(new URL(origin), token).toString();
}

const isPavraFleetFailure = Schema.is(PavraFleetFailure);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);

function isLocalEntry(entry: ConnectionCatalogEntry): boolean {
  if (entry.target._tag === "PrimaryConnectionTarget") return true;
  return connectionRoutes(entry).some((route) => connectionRouteKind(route) === "loopback");
}

function entryOrigins(entry: ConnectionCatalogEntry): ReadonlySet<string> {
  const origins = new Set<string>();
  for (const route of connectionRoutes(entry)) {
    const normalized = normalizeFleetOrigin(routeHttpBaseUrl(route));
    if (normalized !== null) origins.add(normalized);
  }
  return origins;
}

function memberKey(coordinatorEnvironmentId: EnvironmentId, machineId: string): string {
  return `${coordinatorEnvironmentId}:${machineId}`;
}

function offlineBackoffDelayMs(consecutiveFailures: number): number {
  const index = Math.max(0, Math.min(consecutiveFailures - 1, OFFLINE_BACKOFF_MS.length - 1));
  return OFFLINE_BACKOFF_MS[index]!;
}

function sameFleetMemberState(left: PavraFleetMemberState, right: PavraFleetMemberState): boolean {
  return (
    left.coordinatorEnvironmentId === right.coordinatorEnvironmentId &&
    left.coordinatorLabel === right.coordinatorLabel &&
    left.machineId === right.machineId &&
    left.name === right.name &&
    left.origin === right.origin &&
    left.status === right.status &&
    left.environmentId === right.environmentId &&
    left.lastAttemptAt === right.lastAttemptAt
  );
}

function sameFleetSyncState(left: PavraFleetSyncState, right: PavraFleetSyncState): boolean {
  if (left.refreshing !== right.refreshing) return false;
  if (left.coordinators.size !== right.coordinators.size) return false;
  for (const [coordinatorId, leftMembers] of left.coordinators) {
    const rightMembers = right.coordinators.get(coordinatorId);
    if (rightMembers === undefined || rightMembers.length !== leftMembers.length) return false;
    for (let i = 0; i < leftMembers.length; i += 1) {
      if (!sameFleetMemberState(leftMembers[i]!, rightMembers[i]!)) return false;
    }
  }
  return true;
}

function mapFleetFailureToStatus(failure: PavraFleetFailure): PavraFleetMemberStatus {
  switch (failure.code) {
    case "unreachable":
      return "offline";
    case "disabled":
      return "disabled";
    case "unsupported":
      return "unsupported";
    case "rate_limited":
    case "denied":
    case "not_coordinator":
    case "unknown_machine":
    case "unavailable":
      return "error";
  }
}

function mapOnboardingErrorToStatus(error: unknown): PavraFleetMemberStatus {
  if (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "ConnectionTransientError"
  ) {
    return "offline";
  }
  return "error";
}

function resolveClientLabel(
  presentation: Option.Option<ClientCapabilities.ClientPresentation["Service"]>,
): string | undefined {
  if (Option.isNone(presentation)) return undefined;
  const meta = presentation.value.metadata;
  return meta.label ?? meta.deviceModel ?? meta.os;
}

function selfIdentityFromServerConfig(config: ServerConfig): SelfIdentity | null {
  const machineId =
    config.pavraHost?.id ?? config.pavraNode?.id ?? config.pavraMachine?.id ?? config.pavraMemberId;
  const origin = normalizeFleetOrigin(
    config.pavraHost?.relayOrigin ??
      config.pavraNode?.relayOrigin ??
      config.pavraMachine?.relayOrigin,
  );
  if (machineId === undefined && origin === null) return null;
  return { machineId, origin };
}

export class PavraFleetSync extends Context.Service<
  PavraFleetSync,
  {
    readonly state: SubscriptionRef.SubscriptionRef<PavraFleetSyncState>;
    readonly start: Effect.Effect<void>;
    readonly refresh: Effect.Effect<void>;
    readonly connectMember: (
      coordinatorEnvironmentId: EnvironmentId,
      machineId: string,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/connection/pavraFleetSync") {}

interface SelfIdentity {
  readonly machineId: string | undefined;
  readonly origin: string | null;
}

interface CoordinatorReport {
  readonly label: string;
  readonly members: ReadonlyArray<PavraFleetMachine>;
}

interface MemberRecord {
  readonly status: PavraFleetMemberStatus;
  readonly environmentId?: EnvironmentId | undefined;
  readonly lastAttemptAt?: string | undefined;
  readonly consecutiveOfflineFailures: number;
  readonly nextRetryAtMs?: number | undefined;
  readonly lastFailureAfterMint: boolean;
}

const make = Effect.gen(function* () {
  const serviceScope = yield* Scope.Scope;
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const onboarding = yield* ConnectionOnboarding.ConnectionOnboarding;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const presentation = yield* Effect.serviceOption(ClientCapabilities.ClientPresentation);
  const targetStore = yield* Effect.serviceOption(Persistence.ConnectionTargetStore);
  const clientLabel = resolveClientLabel(presentation);

  const stateRef = yield* SubscriptionRef.make<PavraFleetSyncState>(EMPTY_PAVRA_FLEET_SYNC_STATE);

  // Per-environment self identities discovered via `initialConfig` or `pavra.fleetList`.
  const selfIdentities = new Map<EnvironmentId, SelfIdentity>();
  // Latest coordinator fleet member reports by coordinator environmentId.
  const coordinatorReports = new Map<EnvironmentId, CoordinatorReport>();
  // Remembered status/metadata/backoff per (coordinatorId, machineId).
  const memberStatuses = new Map<string, MemberRecord>();
  // All EnvironmentIds ever observed matching a fleet member, used to detect manual removal.
  const knownFleetEnvIds = new Map<string, Set<EnvironmentId>>();
  // User-removed fleet members in this session; persisted across restarts via `ConnectionTargetStore.listRemoved`.
  const dismissedMembers = new Set<string>();
  // Latest snapshot of persisted removed EnvironmentIds from ConnectionTargetStore.listRemoved.
  let persistedRemovedIds = new Set<EnvironmentId>();
  // Concurrency guard preventing duplicate simultaneous pairing attempts for the same member.
  const inFlightPairings = new Set<string>();
  // Single-flight probe tracker per RpcSession so concurrent scans await an in-flight probe
  // (guaranteeing selfMachineId is populated before pairing runs) without repeating unsupported calls.
  const sessionProbes = new WeakMap<RpcSession, Deferred.Deferred<void>>();
  // Per-environment session watcher fibers.
  const envWatchers = new Map<EnvironmentId, Fiber.Fiber<void, never>>();

  let prevEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry> = new Map();
  let retryFiber: Fiber.Fiber<void, never> | null = null;
  let retryScheduledForMs: number | null = null;
  let started = false;
  let refreshingCount = 0;

  const reloadPersistedRemovedIds = Effect.fnUntraced(function* (): Effect.fn.Return<void> {
    if (Option.isNone(targetStore)) return;
    const removed = yield* targetStore.value.listRemoved.pipe(Effect.orElseSucceed(() => []));
    persistedRemovedIds = new Set(removed);
  });

  const rememberFleetEnvId = (key: string, environmentId: EnvironmentId) => {
    let set = knownFleetEnvIds.get(key);
    if (set === undefined) {
      set = new Set();
      knownFleetEnvIds.set(key, set);
    }
    set.add(environmentId);
  };

  const clearCoordinatorState = (coordinatorEnvironmentId: EnvironmentId) => {
    coordinatorReports.delete(coordinatorEnvironmentId);
    const prefix = `${coordinatorEnvironmentId}:`;
    for (const key of memberStatuses.keys()) {
      if (key.startsWith(prefix)) memberStatuses.delete(key);
    }
    for (const key of knownFleetEnvIds.keys()) {
      if (key.startsWith(prefix)) knownFleetEnvIds.delete(key);
    }
    for (const key of dismissedMembers) {
      if (key.startsWith(prefix)) dismissedMembers.delete(key);
    }
  };

  const isMemberDismissed = (
    key: string,
    member: PavraFleetMachine,
    cachedEnvId: EnvironmentId | undefined,
  ): boolean => {
    if (dismissedMembers.has(key)) return true;
    if (member.environmentId !== undefined && persistedRemovedIds.has(member.environmentId)) {
      return true;
    }
    if (cachedEnvId !== undefined && persistedRemovedIds.has(cachedEnvId)) {
      return true;
    }
    const known = knownFleetEnvIds.get(key);
    if (known !== undefined) {
      for (const id of known) {
        if (persistedRemovedIds.has(id)) return true;
      }
    }
    return false;
  };

  const matchMemberInEntries = (
    member: PavraFleetMachine,
    cachedEnvId: EnvironmentId | undefined,
    entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
  ): { readonly status: "local" | "paired"; readonly environmentId: EnvironmentId } | null => {
    const normalizedOrigin = normalizeFleetOrigin(member.origin);

    // 1. Check self-identities reported by ALL connected environments first (catches local Mac
    //    member even when its local route is loopback rather than `.pavra.invalid`).
    for (const [envId, identity] of selfIdentities) {
      const entry = entries.get(envId);
      if (entry === undefined) continue;
      const matchesMachine =
        identity.machineId !== undefined && identity.machineId === member.machineId;
      const matchesOrigin =
        normalizedOrigin !== null &&
        identity.origin !== null &&
        identity.origin === normalizedOrigin;
      if (matchesMachine || matchesOrigin) {
        return { status: isLocalEntry(entry) ? "local" : "paired", environmentId: envId };
      }
    }

    // 2. Check explicit environmentId (from coordinator cache or earlier issuance).
    const candidateEnvId = member.environmentId ?? cachedEnvId;
    if (candidateEnvId !== undefined) {
      const entry = entries.get(candidateEnvId);
      if (entry !== undefined) {
        return {
          status: isLocalEntry(entry) ? "local" : "paired",
          environmentId: candidateEnvId,
        };
      }
    }

    // 3. Check normalized origin against every route of every registered environment.
    if (normalizedOrigin !== null) {
      for (const [envId, entry] of entries) {
        if (entryOrigins(entry).has(normalizedOrigin)) {
          return { status: isLocalEntry(entry) ? "local" : "paired", environmentId: envId };
        }
      }
    }

    return null;
  };

  const nextOfflineRetryAtMs = (
    currentState: PavraFleetSyncState,
    nowMs: number,
  ): number | null => {
    let earliest: number | null = null;
    for (const members of currentState.coordinators.values()) {
      for (const member of members) {
        if (member.status !== "offline") continue;
        const key = memberKey(member.coordinatorEnvironmentId, member.machineId);
        const record = memberStatuses.get(key);
        const dueAt = record?.nextRetryAtMs ?? nowMs + OFFLINE_BACKOFF_MS[0];
        if (earliest === null || dueAt < earliest) {
          earliest = dueAt;
        }
      }
    }
    return earliest;
  };

  const syncOfflineRetryLoop = Effect.fnUntraced(function* (
    currentState: PavraFleetSyncState,
  ): Effect.fn.Return<void> {
    const nowMs = yield* Clock.currentTimeMillis;
    const dueAt = nextOfflineRetryAtMs(currentState, nowMs);
    if (dueAt === null) {
      if (retryFiber !== null) {
        const active = retryFiber;
        retryFiber = null;
        retryScheduledForMs = null;
        yield* Fiber.interrupt(active);
      }
      return;
    }

    if (retryFiber !== null && retryScheduledForMs !== null && retryScheduledForMs <= dueAt) {
      return;
    }

    if (retryFiber !== null) {
      const active = retryFiber;
      retryFiber = null;
      retryScheduledForMs = null;
      yield* Fiber.interrupt(active);
    }

    const delayMs = Math.max(MIN_RETRY_DELAY_MS, dueAt - nowMs);
    retryScheduledForMs = dueAt;
    let scheduled: Fiber.Fiber<void, never> | null = null;
    scheduled = yield* Effect.gen(function* () {
      yield* Effect.sleep(Duration.millis(delayMs));
      if (retryFiber === scheduled) {
        retryFiber = null;
        retryScheduledForMs = null;
      }
      const latest = yield* SubscriptionRef.get(stateRef);
      const latestNow = yield* Clock.currentTimeMillis;
      if (nextOfflineRetryAtMs(latest, latestNow) === null) return;
      // Run the retry in serviceScope so state transitions during pairing never self-interrupt.
      yield* retryOfflineMembers().pipe(Effect.forkIn(serviceScope));
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (retryFiber === scheduled) {
            retryFiber = null;
            retryScheduledForMs = null;
          }
        }),
      ),
      Effect.forkIn(serviceScope),
    );
    retryFiber = scheduled;
  });

  const publishState = Effect.fnUntraced(function* (): Effect.fn.Return<void> {
    const entries = yield* SubscriptionRef.get(registry.entries);
    const coordinators = new Map<EnvironmentId, ReadonlyArray<PavraFleetMemberState>>();

    for (const [coordinatorId, report] of coordinatorReports) {
      const coordinatorEntry = entries.get(coordinatorId);
      if (coordinatorEntry === undefined) continue;
      const coordinatorLabel = coordinatorEntry.target.label || report.label;
      const memberStates: Array<PavraFleetMemberState> = [];

      for (const member of report.members) {
        const key = memberKey(coordinatorId, member.machineId);
        const stored = memberStatuses.get(key);
        const matched = matchMemberInEntries(member, stored?.environmentId, entries);

        if (matched !== null) {
          rememberFleetEnvId(key, matched.environmentId);
          dismissedMembers.delete(key);
          persistedRemovedIds.delete(matched.environmentId);
          memberStatuses.set(key, {
            status: matched.status,
            environmentId: matched.environmentId,
            consecutiveOfflineFailures: 0,
            lastFailureAfterMint: false,
            ...(stored?.lastAttemptAt !== undefined ? { lastAttemptAt: stored.lastAttemptAt } : {}),
          });
          memberStates.push({
            coordinatorEnvironmentId: coordinatorId,
            coordinatorLabel,
            machineId: member.machineId,
            name: member.name,
            origin: member.origin,
            status: matched.status,
            environmentId: matched.environmentId,
            ...(stored?.lastAttemptAt !== undefined ? { lastAttemptAt: stored.lastAttemptAt } : {}),
          });
          continue;
        }

        const dismissed = isMemberDismissed(key, member, stored?.environmentId);
        const resolvedStatus: PavraFleetMemberStatus = inFlightPairings.has(key)
          ? "pairing"
          : dismissed
            ? "dismissed"
            : stored === undefined
              ? "pairing"
              : stored.status === "local" || stored.status === "paired"
                ? "offline"
                : stored.status;

        const envId = member.environmentId ?? stored?.environmentId;
        memberStates.push({
          coordinatorEnvironmentId: coordinatorId,
          coordinatorLabel,
          machineId: member.machineId,
          name: member.name,
          origin: member.origin,
          status: resolvedStatus,
          ...(envId !== undefined ? { environmentId: envId } : {}),
          ...(stored?.lastAttemptAt !== undefined ? { lastAttemptAt: stored.lastAttemptAt } : {}),
        });
      }

      coordinators.set(coordinatorId, memberStates);
    }

    const nextState: PavraFleetSyncState = {
      coordinators,
      refreshing: refreshingCount > 0,
    };
    const prevState = yield* SubscriptionRef.get(stateRef);
    if (!sameFleetSyncState(prevState, nextState)) {
      yield* SubscriptionRef.set(stateRef, nextState);
    }
    yield* syncOfflineRetryLoop(nextState);
  });

  const getCurrentSession = (environmentId: EnvironmentId) =>
    registry
      .run(
        environmentId,
        EnvironmentSupervisor.EnvironmentSupervisor.pipe(
          Effect.flatMap((supervisor) => SubscriptionRef.get(supervisor.session)),
        ),
      )
      .pipe(
        Effect.catchTags({
          EnvironmentNotRegisteredError: () => Effect.succeed(Option.none<RpcSession>()),
        }),
      );

  const probeEnvironmentFleetList = Effect.fn("PavraFleetSync.probeEnvironment")(function* (
    environmentId: EnvironmentId,
    session: RpcSession,
    options?: { readonly force?: boolean },
  ) {
    if (options?.force !== true) {
      const existing = sessionProbes.get(session);
      if (existing !== undefined) {
        yield* Deferred.await(existing);
        return;
      }
    }
    const done = yield* Deferred.make<void>();
    sessionProbes.set(session, done);

    yield* Effect.gen(function* () {
      // Check advertised ServerConfig capabilities first so we never send `pavra.fleetList` to
      // upstream T3 servers, older Pavra servers, or sessions lacking fleet permissions.
      if (session.initialConfig !== undefined) {
        const configExit = yield* session.initialConfig.pipe(
          Effect.timeoutOption(FLEET_RPC_TIMEOUT),
          Effect.exit,
        );
        if (Exit.isFailure(configExit) || Option.isNone(configExit.value)) {
          return;
        }
        const config = configExit.value.value;
        const selfFromConfig = selfIdentityFromServerConfig(config);
        if (selfFromConfig !== null) {
          selfIdentities.set(environmentId, selfFromConfig);
        }
        if (config.pavraFleet === undefined) {
          if (coordinatorReports.has(environmentId)) {
            clearCoordinatorState(environmentId);
          }
          return;
        }
      }

      const exit = yield* session.client[WS_METHODS.pavraFleetList]({}).pipe(
        Effect.timeoutOption(FLEET_RPC_TIMEOUT),
        Effect.exit,
      );

      if (Exit.isFailure(exit)) {
        // Older server (unknown RPC), unauthorized client (read-only/family), or dropped socket:
        // skip silently without polluting UI state or tight-looping.
        return;
      }
      if (Option.isNone(exit.value)) {
        return;
      }

      const result: PavraFleetListResult = exit.value.value;
      const entries = yield* SubscriptionRef.get(registry.entries);
      const entry = entries.get(environmentId);
      if (entry === undefined) return;

      if (result.selfMachineId !== undefined || result.selfOrigin !== undefined) {
        selfIdentities.set(environmentId, {
          machineId: result.selfMachineId,
          origin: normalizeFleetOrigin(result.selfOrigin),
        });
      } else {
        selfIdentities.delete(environmentId);
      }

      if (result.role === "coordinator") {
        coordinatorReports.set(environmentId, {
          label: entry.target.label,
          members: result.members,
        });
        // Prune stale member state for machines no longer bound to this coordinator.
        const currentIds = new Set(result.members.map((member) => member.machineId));
        const prefix = `${environmentId}:`;
        for (const key of memberStatuses.keys()) {
          if (key.startsWith(prefix) && !currentIds.has(key.slice(prefix.length))) {
            memberStatuses.delete(key);
            dismissedMembers.delete(key);
            knownFleetEnvIds.delete(key);
          }
        }
        for (const member of result.members) {
          if (member.environmentId !== undefined) {
            rememberFleetEnvId(memberKey(environmentId, member.machineId), member.environmentId);
          }
        }
      } else if (coordinatorReports.has(environmentId)) {
        clearCoordinatorState(environmentId);
      }
    }).pipe(Effect.ensuring(Deferred.succeed(done, undefined).pipe(Effect.asVoid)));
  });

  /**
   * Wait briefly for any enabled PrimaryConnectionTarget (e.g. local Mac daemon) that is still
   * establishing its initial socket so its selfMachineId is collected before auto-pairing runs.
   */
  const awaitPendingLocalIdentities = Effect.fn("PavraFleetSync.awaitPendingLocalIdentities")(
    function* () {
      const entries = yield* SubscriptionRef.get(registry.entries);
      const pendingLocals: Array<EnvironmentId> = [];
      for (const [envId, entry] of entries) {
        if (!entry.enabled || !isLocalEntry(entry)) continue;
        if (selfIdentities.has(envId)) continue;
        const connState = yield* registry
          .state(envId)
          .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.undefined }));
        if (
          connState !== undefined &&
          (connState.phase === "connecting" ||
            connState.phase === "available" ||
            connState.phase === "connected")
        ) {
          pendingLocals.push(envId);
        }
      }
      if (pendingLocals.length === 0) return;

      yield* Effect.forEach(
        pendingLocals,
        (envId) =>
          Effect.gen(function* () {
            const current = yield* getCurrentSession(envId);
            if (Option.isSome(current)) {
              yield* probeEnvironmentFleetList(envId, current.value);
              return;
            }
            const waited = yield* registry
              .followStream(
                envId,
                Stream.unwrap(
                  EnvironmentSupervisor.EnvironmentSupervisor.pipe(
                    Effect.map((supervisor) =>
                      Stream.merge(
                        SubscriptionRef.changes(supervisor.session).pipe(
                          Stream.map((session) => ({ _tag: "session" as const, session })),
                        ),
                        SubscriptionRef.changes(supervisor.state).pipe(
                          Stream.map((state) => ({ _tag: "state" as const, state })),
                        ),
                      ),
                    ),
                  ),
                ),
              )
              .pipe(
                Stream.filter(
                  (event) =>
                    (event._tag === "session" && Option.isSome(event.session)) ||
                    (event._tag === "state" &&
                      event.state.phase !== "connecting" &&
                      event.state.phase !== "available" &&
                      event.state.phase !== "connected"),
                ),
                Stream.runHead,
                Effect.timeoutOption(PRIMARY_SETTLE_TIMEOUT),
              );
            if (
              Option.isSome(waited) &&
              Option.isSome(waited.value) &&
              waited.value.value._tag === "session" &&
              Option.isSome(waited.value.value.session)
            ) {
              yield* probeEnvironmentFleetList(envId, waited.value.value.session.value);
            }
          }),
        { concurrency: "unbounded", discard: true },
      );
    },
  );

  const recordOfflineFailure = Effect.fnUntraced(function* (
    key: string,
    prev: MemberRecord | undefined,
    options: {
      readonly environmentId?: EnvironmentId | undefined;
      readonly attemptAt: string;
      readonly afterMint: boolean;
    },
  ) {
    const failures = (prev?.consecutiveOfflineFailures ?? 0) + 1;
    const nowMs = yield* Clock.currentTimeMillis;
    const envId = options.environmentId ?? prev?.environmentId;
    memberStatuses.set(key, {
      status: "offline",
      ...(envId !== undefined ? { environmentId: envId } : {}),
      lastAttemptAt: options.attemptAt,
      consecutiveOfflineFailures: failures,
      nextRetryAtMs: nowMs + offlineBackoffDelayMs(failures),
      lastFailureAfterMint: options.afterMint,
    });
  });

  const pairMember = Effect.fn("PavraFleetSync.pairMember")(function* (
    coordinatorId: EnvironmentId,
    member: PavraFleetMachine,
    options?: { readonly manual?: boolean },
  ) {
    const key = memberKey(coordinatorId, member.machineId);

    yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        if (inFlightPairings.has(key)) return false;
        inFlightPairings.add(key);
        return true;
      }),
      (acquired) => {
        if (!acquired) return Effect.void;
        return Effect.gen(function* () {
          const storedBefore = memberStatuses.get(key);
          if (
            options?.manual !== true &&
            isMemberDismissed(key, member, storedBefore?.environmentId)
          ) {
            return;
          }

          const entriesBefore = yield* SubscriptionRef.get(registry.entries);
          if (matchMemberInEntries(member, storedBefore?.environmentId, entriesBefore) !== null) {
            return;
          }

          const sessionOption = yield* getCurrentSession(coordinatorId);
          const attemptAt = DateTime.formatIso(yield* DateTime.now);
          if (Option.isNone(sessionOption)) {
            yield* recordOfflineFailure(key, storedBefore, {
              attemptAt,
              afterMint: false,
            });
            return;
          }

          memberStatuses.set(key, {
            status: "pairing",
            ...(storedBefore?.environmentId !== undefined
              ? { environmentId: storedBefore.environmentId }
              : {}),
            lastAttemptAt: attemptAt,
            consecutiveOfflineFailures:
              options?.manual === true ? 0 : (storedBefore?.consecutiveOfflineFailures ?? 0),
            lastFailureAfterMint: false,
          });
          yield* publishState();

          const knownEnvIdsList: Array<EnvironmentId> = [];
          const knownSeen = new Set<EnvironmentId>();
          for (const envId of entriesBefore.keys()) {
            if (knownEnvIdsList.length >= MAX_KNOWN_ENVIRONMENT_IDS) break;
            if (!knownSeen.has(envId)) {
              knownSeen.add(envId);
              knownEnvIdsList.push(envId);
            }
          }
          if (options?.manual !== true) {
            for (const envId of persistedRemovedIds) {
              if (knownEnvIdsList.length >= MAX_KNOWN_ENVIRONMENT_IDS) break;
              if (!knownSeen.has(envId)) {
                knownSeen.add(envId);
                knownEnvIdsList.push(envId);
              }
            }
          }

          const issueExit = yield* sessionOption.value.client[WS_METHODS.pavraFleetIssuePairing]({
            machineId: member.machineId,
            ...(clientLabel !== undefined ? { clientLabel } : {}),
            ...(knownEnvIdsList.length > 0 ? { knownEnvironmentIds: knownEnvIdsList } : {}),
          }).pipe(Effect.timeoutOption(FLEET_RPC_TIMEOUT), Effect.exit);

          if (Exit.isFailure(issueExit)) {
            const failure = issueExit.cause.reasons.find((reason) => reason._tag === "Fail");
            const hasDefect = issueExit.cause.reasons.some((reason) => reason._tag === "Die");
            const nextStatus: PavraFleetMemberStatus =
              failure !== undefined && isPavraFleetFailure(failure.error)
                ? mapFleetFailureToStatus(failure.error)
                : failure !== undefined && isEnvironmentAuthorizationError(failure.error)
                  ? "error"
                  : hasDefect
                    ? "error"
                    : "offline";
            if (nextStatus === "offline") {
              yield* recordOfflineFailure(key, storedBefore, {
                attemptAt,
                afterMint: false,
              });
            } else {
              memberStatuses.set(key, {
                status: nextStatus,
                ...(storedBefore?.environmentId !== undefined
                  ? { environmentId: storedBefore.environmentId }
                  : {}),
                lastAttemptAt: attemptAt,
                consecutiveOfflineFailures: 0,
                lastFailureAfterMint: false,
              });
            }
            return;
          }

          if (Option.isNone(issueExit.value)) {
            yield* recordOfflineFailure(key, storedBefore, {
              attemptAt,
              afterMint: false,
            });
            return;
          }

          const issued = issueExit.value.value;
          // Refuse to redeem if the coordinator replied for a different machine or origin.
          if (
            issued.machineId !== member.machineId ||
            normalizeFleetOrigin(issued.origin) !== normalizeFleetOrigin(member.origin)
          ) {
            memberStatuses.set(key, {
              status: "error",
              ...(storedBefore?.environmentId !== undefined
                ? { environmentId: storedBefore.environmentId }
                : {}),
              lastAttemptAt: attemptAt,
              consecutiveOfflineFailures: 0,
              lastFailureAfterMint: false,
            });
            return;
          }

          rememberFleetEnvId(key, issued.environmentId);

          // Re-check entries right before redeeming the one-time token so we never create duplicates
          // or fight a concurrent manual pairing / removal.
          const entriesNow = yield* SubscriptionRef.get(registry.entries);
          if (
            options?.manual !== true &&
            isMemberDismissed(
              key,
              { ...member, environmentId: issued.environmentId },
              issued.environmentId,
            )
          ) {
            dismissedMembers.add(key);
            memberStatuses.set(key, {
              status: "dismissed",
              environmentId: issued.environmentId,
              lastAttemptAt: attemptAt,
              consecutiveOfflineFailures: 0,
              lastFailureAfterMint: false,
            });
            return;
          }

          const matchedNow = matchMemberInEntries(
            { ...member, origin: issued.origin, environmentId: issued.environmentId },
            issued.environmentId,
            entriesNow,
          );
          if (matchedNow !== null) {
            memberStatuses.set(key, {
              status: matchedNow.status,
              environmentId: matchedNow.environmentId,
              lastAttemptAt: attemptAt,
              consecutiveOfflineFailures: 0,
              lastFailureAfterMint: false,
            });
            return;
          }

          // Coordinator skipped token minting because environmentId matched knownEnvironmentIds,
          // yet it is no longer present or dismissed locally (race). Mark offline for next pass.
          if (issued.token === undefined) {
            yield* recordOfflineFailure(key, storedBefore, {
              environmentId: issued.environmentId,
              attemptAt,
              afterMint: false,
            });
            return;
          }

          const pairingUrl = buildPavraPairingUrl(issued.origin, issued.token);
          const registerExit = yield* onboarding
            .registerPairing({
              pairingUrl,
              expectedEnvironmentId: issued.environmentId,
            })
            .pipe(Effect.exit);

          if (Exit.isSuccess(registerExit)) {
            rememberFleetEnvId(key, registerExit.value);
            dismissedMembers.delete(key);
            persistedRemovedIds.delete(registerExit.value);
            memberStatuses.set(key, {
              status: "paired",
              environmentId: registerExit.value,
              lastAttemptAt: attemptAt,
              consecutiveOfflineFailures: 0,
              lastFailureAfterMint: false,
            });
            return;
          }

          const entriesAfter = yield* SubscriptionRef.get(registry.entries);
          const matchedAfter = matchMemberInEntries(
            { ...member, origin: issued.origin, environmentId: issued.environmentId },
            issued.environmentId,
            entriesAfter,
          );
          if (matchedAfter !== null) {
            memberStatuses.set(key, {
              status: matchedAfter.status,
              environmentId: matchedAfter.environmentId,
              lastAttemptAt: attemptAt,
              consecutiveOfflineFailures: 0,
              lastFailureAfterMint: false,
            });
            return;
          }

          const failReason = registerExit.cause.reasons.find((reason) => reason._tag === "Fail");
          const onboardingStatus = mapOnboardingErrorToStatus(failReason?.error);
          if (onboardingStatus === "offline") {
            yield* recordOfflineFailure(key, storedBefore, {
              environmentId: issued.environmentId,
              attemptAt,
              afterMint: true,
            });
          } else {
            memberStatuses.set(key, {
              status: onboardingStatus,
              environmentId: issued.environmentId,
              lastAttemptAt: attemptAt,
              consecutiveOfflineFailures: 0,
              lastFailureAfterMint: false,
            });
          }
        });
      },
      (acquired) =>
        acquired
          ? Effect.gen(function* () {
              inFlightPairings.delete(key);
              yield* publishState();
            })
          : Effect.void,
    );
  });

  const reconcileEligibleMembers = Effect.fn("PavraFleetSync.reconcileEligibleMembers")(
    function* (options?: {
      readonly retryStatuses?: ReadonlySet<PavraFleetMemberStatus>;
      readonly respectBackoff?: boolean;
      readonly skipRecentAfterMint?: boolean;
    }): Effect.fn.Return<void> {
      yield* awaitPendingLocalIdentities();
      yield* publishState();

      const entries = yield* SubscriptionRef.get(registry.entries);
      const nowMs = yield* Clock.currentTimeMillis;
      const toPair: Array<{
        readonly coordinatorId: EnvironmentId;
        readonly member: PavraFleetMachine;
      }> = [];

      for (const [coordinatorId, report] of coordinatorReports) {
        if (!entries.has(coordinatorId)) continue;
        for (const member of report.members) {
          const key = memberKey(coordinatorId, member.machineId);
          const stored = memberStatuses.get(key);
          if (inFlightPairings.has(key) || isMemberDismissed(key, member, stored?.environmentId)) {
            continue;
          }
          if (matchMemberInEntries(member, stored?.environmentId, entries) !== null) continue;
          // First time seeing this missing member, OR status is in the requested retry set.
          if (stored === undefined) {
            toPair.push({ coordinatorId, member });
            continue;
          }
          if (options?.retryStatuses === undefined || !options.retryStatuses.has(stored.status)) {
            continue;
          }
          if (
            stored.status === "offline" &&
            options.respectBackoff === true &&
            stored.nextRetryAtMs !== undefined &&
            stored.nextRetryAtMs > nowMs
          ) {
            continue;
          }
          if (
            stored.status === "offline" &&
            options.skipRecentAfterMint === true &&
            stored.lastFailureAfterMint &&
            stored.nextRetryAtMs !== undefined &&
            stored.nextRetryAtMs > nowMs
          ) {
            continue;
          }
          toPair.push({ coordinatorId, member });
        }
      }

      if (toPair.length === 0) return;

      yield* Effect.forEach(
        toPair,
        ({ coordinatorId, member }) => pairMember(coordinatorId, member),
        { concurrency: 4, discard: true },
      );
    },
  );

  const retryOfflineMembers = Effect.fn("PavraFleetSync.retryOfflineMembers")(
    function* (): Effect.fn.Return<void> {
      yield* reconcileEligibleMembers({
        retryStatuses: new Set<PavraFleetMemberStatus>(["offline"]),
        respectBackoff: true,
      });
    },
  );

  const scanConnectedEnvironments = Effect.fn("PavraFleetSync.scanConnectedEnvironments")(
    function* (options?: {
      readonly forceProbe?: boolean;
      readonly retryStatuses?: ReadonlySet<PavraFleetMemberStatus>;
      readonly respectBackoff?: boolean;
      readonly skipRecentAfterMint?: boolean;
    }) {
      const entries = yield* SubscriptionRef.get(registry.entries);
      const probeOptions = options?.forceProbe === true ? { force: true } : undefined;
      // Phase 1: Probe all currently connected environments FIRST so selfMachineId/selfOrigin
      // are collected across the whole client before any pairing token is requested.
      yield* Effect.forEach(
        [...entries.keys()],
        (envId) =>
          Effect.gen(function* () {
            const session = yield* getCurrentSession(envId);
            if (Option.isSome(session)) {
              yield* probeEnvironmentFleetList(envId, session.value, probeOptions);
            }
          }),
        { concurrency: "unbounded", discard: true },
      );

      // Phase 2: Reconcile and pair eligible missing members.
      yield* reconcileEligibleMembers(
        options?.retryStatuses !== undefined
          ? {
              retryStatuses: options.retryStatuses,
              ...(options.respectBackoff !== undefined
                ? { respectBackoff: options.respectBackoff }
                : {}),
              ...(options.skipRecentAfterMint !== undefined
                ? { skipRecentAfterMint: options.skipRecentAfterMint }
                : {}),
            }
          : undefined,
      );
    },
  );

  const onEnvironmentSessionConnected = Effect.fn("PavraFleetSync.onSessionConnected")(function* (
    environmentId: EnvironmentId,
    session: RpcSession,
  ) {
    const isFreshSession = !sessionProbes.has(session);
    // Probe this newly connected session, plus any other connected sessions not yet probed so
    // self-identities are complete before we attempt pairing.
    yield* probeEnvironmentFleetList(environmentId, session);
    const entries = yield* SubscriptionRef.get(registry.entries);
    yield* Effect.forEach(
      [...entries.keys()].filter((id) => id !== environmentId),
      (otherId) =>
        Effect.gen(function* () {
          const otherSession = yield* getCurrentSession(otherId);
          if (Option.isSome(otherSession)) {
            yield* probeEnvironmentFleetList(otherId, otherSession.value);
          }
        }),
      { concurrency: "unbounded", discard: true },
    );
    // If a coordinator reconnected with a fresh session, retry offline members too.
    yield* reconcileEligibleMembers(
      isFreshSession && coordinatorReports.has(environmentId)
        ? { retryStatuses: new Set<PavraFleetMemberStatus>(["offline"]) }
        : undefined,
    );
  });

  const handleEntriesChanged = Effect.fn("PavraFleetSync.handleEntriesChanged")(function* (
    nextEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
  ) {
    yield* reloadPersistedRemovedIds();

    // 1. Detect removed environments -> mark matching fleet members as dismissed & clean up watchers.
    for (const [removedId, removedEntry] of prevEntries) {
      if (nextEntries.has(removedId)) continue;

      const watcher = envWatchers.get(removedId);
      if (watcher !== undefined) {
        envWatchers.delete(removedId);
        yield* Fiber.interrupt(watcher);
      }

      const removedIdentity = selfIdentities.get(removedId);
      selfIdentities.delete(removedId);

      // If a coordinator itself was removed, clear its fleet state cleanly.
      if (coordinatorReports.has(removedId)) {
        clearCoordinatorState(removedId);
      }

      // Check whether the removed environment matched any known coordinator fleet member.
      const removedOrigins = entryOrigins(removedEntry);
      for (const [coordinatorId, report] of coordinatorReports) {
        for (const member of report.members) {
          const key = memberKey(coordinatorId, member.machineId);
          const knownIds = knownFleetEnvIds.get(key);
          const normalizedMemberOrigin = normalizeFleetOrigin(member.origin);
          const matchedById =
            knownIds?.has(removedId) === true || member.environmentId === removedId;
          const matchedByOrigin =
            normalizedMemberOrigin !== null && removedOrigins.has(normalizedMemberOrigin);
          const matchedBySelf =
            removedIdentity !== undefined &&
            ((removedIdentity.machineId !== undefined &&
              removedIdentity.machineId === member.machineId) ||
              (normalizedMemberOrigin !== null &&
                removedIdentity.origin === normalizedMemberOrigin));
          if (matchedById || matchedByOrigin || matchedBySelf) {
            dismissedMembers.add(key);
            persistedRemovedIds.add(removedId);
            const prevStatus = memberStatuses.get(key);
            memberStatuses.set(key, {
              status: "dismissed",
              environmentId: removedId,
              consecutiveOfflineFailures: 0,
              lastFailureAfterMint: false,
              ...(prevStatus?.lastAttemptAt !== undefined
                ? { lastAttemptAt: prevStatus.lastAttemptAt }
                : {}),
            });
          }
        }
      }
    }

    prevEntries = new Map(nextEntries);

    // 2. Start session watchers for any newly registered environments.
    for (const envId of nextEntries.keys()) {
      if (envWatchers.has(envId)) continue;
      const watcher = yield* registry
        .followStream(
          envId,
          Stream.unwrap(
            EnvironmentSupervisor.EnvironmentSupervisor.pipe(
              Effect.map((supervisor) => SubscriptionRef.changes(supervisor.session)),
            ),
          ),
        )
        .pipe(
          Stream.runForEach((session) =>
            Option.isSome(session)
              ? onEnvironmentSessionConnected(envId, session.value).pipe(
                  Effect.forkIn(serviceScope),
                )
              : Effect.void,
          ),
          Effect.forkIn(serviceScope),
        );
      envWatchers.set(envId, watcher);
    }

    yield* publishState();
  });

  const start: PavraFleetSync["Service"]["start"] = Effect.gen(function* () {
    if (started) return;
    started = true;

    yield* reloadPersistedRemovedIds();
    const initial = yield* SubscriptionRef.get(registry.entries);
    prevEntries = new Map(initial);
    yield* handleEntriesChanged(initial);

    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach((entries) => handleEntriesChanged(entries)),
      Effect.forkIn(serviceScope),
    );

    yield* wakeups.changes.pipe(
      Stream.runForEach((reason) => {
        const resetsBackoff = ConnectionWakeups.resetsRetryBackoff(reason);
        if (!resetsBackoff && reason !== "application-focused") {
          return Effect.void;
        }
        return scanConnectedEnvironments({
          forceProbe: true,
          retryStatuses: new Set(["offline"]),
          ...(resetsBackoff ? {} : { skipRecentAfterMint: true }),
        }).pipe(Effect.forkIn(serviceScope), Effect.asVoid);
      }),
      Effect.forkIn(serviceScope),
    );
  });

  const refresh: PavraFleetSync["Service"]["refresh"] = Effect.gen(function* () {
    refreshingCount += 1;
    yield* publishState();
    yield* reloadPersistedRemovedIds();
    // Explicit user Sync retries offline, error, unsupported (e.g. after upgrading a member),
    // and disabled (e.g. after re-enabling pairing on a member), while still respecting dismissed.
    yield* scanConnectedEnvironments({
      forceProbe: true,
      retryStatuses: new Set(["offline", "error", "unsupported", "disabled"]),
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          refreshingCount = Math.max(0, refreshingCount - 1);
          yield* publishState();
        }),
      ),
    );
  });

  const connectMember: PavraFleetSync["Service"]["connectMember"] = Effect.fn(
    "PavraFleetSync.connectMember",
  )(function* (coordinatorEnvironmentId, machineId) {
    const key = memberKey(coordinatorEnvironmentId, machineId);
    dismissedMembers.delete(key);
    const known = knownFleetEnvIds.get(key);
    if (known !== undefined) {
      for (const id of known) {
        persistedRemovedIds.delete(id);
      }
    }
    const stored = memberStatuses.get(key);
    if (stored?.environmentId !== undefined) {
      persistedRemovedIds.delete(stored.environmentId);
    }

    const report = coordinatorReports.get(coordinatorEnvironmentId);
    const member = report?.members.find((candidate) => candidate.machineId === machineId);
    if (member === undefined) {
      // Coordinator list may have updated; refresh first and check again.
      const session = yield* getCurrentSession(coordinatorEnvironmentId);
      if (Option.isSome(session)) {
        yield* probeEnvironmentFleetList(coordinatorEnvironmentId, session.value, { force: true });
      }
      const updatedMember = coordinatorReports
        .get(coordinatorEnvironmentId)
        ?.members.find((candidate) => candidate.machineId === machineId);
      if (updatedMember === undefined) {
        yield* publishState();
        return;
      }
      if (updatedMember.environmentId !== undefined) {
        persistedRemovedIds.delete(updatedMember.environmentId);
      }
      yield* pairMember(coordinatorEnvironmentId, updatedMember, { manual: true });
      return;
    }
    if (member.environmentId !== undefined) {
      persistedRemovedIds.delete(member.environmentId);
    }
    yield* pairMember(coordinatorEnvironmentId, member, { manual: true });
  });

  return PavraFleetSync.of({
    state: stateRef,
    start,
    refresh,
    connectMember,
  });
});

export const layer = Layer.effect(PavraFleetSync, make);
