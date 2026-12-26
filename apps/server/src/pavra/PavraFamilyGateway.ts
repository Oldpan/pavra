import { type PavraFamilyErrorCode, PavraFamilyFailure } from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_GATEWAY_MAX_CHANNELS,
  PavraFamilyGatewayAdminInput,
  type PavraFamilyGatewayAdminResult,
  type PavraFamilyGatewayCatalogResponse,
  type PavraFamilyGatewayMethod,
  type PavraFamilyGatewayModel,
  type PavraFamilyGatewayPath,
  isAllowedPavraFamilyGatewayMethodPath,
} from "@t3tools/contracts/pavraFamilyGateway";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as PavraAssistant from "./PavraAssistant.ts";
import * as PavraFamily from "./PavraFamily.ts";
import { timingSafeEqualUtf8 } from "./familyLogic.ts";
import {
  MAX_STORED_USAGE_ROWS,
  familyGatewayStore,
  familyGatewayUsageStore,
  projectChannelAdmin,
  projectChannelPublic,
  projectUsageRows,
  type StoredGatewayChannel,
  type StoredGatewayLedger,
  type StoredGatewayUsage,
  utcDayKey,
  validateGatewayProxyUrl,
  validateGatewayUpstreamUrl,
} from "./PavraFamilyGatewayStore.ts";

export const PAVRA_FAMILY_GATEWAY_LEASE_TTL_MS = 60 * 60 * 1_000;
const GATEWAY_MAX_LEASES_PER_DEVICE = 8;
export const PAVRA_FAMILY_GATEWAY_MAX_CONCURRENT_STREAMS_PER_MEMBER = 4;
export const PAVRA_FAMILY_GATEWAY_MAX_TOTAL_STREAMS = 12;
const RPM_WINDOW_MS = 60 * 1_000;
const USAGE_FLUSH_DEBOUNCE = Duration.seconds(5);

export interface AuthorizedGatewayUpstreamRequest {
  readonly memberId: string;
  readonly deviceId: string;
  readonly channelId: string;
  readonly upstreamBaseUrl: string;
  readonly allowLoopbackUpstream: boolean;
  readonly proxyUrl: string | null;
  readonly apiKey: string;
  readonly models: ReadonlyArray<PavraFamilyGatewayModel>;
}

export interface GatewayStreamSlot {
  readonly id: number;
  readonly memberId: string;
  readonly deviceId: string;
}

export class PavraFamilyGateway extends Context.Service<
  PavraFamilyGateway,
  {
    readonly admin: (
      input: PavraFamilyGatewayAdminInput,
    ) => Effect.Effect<PavraFamilyGatewayAdminResult, PavraFamilyFailure>;
    readonly catalog: (input: {
      readonly hostId: string;
      readonly deviceId: string;
      readonly thumbprint: string;
      readonly consume: Effect.Effect<void, PavraFamilyFailure>;
    }) => Effect.Effect<PavraFamilyGatewayCatalogResponse, PavraFamilyFailure>;
    /** Authenticate open frame before accepting body chunks or allocating buffers. */
    readonly authenticateOpen: (input: {
      readonly hostId: string;
      readonly leaseToken: string;
      readonly channelId: string;
      readonly method: PavraFamilyGatewayMethod;
      readonly path: PavraFamilyGatewayPath;
    }) => Effect.Effect<AuthorizedGatewayUpstreamRequest, PavraFamilyFailure>;
    /** Re-verify authorization, enforce model/RPM/daily limits, and record usage after slot acquisition. */
    readonly commitAuthorizedRequest: (input: {
      readonly hostId: string;
      readonly leaseToken: string;
      readonly channelId: string;
      readonly method: PavraFamilyGatewayMethod;
      readonly path: PavraFamilyGatewayPath;
      readonly model: string | null;
    }) => Effect.Effect<AuthorizedGatewayUpstreamRequest, PavraFamilyFailure>;
    readonly acquireStreamSlot: (input: {
      readonly memberId: string;
      readonly deviceId: string;
      readonly onRevoked: () => void;
    }) => GatewayStreamSlot | null;
    readonly releaseStreamSlot: (slot: GatewayStreamSlot) => void;
    readonly flushUsage: Effect.Effect<void>;
  }
