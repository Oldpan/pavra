import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { PavraTaskDelivery } from "@t3tools/contracts/pavraAssistant";
import type {
  PavraAuthorizeDelivery,
  PavraDeliveryChunk,
  PavraDeliveryTicket,
  PavraFetchDelivery,
  PavraMemberDeliveryChunk,
  PavraReadMemberDelivery,
} from "@t3tools/contracts/pavraWork";
import { retrieveDelivery } from "@t3tools/shared/pavra/delivery";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";

import { BearerConnectionProfile, type ConnectionCatalogEntry } from "../connection/catalog.ts";
import { BearerConnectionTarget } from "../connection/model.ts";
import { RemoteEnvironmentAuthUndeclaredStatusError } from "../rpc/http.ts";
import {
  clearDeliveryRefusal,
  createRpcCommands,
  createDeliveryTransferReader,
  deliveryRefusalKey,
  isExpectedLiveRoute,
  refusedDeliveriesAtom,
} from "./deliveryAccess.ts";
import {
  canStartDeliveryMode,
  createDirectDeliveryReader,
  createRelayDeliveryReader,
  deliveryContextScopeKey,
  deliveryFileActions,
  findMatchedMemberEnvironmentIds,
  memberDeliveryPermissionStatus,
  PAVRA_DELIVERY_TICKET_LIFETIME_MS,
  PAVRA_DELIVERY_TICKET_MAX_FUTURE_MS,
  readTaskDetailsMachineId,
  resolveDeliveryRoute,
  resolveTaskMachineId,
  savedPavraHostIds,
  validateDeliveryTicket,
  type DeliveryEnvironmentCandidate,
  type ResolveDeliveryRouteInput,
} from "./deliveryRoute.ts";

const HOST_ENV = EnvironmentId.make("env-host");
const MEMBER_ENV = EnvironmentId.make("env-member");
const MEMBER_ENV_2 = EnvironmentId.make("env-member-2");
const OTHER_ENV = EnvironmentId.make("env-other");
const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
const SIDE_THREAD = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
const SUPERVISOR_THREAD = ThreadId.make("pavra-supervisor-member");

const HOST_KEY = new Uint8Array(32).fill(1);
const MEMBER_KEY = new Uint8Array(32).fill(2);
const OTHER_KEY = new Uint8Array(32).fill(3);

const HOST_MACHINE_ID = pavraHostId(HOST_KEY);
const MEMBER_MACHINE_ID = pavraHostId(MEMBER_KEY);
const OTHER_MACHINE_ID = pavraHostId(OTHER_KEY);
const TASK_ID = "a".repeat(64);
const DELIVERY_ID = "b".repeat(64);
const SCOPE_1 = "1".repeat(64);
const SCOPE_2 = "2".repeat(64);
const SIG_1 = "3".repeat(64);
const SIG_2 = "4".repeat(64);

const FULL_SCOPES: readonly AuthEnvironmentScope[] = [
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
];

function makeEntry(
  environmentId: EnvironmentId,
  label: string,
  httpBaseUrl: string,
  options: {
    readonly enabled?: boolean;
    readonly alternateUrls?: readonly string[];
  } = {},
): ConnectionCatalogEntry {
  const toRoute = (url: string, idx: number) => {
    const connectionId = `${environmentId}-route-${idx}`;
    return {
      target: new BearerConnectionTarget({ environmentId, label, connectionId }),
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId,
          environmentId,
          label,
          httpBaseUrl: url,
          wsBaseUrl: url.replace(/^http/, "ws"),
        }),
      ),
    };
  };
  const primary = toRoute(httpBaseUrl, 0);
  const alternates = (options.alternateUrls ?? []).map((url, idx) => toRoute(url, idx + 1));
  return {
    target: primary.target,
    profile: primary.profile,
    ...(alternates.length > 0 ? { alternateRoutes: alternates } : {}),
    enabled: options.enabled ?? true,
  };
}

function makeHostServerConfig(
  overrides: Partial<NonNullable<ResolveDeliveryRouteInput["hostServerConfig"]>> = {},
) {
  return {
    pavraHost: {
      role: "coordinator" as const,
      id: HOST_MACHINE_ID,
      name: "Spark",
      relayOrigin: pavraRelayOrigin("wss://relay.example", HOST_KEY),
      taskProgress: true as const,
      sideChatTasks: true as const,
      routines: true as const,
      deliveries: true as const,
    },
    ...overrides,
  };
}

function makeMemberCandidate(
  overrides: Partial<DeliveryEnvironmentCandidate> & {
    readonly label?: string;
    readonly httpBaseUrl?: string;
    readonly alternateUrls?: readonly string[];
    readonly enabled?: boolean;
  } = {},
): DeliveryEnvironmentCandidate {
  const environmentId = overrides.environmentId ?? MEMBER_ENV;
  const httpBaseUrl = overrides.httpBaseUrl ?? pavraRelayOrigin("wss://relay.example", MEMBER_KEY);
  return {
    environmentId,
    entry:
      overrides.entry ??
      makeEntry(environmentId, overrides.label ?? "Mac", httpBaseUrl, {
        ...(overrides.enabled === undefined ? {} : { enabled: overrides.enabled }),
        ...(overrides.alternateUrls ? { alternateUrls: overrides.alternateUrls } : {}),
      }),
    connection: overrides.connection ?? { phase: "connected" },
    serverConfig:
      "serverConfig" in overrides
        ? (overrides.serverConfig ?? null)
        : {
            pavraMemberId: MEMBER_MACHINE_ID,
            pavraMachine: {
              role: "member",
              id: MEMBER_MACHINE_ID,
              name: "Mac",
              supervisorThreadId: SUPERVISOR_THREAD,
              directDeliveries: true,
            },
          },
    memberReadPermission: overrides.memberReadPermission ?? "granted",
  };
}

function makeSessionResult(
  scopes: readonly AuthEnvironmentScope[],
): AsyncResult.AsyncResult<AuthSessionState, unknown> {
  return AsyncResult.success({
    authenticated: true,
    sessionId: "sess-1",
    scopes: [...scopes],
    authMode: "token",
  } as unknown as AuthSessionState);
}

async function sha256Hex(payload: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(payload));
  return Hex.encode(new Uint8Array(digest));
}

async function makeFile(
  payload: Uint8Array,
  overrides: Partial<PavraTaskDelivery> = {},
): Promise<PavraTaskDelivery> {
  return {
    id: DELIVERY_ID,
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: payload.byteLength,
    sha256: await sha256Hex(payload),
    ...overrides,
  };
}