>()("t3/pavra/PavraFamilyGateway") {}

interface IssuedLease {
  readonly token: string;
  readonly memberId: string;
  readonly deviceId: string;
  readonly thumbprint: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  revoked: boolean;
}

interface ActiveStreamRecord {
  readonly slot: GatewayStreamSlot;
  readonly onRevoked: () => void;
}

const decodeAdminInput = Schema.decodeUnknownOption(PavraFamilyGatewayAdminInput, {
  errors: "first",
  onExcessProperty: "error",
});

const fail = (code: PavraFamilyErrorCode) => Effect.fail(new PavraFamilyFailure({ code }));

const make = Effect.gen(function* () {
  const { secretsDir, stateDir } = yield* ServerConfig.ServerConfig;
  const assistant = yield* PavraAssistant.PavraAssistant;
  const pavraFamily = yield* PavraFamily.PavraFamily;
  const random = yield* SecureRandom.SecureRandom;
  const serviceScope = yield* Effect.scope;
  const store = familyGatewayStore(secretsDir);
  const usageStore = familyGatewayUsageStore(stateDir);
  const serial = yield* Semaphore.make(1);
  const lock = serial.withPermits(1);

  // Leases, sliding RPM windows, non-model GET daily counts, and active streams stay RAM-only.
  const leasesByDevice = new Map<string, IssuedLease[]>();
  const rpmTimestampsByKey = new Map<string, number[]>();
  const getDailyCountsByKey = new Map<string, { dayKey: string; count: number }>();
  const activeStreams = new Map<number, ActiveStreamRecord>();
  let nextStreamSlotId = 1;

  // Usage counters stay in memory and flush asynchronously to stateDir, decoupled from secretsDir.
  let usageCoordinatorId: string | null = null;
  let usageRows: StoredGatewayUsage[] = [];
  let usageDirty = false;
  let pendingFlushFiber: Fiber.Fiber<void> | null = null;

  const flushUsageNow = Effect.uninterruptible(
    Effect.gen(function* () {
      if (!usageDirty || usageCoordinatorId === null) return;
      const coordinatorId = usageCoordinatorId;
      const snapshot = [...usageRows];
      usageDirty = false;
      yield* Effect.tryPromise({
        try: () => usageStore.write(coordinatorId, snapshot),
        catch: () => undefined,
      }).pipe(
        Effect.catch(() =>
          Effect.sync(() => {
            // Re-mark dirty if the write failed so a future flush or shutdown retries.
            usageDirty = true;
          }),
        ),
      );
    }),
  );

  const scheduleUsageFlush = Effect.gen(function* () {
    if (pendingFlushFiber !== null) return;
    pendingFlushFiber = yield* Effect.sleep(USAGE_FLUSH_DEBOUNCE).pipe(
      Effect.andThen(
        Effect.sync(() => {
          pendingFlushFiber = null;
        }),
      ),
      Effect.andThen(flushUsageNow),
      Effect.ignore,
      Effect.forkIn(serviceScope),
    );
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const fiber = pendingFlushFiber;
      pendingFlushFiber = null;
      if (fiber !== null) {
        yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
      }
      yield* flushUsageNow;
    }).pipe(Effect.ignore),
  );

  const ensureUsageLoaded = Effect.fn("PavraFamilyGateway.ensureUsageLoaded")(function* (
    coordinatorId: string,
    legacyUsage: ReadonlyArray<StoredGatewayUsage>,
    validChannelIds: ReadonlySet<string>,
  ) {
    if (usageCoordinatorId === coordinatorId) return;
    const persisted = yield* Effect.tryPromise({
      try: () => usageStore.read(coordinatorId),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    usageCoordinatorId = coordinatorId;
    if (persisted !== null) {
      usageRows = persisted.filter((row) => validChannelIds.has(row.channelId));
      usageDirty = false;
      return;
    }
    if (legacyUsage.length > 0) {
      usageRows = legacyUsage.filter((row) => validChannelIds.has(row.channelId));
      usageDirty = usageRows.length > 0;
      if (usageDirty) {
        yield* scheduleUsageFlush;
      }
      return;
    }
    usageRows = [];
    usageDirty = false;
  });

  const handleRevocation = (event: PavraFamily.PavraFamilyRevocationEvent): void => {
    const revokedDevices = new Set(event.deviceIds);
    for (const leases of leasesByDevice.values()) {
      for (const lease of leases) {
        if (
          (event.memberRemoved && lease.memberId === event.memberId) ||
          revokedDevices.has(lease.deviceId)
        ) {
          lease.revoked = true;
        }
      }
    }
    for (const record of activeStreams.values()) {
      if (
        (event.memberRemoved && record.slot.memberId === event.memberId) ||
        revokedDevices.has(record.slot.deviceId)
      ) {
        record.onRevoked();
      }
    }
  };

  const revocationSub = yield* PubSub.subscribe(pavraFamily.revocations);
  yield* Stream.fromSubscription(revocationSub).pipe(
    Stream.runForEach((event) => Effect.sync(() => handleRevocation(event))),
    Effect.ignore,
    Effect.forkScoped,
  );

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

  const writeChannelsLedger = (
    coordinatorId: string,
    channels: ReadonlyArray<StoredGatewayChannel>,
  ) =>
    Effect.uninterruptible(
      Effect.tryPromise({
        try: () =>
          store.write(coordinatorId, {
            version: 1,
            coordinatorId,
            channels: [...channels],
            usage: [],
          } satisfies StoredGatewayLedger),
        catch: () => new PavraFamilyFailure({ code: "unavailable" }),
      }),
    );

  const mapCryptoUnavailable = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      // oxlint-disable-next-line t3code/require-error-cause -- PavraFamilyFailure exposes only a safe code.
      Effect.mapError(() => new PavraFamilyFailure({ code: "unavailable" })),
    );

  const pruneExpiredLeases = (nowMs: number): void => {
    for (const [deviceId, leases] of leasesByDevice) {
      const live = leases.filter((lease) => nowMs < lease.expiresAtMs);
      if (live.length === 0) leasesByDevice.delete(deviceId);
      else leasesByDevice.set(deviceId, live);
    }
  };

  const issueLease = Effect.fnUntraced(function* (
    memberId: string,
    deviceId: string,
    thumbprint: string,
    nowMs: number,
  ) {
    const bytes = yield* mapCryptoUnavailable(random.randomBytes(32));
    const token = `pfgw_${Base64Url.encode(bytes)}`;
    const expiresAtMs = nowMs + PAVRA_FAMILY_GATEWAY_LEASE_TTL_MS;
    const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs));
    pruneExpiredLeases(nowMs);
    const existing = (leasesByDevice.get(deviceId) ?? []).filter(
      (lease) => !lease.revoked && nowMs < lease.expiresAtMs,
    );
    while (existing.length >= GATEWAY_MAX_LEASES_PER_DEVICE) {
      existing.shift();
    }
    existing.push({
      token,
      memberId,
      deviceId,
      thumbprint,
      issuedAtMs: nowMs,
      expiresAtMs,
      revoked: false,
    });
    leasesByDevice.set(deviceId, existing);
    return { token, expiresAt };
  });

  const findLeaseConstantTime = (candidateToken: string): IssuedLease | null => {
    let matched: IssuedLease | null = null;
    for (const leases of leasesByDevice.values()) {
      for (const lease of leases) {
        if (timingSafeEqualUtf8(lease.token, candidateToken)) {
          matched = lease;
        }
      }
    }
    return matched;
  };

  const verifyLeaseAndLiveDevice = Effect.fnUntraced(function* (leaseToken: string, nowMs: number) {
    const lease = findLeaseConstantTime(leaseToken);
    if (lease === null) {
      return yield* fail("denied");
    }
    if (lease.revoked) {
      return yield* fail("revoked");
    }
    if (nowMs >= lease.expiresAtMs) {
      pruneExpiredLeases(nowMs);
      return yield* fail("expired");
    }

    // Re-check live family membership on every request so revocations apply immediately mid-lease.
    const active = yield* pavraFamily.verifyActiveDevice(lease.deviceId, lease.thumbprint).pipe(
      Effect.catchTags({
        PavraFamilyFailure: (error) => {
          if (error.code === "denied" || error.code === "revoked") {
            lease.revoked = true;
            return fail("revoked");
          }
          return Effect.fail(error);
        },
      }),
    );
    if (active.member.id !== lease.memberId || active.device.id !== lease.deviceId) {
      lease.revoked = true;
      return yield* fail("revoked");
    }
    return active;
  });

  const projectAdminResult = (
    channels: ReadonlyArray<StoredGatewayChannel>,
    nowMs: number,
  ): PavraFamilyGatewayAdminResult => {
    const channelIds = new Set(channels.map((channel) => channel.id));
    return {
      channels: channels.map(projectChannelAdmin),
      usage: projectUsageRows(
        usageRows.filter((row) => channelIds.has(row.channelId)),
        utcDayKey(nowMs),
      ),
    };
  };

  const admin = Effect.fn("PavraFamilyGateway.admin")(function* (
    rawInput: PavraFamilyGatewayAdminInput,
  ): Effect.fn.Return<PavraFamilyGatewayAdminResult, PavraFamilyFailure> {
    const network = yield* requireCoordinator();
    const decoded = decodeAdminInput(rawInput);
    if (Option.isNone(decoded)) {
      return yield* fail("invalid");
    }
    const input = decoded.value;

    return yield* lock(
      Effect.gen(function* (): Effect.fn.Return<PavraFamilyGatewayAdminResult, PavraFamilyFailure> {
        const ledger = yield* readLedger(network.id);
        const validChannelIds = new Set(ledger.channels.map((channel) => channel.id));
        yield* ensureUsageLoaded(network.id, ledger.usage, validChannelIds);
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const nowIso = DateTime.formatIso(now);

        switch (input.action) {
          case "list":
            return projectAdminResult(ledger.channels, nowMs);

          case "upsert": {
            const allowLoopback = input.allowLoopbackUpstream === true;
            const validatedUrl = validateGatewayUpstreamUrl(input.upstreamBaseUrl, allowLoopback);
            if (validatedUrl === null) {
              return yield* fail("invalid");
            }
            const trimmedKey = input.apiKey?.trim() ?? "";

            const resolveProxyUrl = (
              previousProxyUrl: string | null,
            ): { readonly ok: true; readonly value: string | null } | { readonly ok: false } => {
              if (input.proxyUrl === undefined) {
                return { ok: true, value: previousProxyUrl };
              }
              if (input.proxyUrl === null || input.proxyUrl.trim().length === 0) {
                return { ok: true, value: null };
              }
              const validatedProxy = validateGatewayProxyUrl(input.proxyUrl);
              return validatedProxy === null ? { ok: false } : { ok: true, value: validatedProxy };
            };

            if (input.id !== undefined) {
              const existing = ledger.channels.find((channel) => channel.id === input.id);
              if (!existing) {
                return yield* fail("invalid");
              }
              const nextProxy = resolveProxyUrl(existing.proxyUrl ?? null);
              if (!nextProxy.ok) {
                return yield* fail("invalid");
              }
              const nextApiKey = trimmedKey.length > 0 ? trimmedKey : existing.apiKey;
              if (!allowLoopback && nextApiKey.length === 0) {
                return yield* fail("invalid");
              }
              const { proxyUrl: _previousProxyUrl, ...existingWithoutProxy } = existing;
              const updatedChannel: StoredGatewayChannel = {
                ...existingWithoutProxy,
                name: input.name,
                protocol: input.protocol,
                targetDriver: "codex",
                upstreamBaseUrl: validatedUrl.normalizedUrl,
                allowLoopbackUpstream: allowLoopback,
                ...(nextProxy.value !== null ? { proxyUrl: nextProxy.value } : {}),
                apiKey: nextApiKey,
                models: [...input.models],
                defaultModel: input.defaultModel,
                allowedMemberIds:
                  input.allowedMemberIds === "all" ? "all" : [...input.allowedMemberIds],
                rpmLimit: input.rpmLimit,
                dailyRequestLimit: input.dailyRequestLimit,
                enabled: input.enabled,
                updatedAt: nowIso,
              };
              const nextChannels = ledger.channels.map((channel) =>
                channel.id === existing.id ? updatedChannel : channel,
              );
              yield* writeChannelsLedger(network.id, nextChannels);
              return projectAdminResult(nextChannels, nowMs);
            }

            if (ledger.channels.length >= PAVRA_FAMILY_GATEWAY_MAX_CHANNELS) {
              return yield* fail("limit");
            }
            const nextProxy = resolveProxyUrl(null);
            if (!nextProxy.ok) {
              return yield* fail("invalid");
            }
            if (!allowLoopback && trimmedKey.length === 0) {
              return yield* fail("invalid");
            }
            const channelId = yield* mapCryptoUnavailable(random.uuidV4());
            const createdChannel: StoredGatewayChannel = {
              id: channelId,
              name: input.name,
              protocol: input.protocol,
              targetDriver: "codex",
              upstreamBaseUrl: validatedUrl.normalizedUrl,
              allowLoopbackUpstream: allowLoopback,
              ...(nextProxy.value !== null ? { proxyUrl: nextProxy.value } : {}),
              apiKey: trimmedKey,
              models: [...input.models],
              defaultModel: input.defaultModel,
              allowedMemberIds:
                input.allowedMemberIds === "all" ? "all" : [...input.allowedMemberIds],
              rpmLimit: input.rpmLimit,
              dailyRequestLimit: input.dailyRequestLimit,
              enabled: input.enabled,
              createdAt: nowIso,
              updatedAt: nowIso,
            };
            const nextChannels = [...ledger.channels, createdChannel];
            yield* writeChannelsLedger(network.id, nextChannels);
            return projectAdminResult(nextChannels, nowMs);
          }

          case "delete": {
            const exists = ledger.channels.some((channel) => channel.id === input.channelId);
            if (!exists) {
              return yield* fail("invalid");
            }
            const nextChannels = ledger.channels.filter(
              (channel) => channel.id !== input.channelId,
            );
            yield* writeChannelsLedger(network.id, nextChannels);
            const filteredUsage = usageRows.filter((row) => row.channelId !== input.channelId);
            if (filteredUsage.length !== usageRows.length) {
              usageRows = filteredUsage;
              usageDirty = true;
              yield* flushUsageNow;
            }
            return projectAdminResult(nextChannels, nowMs);
          }

          case "setEnabled": {
            const existing = ledger.channels.find((channel) => channel.id === input.channelId);
            if (!existing) {
              return yield* fail("invalid");
            }
            const nextChannels = ledger.channels.map((channel) =>
              channel.id === input.channelId
                ? { ...channel, enabled: input.enabled, updatedAt: nowIso }
                : channel,
            );
            yield* writeChannelsLedger(network.id, nextChannels);
            return projectAdminResult(nextChannels, nowMs);
          }
        }
      }),
    );
  });

  const catalog = Effect.fn("PavraFamilyGateway.catalog")(function* (input: {
    readonly hostId: string;
    readonly deviceId: string;
    readonly thumbprint: string;
    readonly consume: Effect.Effect<void, PavraFamilyFailure>;
  }): Effect.fn.Return<PavraFamilyGatewayCatalogResponse, PavraFamilyFailure> {
    const network = yield* requireCoordinator();
    if (input.hostId !== network.id) {
      return yield* fail("denied");
    }
    const active = yield* pavraFamily.verifyActiveDevice(input.deviceId, input.thumbprint);
    yield* input.consume;

    return yield* lock(
      Effect.gen(function* (): Effect.fn.Return<
        PavraFamilyGatewayCatalogResponse,
        PavraFamilyFailure
      > {
        const ledger = yield* readLedger(network.id);
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const channels = ledger.channels
          .filter(
            (channel) =>
              channel.enabled &&
              (channel.allowedMemberIds === "all" ||
                channel.allowedMemberIds.includes(active.member.id)),
          )
          .map(projectChannelPublic);
        const lease = yield* issueLease(
          active.member.id,
          active.device.id,
          input.thumbprint,
          nowMs,
        );
        return {
          ...(network.name.trim().length > 0 ? { coordinatorName: network.name.trim() } : {}),
          channels,
          lease,
        };
      }),
    );
  });

  const authenticateOpen = Effect.fn("PavraFamilyGateway.authenticateOpen")(function* (input: {
    readonly hostId: string;
    readonly leaseToken: string;
    readonly channelId: string;
    readonly method: PavraFamilyGatewayMethod;
    readonly path: PavraFamilyGatewayPath;
  }): Effect.fn.Return<AuthorizedGatewayUpstreamRequest, PavraFamilyFailure> {
    const network = yield* requireCoordinator();
    if (input.hostId !== network.id) {
      return yield* fail("denied");
    }
    if (!isAllowedPavraFamilyGatewayMethodPath(input.method, input.path)) {
      return yield* fail("denied");
    }

    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const active = yield* verifyLeaseAndLiveDevice(input.leaseToken, nowMs);

    return yield* lock(
      Effect.gen(function* (): Effect.fn.Return<
        AuthorizedGatewayUpstreamRequest,
        PavraFamilyFailure
      > {
        const ledger = yield* readLedger(network.id);
        const channel = ledger.channels.find((candidate) => candidate.id === input.channelId);
        if (!channel || !channel.enabled) {
          return yield* fail("denied");
        }
        if (
          channel.allowedMemberIds !== "all" &&
          !channel.allowedMemberIds.includes(active.member.id)
        ) {
          return yield* fail("denied");
        }
        return {
          memberId: active.member.id,
          deviceId: active.device.id,
          channelId: channel.id,
          upstreamBaseUrl: channel.upstreamBaseUrl,
          allowLoopbackUpstream: channel.allowLoopbackUpstream,
          proxyUrl: channel.proxyUrl ?? null,
          apiKey: channel.apiKey,
          models: channel.models,
        };
      }),
    );
  });

  const commitAuthorizedRequest = Effect.fn("PavraFamilyGateway.commitAuthorizedRequest")(
    function* (input: {
      readonly hostId: string;
      readonly leaseToken: string;
      readonly channelId: string;
      readonly method: PavraFamilyGatewayMethod;
      readonly path: PavraFamilyGatewayPath;
      readonly model: string | null;
    }): Effect.fn.Return<AuthorizedGatewayUpstreamRequest, PavraFamilyFailure> {
      const network = yield* requireCoordinator();
      if (input.hostId !== network.id) {
        return yield* fail("denied");
      }
      if (!isAllowedPavraFamilyGatewayMethodPath(input.method, input.path)) {
        return yield* fail("denied");
      }

      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const nowIso = DateTime.formatIso(now);
      const active = yield* verifyLeaseAndLiveDevice(input.leaseToken, nowMs);

      return yield* lock(
        Effect.gen(function* (): Effect.fn.Return<
          AuthorizedGatewayUpstreamRequest,
          PavraFamilyFailure
        > {
          const ledger = yield* readLedger(network.id);
          const validChannelIds = new Set(ledger.channels.map((candidate) => candidate.id));
          yield* ensureUsageLoaded(network.id, ledger.usage, validChannelIds);
          const channel = ledger.channels.find((candidate) => candidate.id === input.channelId);
          if (!channel || !channel.enabled) {
            return yield* fail("denied");
          }
          if (
            channel.allowedMemberIds !== "all" &&
            !channel.allowedMemberIds.includes(active.member.id)
          ) {
            return yield* fail("denied");
          }
          if (input.method === "POST") {
            if (
              input.model === null ||
              !channel.models.some((candidate) => candidate.id === input.model)
            ) {
              return yield* fail("denied");
            }
          }

          const rateKey = `${channel.id}\0${active.member.id}`;
          const cutoff = nowMs - RPM_WINDOW_MS;
          const recent = (rpmTimestampsByKey.get(rateKey) ?? []).filter((ts) => ts > cutoff);
          if (recent.length >= channel.rpmLimit) {
            rpmTimestampsByKey.set(rateKey, recent);
            return yield* fail("limit");
          }

          const todayKey = utcDayKey(nowMs);
          let requestsTodayForMemberChannel = 0;
          for (const row of usageRows) {
            if (
              row.channelId === channel.id &&
              row.memberId === active.member.id &&
              row.dayKey === todayKey
            ) {
              requestsTodayForMemberChannel += row.requestsToday;
            }
          }
          const nonModelDaily = getDailyCountsByKey.get(rateKey);
          if (nonModelDaily && nonModelDaily.dayKey === todayKey) {
            requestsTodayForMemberChannel += nonModelDaily.count;
          }
          if (requestsTodayForMemberChannel >= channel.dailyRequestLimit) {
            return yield* fail("limit");
          }

          if (input.method === "POST" && input.model !== null) {
            const existingIndex = usageRows.findIndex(
              (row) =>
                row.channelId === channel.id &&
                row.memberId === active.member.id &&
                row.model === input.model,
            );
            if (existingIndex >= 0) {
              const existingRow = usageRows[existingIndex]!;
              usageRows[existingIndex] = {
                ...existingRow,
                dayKey: todayKey,
                requestsToday: existingRow.dayKey === todayKey ? existingRow.requestsToday + 1 : 1,
                requestsTotal: existingRow.requestsTotal + 1,
                lastUsedAt: nowIso,
              };
            } else {
              if (usageRows.length >= MAX_STORED_USAGE_ROWS) {
                // Evict the stalest usage row so bounded storage never blocks live requests.
                let oldestIndex = 0;
                for (let index = 1; index < usageRows.length; index += 1) {
                  if (usageRows[index]!.lastUsedAt < usageRows[oldestIndex]!.lastUsedAt) {
                    oldestIndex = index;
                  }
                }
                usageRows.splice(oldestIndex, 1);
              }
              usageRows.push({
                channelId: channel.id,
                memberId: active.member.id,
                model: input.model,
                dayKey: todayKey,
                requestsToday: 1,
                requestsTotal: 1,
                lastUsedAt: nowIso,
              });
            }
            usageDirty = true;
            yield* scheduleUsageFlush;
          } else {
            const nextCount =
              nonModelDaily && nonModelDaily.dayKey === todayKey ? nonModelDaily.count + 1 : 1;
            getDailyCountsByKey.set(rateKey, { dayKey: todayKey, count: nextCount });
          }

          recent.push(nowMs);
          rpmTimestampsByKey.set(rateKey, recent);

          return {
            memberId: active.member.id,
            deviceId: active.device.id,
            channelId: channel.id,
            upstreamBaseUrl: channel.upstreamBaseUrl,
            allowLoopbackUpstream: channel.allowLoopbackUpstream,
            proxyUrl: channel.proxyUrl ?? null,
            apiKey: channel.apiKey,
            models: channel.models,
          };
        }),
      );
    },
  );

  const acquireStreamSlot: PavraFamilyGateway["Service"]["acquireStreamSlot"] = (input) => {
    if (activeStreams.size >= PAVRA_FAMILY_GATEWAY_MAX_TOTAL_STREAMS) return null;
    let memberActiveCount = 0;
    for (const record of activeStreams.values()) {
      if (record.slot.memberId === input.memberId) memberActiveCount += 1;
    }
    if (memberActiveCount >= PAVRA_FAMILY_GATEWAY_MAX_CONCURRENT_STREAMS_PER_MEMBER) return null;
    const slot: GatewayStreamSlot = {
      id: nextStreamSlotId++,
      memberId: input.memberId,
      deviceId: input.deviceId,
    };
    activeStreams.set(slot.id, { slot, onRevoked: input.onRevoked });
    return slot;
  };

  const releaseStreamSlot: PavraFamilyGateway["Service"]["releaseStreamSlot"] = (slot) => {
    activeStreams.delete(slot.id);
  };

  return PavraFamilyGateway.of({
    admin,
    catalog,
    authenticateOpen,
    commitAuthorizedRequest,
    acquireStreamSlot,
    releaseStreamSlot,
    flushUsage: flushUsageNow,
  });
});

export const layer = Layer.effect(PavraFamilyGateway, make);