describe("deliveryRoute", () => {
  it("resolves task machineId strictly and flags mismatches or malformed values", () => {
    expect(
      resolveTaskMachineId({
        summaryMachineId: MEMBER_MACHINE_ID,
        detailsMachineId: MEMBER_MACHINE_ID,
      }),
    ).toEqual({ ok: true, machineId: MEMBER_MACHINE_ID });
    expect(resolveTaskMachineId({ detailsMachineId: MEMBER_MACHINE_ID })).toEqual({
      ok: true,
      machineId: MEMBER_MACHINE_ID,
    });
    expect(resolveTaskMachineId({})).toEqual({ ok: true, machineId: null });
    expect(
      resolveTaskMachineId({
        summaryMachineId: MEMBER_MACHINE_ID,
        detailsMachineId: OTHER_MACHINE_ID,
      }),
    ).toEqual({ ok: false, machineId: null });
    expect(resolveTaskMachineId({ detailsMachineId: "not-a-hex-id" })).toEqual({
      ok: false,
      machineId: null,
    });
    expect(
      readTaskDetailsMachineId({
        id: TASK_ID,
        text: "Run",
        result: "Done",
        workers: [],
        machineId: MEMBER_MACHINE_ID,
      }),
    ).toBe(MEMBER_MACHINE_ID);
  });

  it("extracts member permission status accurately from session results", () => {
    expect(memberDeliveryPermissionStatus(AsyncResult.initial())).toBe("pending");
    expect(memberDeliveryPermissionStatus(makeSessionResult(FULL_SCOPES))).toBe("granted");
    expect(
      memberDeliveryPermissionStatus(
        makeSessionResult([AuthOrchestrationReadScope, AuthFilesystemReadScope]),
      ),
    ).toBe("denied");
    expect(
      memberDeliveryPermissionStatus(
        AsyncResult.failure(
          Cause.fail(
            new RemoteEnvironmentAuthUndeclaredStatusError({
              status: 403,
              requestUrl: "https://member.example/api/auth/session",
            }),
          ),
        ),
      ),
    ).toBe("denied");
    expect(
      memberDeliveryPermissionStatus(
        AsyncResult.failure(
          Cause.fail(
            new RemoteEnvironmentAuthUndeclaredStatusError({
              status: 503,
              requestUrl: "https://member.example/api/auth/session",
            }),
          ),
        ),
      ),
    ).toBe("pending");
  });

  it("prefers direct download for a strictly matched, connected, permitted, capable member", () => {
    const member = makeMemberCandidate();
    const route = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostServerConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      environments: [member],
    });

    expect(route).toEqual({
      kind: "direct",
      hostEnvironmentId: HOST_ENV,
      memberEnvironmentId: MEMBER_ENV,
      machineId: MEMBER_MACHINE_ID,
      canSaveHostCopy: true,
    });
    expect(canStartDeliveryMode(route, "direct")).toBe(true);
    expect(canStartDeliveryMode(route, "host-copy")).toBe(true);
    expect(canStartDeliveryMode(route, "relay")).toBe(false);

    // Cross-chat hub reads route via coordinator-mediated relay so side-chat deletion revokes immediately.
    const crossChatRoute = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostServerConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      crossChatTask: true,
      environments: [member],
    });
    expect(crossChatRoute).toEqual({
      kind: "relay-choice",
      reason: "member-unpaired",
      hostEnvironmentId: HOST_ENV,
      memberEnvironmentId: null,
      machineId: MEMBER_MACHINE_ID,
      canSaveHostCopy: false,
    });
    expect(canStartDeliveryMode(crossChatRoute, "direct")).toBe(false);
    expect(canStartDeliveryMode(crossChatRoute, "relay")).toBe(true);
    expect(canStartDeliveryMode(crossChatRoute, "host-copy")).toBe(false);
  });

  it("keeps a member refusal across remount and disconnect until the file succeeds directly", async () => {
    const registry = AtomRegistry.make();
    const threadRef = { environmentId: HOST_ENV, threadId: MAIN_THREAD };
    const frame = { threadId: MAIN_THREAD, taskId: TASK_ID, deliveryId: DELIVERY_ID, offset: 0 };
    const request = {
      ticket: {
        scope: SCOPE_1,
        signature: SIG_1,
        machineId: MEMBER_MACHINE_ID,
        taskId: TASK_ID,
        deliveryId: DELIVERY_ID,
        sha256: "e".repeat(64),
        expiresAt: 100_000,
      },
      offset: 0,
    };
    const signal = new AbortController().signal;
    const fetchDelivery = vi.fn(async ({ input }: { input: PavraFetchDelivery }) =>
      AsyncResult.success({ ...input, data: "YQ==" }),
    );
    const open = (error: unknown) =>
      createRpcCommands({
        registry,
        threadRef,
        fetchDelivery,
        authorize: async () => AsyncResult.success(request.ticket),
        readMember: async () => AsyncResult.failure(Cause.fail(error)),
      });
    try {
      const transient = open(new Error("connection lost"));
      await expect(transient.readMember(MEMBER_ENV, request, signal)).rejects.toThrow();
      await transient.fetchDelivery(HOST_ENV, frame, signal);
      expect(registry.get(refusedDeliveriesAtom).size).toBe(0);
      for (const refusal of [
        new EnvironmentAuthorizationError({
          message: "denied",
          requiredScope: AuthFilesystemReadScope,
        }),
        new OrchestrationDispatchCommandError({ message: "unavailable" }),
      ]) {
        await expect(open(refusal).readMember(MEMBER_ENV, request, signal)).rejects.toThrow();
        const reopened = open(null);
        fetchDelivery.mockClear();
        await expect(reopened.fetchDelivery(HOST_ENV, frame, signal)).rejects.toThrow();
        await expect(
          reopened.fetchDelivery(HOST_ENV, { ...frame, saveCopy: true }, signal),
        ).rejects.toThrow();
        expect(fetchDelivery).not.toHaveBeenCalled();
        await reopened.fetchDelivery(HOST_ENV, { ...frame, deliveryId: "9".repeat(64) }, signal);
        expect(
          registry
            .get(refusedDeliveriesAtom)
            .has(deliveryRefusalKey({ ...threadRef, threadId: SIDE_THREAD }, TASK_ID, DELIVERY_ID)),
        ).toBe(false);
        clearDeliveryRefusal(registry, deliveryRefusalKey(threadRef, TASK_ID, DELIVERY_ID));
        await reopened.fetchDelivery(HOST_ENV, frame, signal);
        expect(fetchDelivery).toHaveBeenCalledTimes(2);
      }
    } finally {
      registry.dispose();
    }
  });

  it("binds an explicit host copy to a fresh read of the selected member file and its original route", async () => {
    const payload = new TextEncoder().encode("authorized file");
    const file = await makeFile(payload);
    const route = {
      kind: "direct",
      hostEnvironmentId: HOST_ENV,
      memberEnvironmentId: MEMBER_ENV,
      machineId: MEMBER_MACHINE_ID,
      canSaveHostCopy: true,
    } as const;
    const offline = { ...route, kind: "relay-choice", reason: "member-offline" } as const;
    expect(deliveryFileActions(offline, true)).toEqual({ primaryMode: null, canCopy: false });
    expect(deliveryFileActions(offline, false)).toEqual({ primaryMode: "relay", canCopy: true });
    expect(deliveryFileActions(route, true)).toEqual({ primaryMode: "direct", canCopy: false });
    expect(deliveryFileActions(route, false)).toEqual({ primaryMode: "direct", canCopy: true });
    const signal = new AbortController().signal;
    const data = Base64.encode(payload);
    const fetchDelivery = vi.fn(async (_env: EnvironmentId, request: PavraFetchDelivery) => ({
      ...request,
      data,
    }));
    let connected = true;
    const reader = (disconnect: boolean) =>
      createDeliveryTransferReader({
        threadRef: { environmentId: HOST_ENV, threadId: MAIN_THREAD },
        taskId: TASK_ID,
        file,
        route,
        mode: "host-copy",
        signal,
        now: () => 10_000,
        checkContext: () => isExpectedLiveRoute(connected ? route : offline, "host-copy", route),
        commands: {
          authorize: async (_, request) => ({
            ...request,
            scope: SCOPE_1,
            signature: SIG_1,
            machineId: MEMBER_MACHINE_ID,
            sha256: file.sha256,
            expiresAt: 100_000,
          }),
          readMember: async (env, { ticket, offset }) => {
            expect(env).toBe(MEMBER_ENV);
            expect(ticket.deliveryId).toBe(file.id);
            expect(fetchDelivery).not.toHaveBeenCalled();
            if (disconnect) connected = false;
            return {
              scope: ticket.scope,
              taskId: ticket.taskId,
              deliveryId: ticket.deliveryId,
              offset,
              data,
            };
          },
          fetchDelivery,
        },
      });
    const frame = { threadId: MAIN_THREAD, taskId: TASK_ID, deliveryId: DELIVERY_ID, offset: 0 };
    await expect(reader(true)!.read(frame)).rejects.toThrow();
    expect(fetchDelivery).not.toHaveBeenCalled();
    connected = true;
    expect((await reader(false)!.read(frame)).data).toBe(data);
    expect(fetchDelivery).toHaveBeenCalledWith(HOST_ENV, { ...frame, saveCopy: true }, signal);
    expect(isExpectedLiveRoute(route, "host-copy", offline)).toBe(false);
    expect(
      isExpectedLiveRoute({ ...route, memberEnvironmentId: OTHER_ENV }, "host-copy", route),
    ).toBe(false);
  });

  it("never matches a member by machine name or label when machineId differs", () => {
    const wrongMemberSameName = makeMemberCandidate({
      environmentId: OTHER_ENV,
      label: "Mac",
      httpBaseUrl: pavraRelayOrigin("wss://relay.example", OTHER_KEY),
      serverConfig: {
        pavraMemberId: OTHER_MACHINE_ID,
        pavraMachine: {
          role: "member",
          id: OTHER_MACHINE_ID,
          name: "Mac",
          supervisorThreadId: SUPERVISOR_THREAD,
          directDeliveries: true,
        },
      },
    });

    expect(
      findMatchedMemberEnvironmentIds({
        hostEnvironmentId: HOST_ENV,
        taskMachineId: MEMBER_MACHINE_ID,
        environments: [wrongMemberSameName],
      }),
    ).toEqual([]);

    const route = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostServerConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      environments: [wrongMemberSameName],
    });
    expect(route).toEqual({
      kind: "relay-choice",
      reason: "member-unpaired",
      hostEnvironmentId: HOST_ENV,
      memberEnvironmentId: null,
      machineId: MEMBER_MACHINE_ID,
      canSaveHostCopy: true,
    });
  });

  it("denies and never falls back to assistant host or saveCopy when a matched member lacks permission or capability", () => {
    const deniedByPavraMemberIdOnly = makeMemberCandidate({
      serverConfig: { pavraMemberId: MEMBER_MACHINE_ID },
      memberReadPermission: "pending",
    });
    const deniedByScope = makeMemberCandidate({
      memberReadPermission: "denied",
    });
    const deniedByMissingCapability = makeMemberCandidate({
      serverConfig: {
        pavraMemberId: MEMBER_MACHINE_ID,
        pavraMachine: {
          role: "member",
          id: MEMBER_MACHINE_ID,
          name: "Mac",
          supervisorThreadId: SUPERVISOR_THREAD,
        },
      },
      memberReadPermission: "granted",
    });
    const deniedByBlockedAuth = makeMemberCandidate({
      connection: { phase: "error" },
      serverConfig: null,
      memberReadPermission: "pending",
    });
    const deniedByAwaitingApproval = makeMemberCandidate({
      connection: { phase: "reconnecting", awaitingApproval: true },
      serverConfig: null,
      memberReadPermission: "pending",
    });
    const deniedPreviouslyThenOffline = makeMemberCandidate({
      connection: { phase: "offline" },
      serverConfig: { pavraMemberId: MEMBER_MACHINE_ID },
      memberReadPermission: "denied",
    });

    for (const candidate of [
      deniedByPavraMemberIdOnly,
      deniedByScope,
      deniedByMissingCapability,
      deniedByBlockedAuth,
      deniedByAwaitingApproval,
      deniedPreviouslyThenOffline,
    ]) {
      const route = resolveDeliveryRoute({
        catalogReady: true,
        hostEnvironmentId: HOST_ENV,
        hostCanAuthorize: true,
        hostCanFetch: true,
        hostServerConfig: makeHostServerConfig(),
        taskMachineId: MEMBER_MACHINE_ID,
        environments: [candidate],
      });
      expect(route.kind).toBe("denied");
      expect(route.canSaveHostCopy).toBe(false);
      expect(canStartDeliveryMode(route, "direct")).toBe(false);
      expect(canStartDeliveryMode(route, "relay")).toBe(false);
      expect(canStartDeliveryMode(route, "host-copy")).toBe(false);
    }

    // Even if a duplicate offline entry exists, a connected denial still wins.
    const offlineCopy = makeMemberCandidate({
      environmentId: MEMBER_ENV_2,
      connection: { phase: "offline" },
      serverConfig: null,
      memberReadPermission: "pending",
    });
    const duplicateRoute = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostServerConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      environments: [offlineCopy, deniedByPavraMemberIdOnly],
    });
    expect(duplicateRoute.kind).toBe("denied");
    expect(duplicateRoute.canSaveHostCopy).toBe(false);
  });

  it("waits until catalog and initial connections are ready before offering explicit relay choice for offline or unpaired members", () => {
    const offlineViaAlternateRelay = makeMemberCandidate({
      httpBaseUrl: "http://192.168.1.50:3773",
      alternateUrls: [pavraRelayOrigin("wss://relay.example", MEMBER_KEY)],
      connection: { phase: "reconnecting" },
      serverConfig: null,
      memberReadPermission: "pending",
    });
    expect(savedPavraHostIds(offlineViaAlternateRelay.entry).has(MEMBER_MACHINE_ID)).toBe(true);

    // Not ready yet: stays resolving, never offers relay prematurely.
    expect(
      resolveDeliveryRoute({
        catalogReady: false,
        hostEnvironmentId: HOST_ENV,
        hostCanAuthorize: true,
        hostCanFetch: true,
        hostServerConfig: makeHostServerConfig(),
        taskMachineId: MEMBER_MACHINE_ID,
        environments: [offlineViaAlternateRelay],
      }),
    ).toEqual({ kind: "resolving", canSaveHostCopy: false });

    // Initial first connect on a non-relay LAN environment: stays resolving until settled.
    const unidentifiedLanConnecting = makeMemberCandidate({
      environmentId: OTHER_ENV,
      httpBaseUrl: "http://192.168.1.50:3773",
      connection: { phase: "connecting" },
      serverConfig: null,
      memberReadPermission: "pending",
    });
    expect(
      resolveDeliveryRoute({
        catalogReady: true,
        hostEnvironmentId: HOST_ENV,
        hostCanAuthorize: true,
        hostCanFetch: true,
        hostServerConfig: makeHostServerConfig(),
        taskMachineId: MEMBER_MACHINE_ID,
        environments: [unidentifiedLanConnecting],
      }),
    ).toEqual({ kind: "resolving", canSaveHostCopy: false });

    // Matched offline member after catalogReady: explicit relay choice allowed.
    const offlineRoute = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostServerConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      environments: [offlineViaAlternateRelay],
    });
    expect(offlineRoute).toEqual({
      kind: "relay-choice",
      reason: "member-offline",
      hostEnvironmentId: HOST_ENV,
      memberEnvironmentId: MEMBER_ENV,
      machineId: MEMBER_MACHINE_ID,
      canSaveHostCopy: true,
    });
    expect(canStartDeliveryMode(offlineRoute, "relay")).toBe(true);
    expect(canStartDeliveryMode(offlineRoute, "host-copy")).toBe(true);
    expect(canStartDeliveryMode(offlineRoute, "direct")).toBe(false);

    // A coordinator cannot issue a delivery to itself, including for old task references.
    const localRoute = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostServerConfig(),
      taskMachineId: HOST_MACHINE_ID,
      environments: [],
    });
    expect(localRoute).toMatchObject({
      kind: "denied",
      reason: "machine-mismatch",
      canSaveHostCopy: false,
    });

    // A missing machine identity cannot be treated as evidence that a device is unpaired.
    const unknownRoute = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostServerConfig(),
      taskMachineId: null,
      environments: [],
    });
    expect(unknownRoute).toMatchObject({
      kind: "denied",
      reason: "machine-mismatch",
      canSaveHostCopy: false,
    });

    // Machine ID mismatch or missing host permission denies everything.
    expect(
      resolveDeliveryRoute({
        catalogReady: true,
        hostEnvironmentId: HOST_ENV,
        hostCanAuthorize: true,
        hostCanFetch: true,
        hostServerConfig: makeHostServerConfig(),
        taskMachineId: MEMBER_MACHINE_ID,
        taskMachineIdMismatch: true,
        environments: [makeMemberCandidate()],
      }).kind,
    ).toBe("denied");
    expect(
      resolveDeliveryRoute({
        catalogReady: true,
        hostEnvironmentId: HOST_ENV,
        hostCanAuthorize: false,
        hostCanFetch: true,
        hostServerConfig: makeHostServerConfig(),
        taskMachineId: MEMBER_MACHINE_ID,
        environments: [makeMemberCandidate()],
      }).kind,
    ).toBe("denied");
  });

  it("strictly validates direct delivery tickets for machine, task, delivery, digest, signature, and expiry", () => {
    const nowMs = 1_000_000;
    const sha = "e".repeat(64);
    const validTicket: PavraDeliveryTicket = {
      scope: SCOPE_1,
      machineId: MEMBER_MACHINE_ID,
      taskId: TASK_ID,
      deliveryId: DELIVERY_ID,
      sha256: sha,
      expiresAt: nowMs + PAVRA_DELIVERY_TICKET_LIFETIME_MS,
      signature: SIG_1,
    };
    const expected = {
      machineId: MEMBER_MACHINE_ID,
      taskId: TASK_ID,
      deliveryId: DELIVERY_ID,
      sha256: sha,
      nowMs,
    };

    expect(validateDeliveryTicket(validTicket, expected)).toEqual(validTicket);
    expect(
      validateDeliveryTicket({ ...validTicket, machineId: OTHER_MACHINE_ID }, expected),
    ).toBeNull();
    expect(validateDeliveryTicket({ ...validTicket, taskId: "f".repeat(64) }, expected)).toBeNull();
    expect(
      validateDeliveryTicket({ ...validTicket, deliveryId: "f".repeat(64) }, expected),
    ).toBeNull();
    expect(validateDeliveryTicket({ ...validTicket, sha256: "f".repeat(64) }, expected)).toBeNull();
    expect(validateDeliveryTicket({ ...validTicket, signature: "" }, expected)).toBeNull();
    expect(
      validateDeliveryTicket({ ...validTicket, signature: "INVALID_SIGNATURE" }, expected),
    ).toBeNull();
    expect(
      validateDeliveryTicket({ ...validTicket, signature: "A".repeat(64) }, expected),
    ).toBeNull();
    expect(validateDeliveryTicket({ ...validTicket, scope: "short" }, expected)).toBeNull();
    expect(validateDeliveryTicket({ ...validTicket, expiresAt: nowMs }, expected)).toBeNull();
    expect(validateDeliveryTicket({ ...validTicket, expiresAt: nowMs - 1 }, expected)).toBeNull();
    expect(
      validateDeliveryTicket(
        { ...validTicket, expiresAt: nowMs + PAVRA_DELIVERY_TICKET_MAX_FUTURE_MS + 1 },
        expected,
      ),
    ).toBeNull();
  });

  it("streams direct member chunks with proactive ticket renewal and clears tickets after completion", async () => {
    const payload = new TextEncoder().encode("chunk-one|chunk-two|chunk-three");
    const file = await makeFile(payload);
    let clockMs = 1_000_000;
    const authCalls: PavraAuthorizeDelivery[] = [];
    const readCalls: PavraReadMemberDelivery[] = [];

    const reader = createDirectDeliveryReader({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      machineId: MEMBER_MACHINE_ID,
      file,
      signal: new AbortController().signal,
      checkContext: () => true,
      now: () => clockMs,
      authorize: async (input) => {
        authCalls.push(input);
        const isFirst = authCalls.length === 1;
        return {
          scope: isFirst ? SCOPE_1 : SCOPE_2,
          machineId: MEMBER_MACHINE_ID,
          taskId: TASK_ID,
          deliveryId: file.id,
          sha256: file.sha256,
          expiresAt: clockMs + PAVRA_DELIVERY_TICKET_LIFETIME_MS,
          signature: isFirst ? SIG_1 : SIG_2,
        };
      },
      readMember: async (input) => {
        readCalls.push(input);
        const slice = payload.subarray(input.offset, input.offset + 10);
        // Advance clock past renewal threshold before chunk 3.
        if (readCalls.length === 2) {
          clockMs += PAVRA_DELIVERY_TICKET_LIFETIME_MS - 15_000;
        }
        return {
          scope: input.ticket.scope,
          taskId: input.ticket.taskId,
          deliveryId: input.ticket.deliveryId,
          offset: input.offset,
          data: Base64.encode(slice),
        };
      },
    });

    const written: Uint8Array[] = [];
    try {
      await retrieveDelivery({
        threadId: MAIN_THREAD,
        taskId: TASK_ID,
        file,
        signal: new AbortController().signal,
        read: reader.read,
        write: (bytes) => {
          written.push(new Uint8Array(bytes));
        },
      });
    } finally {
      reader.clear();
    }

    expect(authCalls).toHaveLength(2);
    expect(readCalls.map((call) => call.offset)).toEqual([0, 10, 20, 30]);
    expect(readCalls[0]?.ticket.scope).toBe(SCOPE_1);
    expect(readCalls[1]?.ticket.scope).toBe(SCOPE_1);
    expect(readCalls[2]?.ticket.scope).toBe(SCOPE_2);
    expect(readCalls[3]?.ticket.scope).toBe(SCOPE_2);
    expect(Buffer.concat(written)).toEqual(Buffer.from(payload));
  });

  it("rejects mismatched member chunk scope/offset, bad signatures, expired tickets, and context changes without fallback", async () => {
    const payload = new TextEncoder().encode("direct-secret-bytes");
    const file = await makeFile(payload);
    const nowMs = 2_000_000;
    const validTicket: PavraDeliveryTicket = {
      scope: SCOPE_1,
      machineId: MEMBER_MACHINE_ID,
      taskId: TASK_ID,
      deliveryId: file.id,
      sha256: file.sha256,
      expiresAt: nowMs + PAVRA_DELIVERY_TICKET_LIFETIME_MS,
      signature: SIG_1,
    };
    const hostFallbackSpy = vi.fn();

    // Bad member chunk scope fails immediately.
    const badScopeReader = createDirectDeliveryReader({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      machineId: MEMBER_MACHINE_ID,
      file,
      signal: new AbortController().signal,
      checkContext: () => true,
      now: () => nowMs,
      authorize: async () => validTicket,
      readMember: async (): Promise<PavraMemberDeliveryChunk> => ({
        scope: SCOPE_2,
        taskId: TASK_ID,
        deliveryId: file.id,
        offset: 0,
        data: Base64.encode(payload),
      }),
    });
    await expect(
      retrieveDelivery({
        threadId: MAIN_THREAD,
        taskId: TASK_ID,
        file,
        signal: new AbortController().signal,
        read: badScopeReader.read,
        write: () => {},
      }),
    ).rejects.toThrow();

    // Member rejecting a bad signature fails without invoking any host fallback.
    const memberDeniedReader = createDirectDeliveryReader({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      machineId: MEMBER_MACHINE_ID,
      file,
      signal: new AbortController().signal,
      checkContext: () => true,
      now: () => nowMs,
      authorize: async () => validTicket,
      readMember: async () => {
        throw new Error("This file is unavailable for this conversation or machine.");
      },
    });
    await expect(
      retrieveDelivery({
        threadId: MAIN_THREAD,
        taskId: TASK_ID,
        file,
        signal: new AbortController().signal,
        read: memberDeniedReader.read,
        write: () => {},
      }),
    ).rejects.toThrow();
    expect(hostFallbackSpy).not.toHaveBeenCalled();

    // Ticket with malformed signature never even calls readMember.
    const readMemberSpy = vi.fn();
    const badSigReader = createDirectDeliveryReader({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      machineId: MEMBER_MACHINE_ID,
      file,
      signal: new AbortController().signal,
      checkContext: () => true,
      now: () => nowMs,
      authorize: async () => ({ ...validTicket, signature: "bad" }),
      readMember: readMemberSpy,
    });
    await expect(
      retrieveDelivery({
        threadId: MAIN_THREAD,
        taskId: TASK_ID,
        file,
        signal: new AbortController().signal,
        read: badSigReader.read,
        write: () => {},
      }),
    ).rejects.toThrow();
    expect(readMemberSpy).not.toHaveBeenCalled();

    // Context switch mid-transfer aborts after authorize before reading member.
    let contextActive = true;
    const switchedReader = createDirectDeliveryReader({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      machineId: MEMBER_MACHINE_ID,
      file,
      signal: new AbortController().signal,
      checkContext: () => contextActive,
      now: () => nowMs,
      authorize: async () => {
        contextActive = false;
        return validTicket;
      },
      readMember: readMemberSpy,
    });
    await expect(
      retrieveDelivery({
        threadId: MAIN_THREAD,
        taskId: TASK_ID,
        file,
        signal: new AbortController().signal,
        read: switchedReader.read,
        write: () => {},
      }),
    ).rejects.toThrow();
    expect(readMemberSpy).not.toHaveBeenCalled();
  });

  it("omits saveCopy by default on relay, sets saveCopy:true only when explicitly requested, and rejects cross-chat frames", async () => {
    const payload = new TextEncoder().encode("relayed-file-body");
    const file = await makeFile(payload);
    const defaultRequests: PavraFetchDelivery[] = [];

    const defaultReader = createRelayDeliveryReader({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      file,
      saveCopy: false,
      signal: new AbortController().signal,
      checkContext: () => true,
      fetchDelivery: async (input): Promise<PavraDeliveryChunk> => {
        defaultRequests.push(input);
        return {
          threadId: input.threadId,
          taskId: input.taskId,
          deliveryId: input.deliveryId,
          offset: input.offset,
          data: Base64.encode(payload),
        };
      },
    });
    await retrieveDelivery({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      file,
      signal: new AbortController().signal,
      read: defaultReader.read,
      write: () => {},
    });
    expect(defaultRequests).toHaveLength(1);
    expect(Object.hasOwn(defaultRequests[0]!, "saveCopy")).toBe(false);

    const copyRequests: PavraFetchDelivery[] = [];
    const copyReader = createRelayDeliveryReader({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      file,
      saveCopy: true,
      signal: new AbortController().signal,
      checkContext: () => true,
      fetchDelivery: async (input): Promise<PavraDeliveryChunk> => {
        copyRequests.push(input);
        return {
          threadId: input.threadId,
          taskId: input.taskId,
          deliveryId: input.deliveryId,
          offset: input.offset,
          data: Base64.encode(payload),
        };
      },
    });
    await retrieveDelivery({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      file,
      signal: new AbortController().signal,
      read: copyReader.read,
      write: () => {},
    });
    expect(copyRequests).toEqual([
      {
        threadId: MAIN_THREAD,
        taskId: TASK_ID,
        deliveryId: file.id,
        offset: 0,
        saveCopy: true,
      },
    ]);

    // Cross-chat frame (different threadId) is rejected.
    const crossChatReader = createRelayDeliveryReader({
      threadId: MAIN_THREAD,
      taskId: TASK_ID,
      file,
      saveCopy: false,
      signal: new AbortController().signal,
      checkContext: () => true,
      fetchDelivery: async (input): Promise<PavraDeliveryChunk> => ({
        threadId: SIDE_THREAD,
        taskId: input.taskId,
        deliveryId: input.deliveryId,
        offset: input.offset,
        data: Base64.encode(payload),
      }),
    });
    await expect(
      retrieveDelivery({
        threadId: MAIN_THREAD,
        taskId: TASK_ID,
        file,
        signal: new AbortController().signal,
        read: crossChatReader.read,
        write: () => {},
      }),
    ).rejects.toThrow();
  });

  it("changes deliveryContextScopeKey on environment, chat, task, machine, permission denial, or target member changes", () => {
    const directRoute = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostServerConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      environments: [makeMemberCandidate()],
    });
    const deniedRoute = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostServerConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      environments: [makeMemberCandidate({ memberReadPermission: "denied" })],
    });
    const otherDirectRoute = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostServerConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      environments: [makeMemberCandidate({ environmentId: MEMBER_ENV_2 })],
    });
    const offlineRoute = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostServerConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      environments: [
        makeMemberCandidate({
          connection: { phase: "offline" },
          serverConfig: null,
          memberReadPermission: "pending",
        }),
      ],
    });

    const base = deliveryContextScopeKey({
      threadRef: { environmentId: HOST_ENV, threadId: MAIN_THREAD },
      taskId: TASK_ID,
      machineId: MEMBER_MACHINE_ID,
      route: directRoute,
    });
    expect(
      deliveryContextScopeKey({
        threadRef: { environmentId: OTHER_ENV, threadId: MAIN_THREAD },
        taskId: TASK_ID,
        machineId: MEMBER_MACHINE_ID,
        route: directRoute,
      }),
    ).not.toBe(base);
    expect(
      deliveryContextScopeKey({
        threadRef: { environmentId: HOST_ENV, threadId: SIDE_THREAD },
        taskId: TASK_ID,
        machineId: MEMBER_MACHINE_ID,
        route: directRoute,
      }),
    ).not.toBe(base);
    expect(
      deliveryContextScopeKey({
        threadRef: { environmentId: HOST_ENV, threadId: MAIN_THREAD },
        taskId: "f".repeat(64),
        machineId: MEMBER_MACHINE_ID,
        route: directRoute,
      }),
    ).not.toBe(base);
    expect(
      deliveryContextScopeKey({
        threadRef: { environmentId: HOST_ENV, threadId: MAIN_THREAD },
        taskId: TASK_ID,
        machineId: OTHER_MACHINE_ID,
        route: directRoute,
      }),
    ).not.toBe(base);
    expect(
      deliveryContextScopeKey({
        threadRef: { environmentId: HOST_ENV, threadId: MAIN_THREAD },
        taskId: TASK_ID,
        machineId: MEMBER_MACHINE_ID,
        route: deniedRoute,
      }),
    ).not.toBe(base);
    expect(
      deliveryContextScopeKey({
        threadRef: { environmentId: HOST_ENV, threadId: MAIN_THREAD },
        taskId: TASK_ID,
        machineId: MEMBER_MACHINE_ID,
        route: otherDirectRoute,
      }),
    ).not.toBe(base);
    expect(
      deliveryContextScopeKey({
        threadRef: { environmentId: HOST_ENV, threadId: MAIN_THREAD },
        taskId: TASK_ID,
        machineId: MEMBER_MACHINE_ID,
        route: offlineRoute,
      }),
    ).not.toBe(base);
  });

  it("supports direct delivery for supervisor-less pavraNode members and coordinator-local direct worker tasks", () => {
    const nodeMember = makeMemberCandidate({
      serverConfig: {
        pavraMemberId: MEMBER_MACHINE_ID,
        pavraNode: {
          role: "member",
          id: MEMBER_MACHINE_ID,
          name: "Mac",
          relayOrigin: pavraRelayOrigin("wss://relay.example", MEMBER_KEY),
          directWorkers: true,
          machineNotes: true,
          directDeliveries: true,
        },
      },
    });
    const hostWithDirectWorkers = makeHostServerConfig({
      pavraHost: {
        ...makeHostServerConfig().pavraHost!,
        directWorkers: true,
        machineNotes: true,
      },
    });

    expect(
      resolveDeliveryRoute({
        catalogReady: true,
        hostEnvironmentId: HOST_ENV,
        hostCanAuthorize: true,
        hostCanFetch: true,
        hostServerConfig: hostWithDirectWorkers,
        taskMachineId: MEMBER_MACHINE_ID,
        environments: [nodeMember],
      }),
    ).toEqual({
      kind: "direct",
      hostEnvironmentId: HOST_ENV,
      memberEnvironmentId: MEMBER_ENV,
      machineId: MEMBER_MACHINE_ID,
      canSaveHostCopy: true,
    });

    const localRoute = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: hostWithDirectWorkers,
      taskMachineId: HOST_MACHINE_ID,
      environments: [nodeMember],
    });
    expect(localRoute).toEqual({
      kind: "relay-choice",
      reason: "member-unpaired",
      hostEnvironmentId: HOST_ENV,
      memberEnvironmentId: null,
      machineId: HOST_MACHINE_ID,
      canSaveHostCopy: false,
    });
    expect(canStartDeliveryMode(localRoute, "relay")).toBe(true);
    expect(canStartDeliveryMode(localRoute, "host-copy")).toBe(false);
  });
});
