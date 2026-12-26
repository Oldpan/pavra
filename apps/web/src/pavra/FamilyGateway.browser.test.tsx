import { RegistryContext } from "@effect/atom-react";
import {
  BearerConnectionTarget,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { PavraFamilyError } from "@t3tools/client-runtime/pavra/family";
import type { FamilyCoordinatorHost } from "@t3tools/client-runtime/pavra/familyHosts";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PavraFamilyMember } from "@t3tools/contracts/pavraFamily";
import {
  pavraFamilyProviderInstanceId,
  type PavraFamilyGatewayAdminInput,
  type PavraFamilyGatewayAdminResult,
  type PavraFamilyGatewayChannelAdmin,
  type PavraFamilyGatewayLocalInput,
  type PavraFamilyGatewayLocalResult,
} from "@t3tools/contracts/pavraFamilyGateway";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerProvider } from "@t3tools/contracts/server";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { GTProvider, setLocale } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { ProviderInstanceDetail } from "~/components/settings/ProviderInstanceDetail";
import { Button } from "~/components/ui/button";
import { ToastProvider } from "~/components/ui/toast";
import { environmentCatalog } from "~/connection/catalog";
import { desktopLocalConnectionId } from "~/connection/desktopLocal";
import { connectionAtomRuntime } from "~/connection/runtime";
import "~/index.css";
import { environmentPresentations } from "~/state/presentation";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentSession } from "~/state/session";
import { render } from "../../test/render";
import { FamilyGatewayAdminSection } from "./FamilyGatewayAdminSection";
import { FamilySharedModelsSection } from "./FamilyMemberPanels";
import { writeStoredFamilyLocationRaw } from "./familyStorage";
import {
  FAMILY_GATEWAY_RETRY_BACKOFF_MS,
  FamilyGatewaySyncCoordinator,
  isLocalLoopbackGatewayEnvironment,
  nextFamilyGatewayRetryDelayMs,
  resetFamilyGatewaySyncForTests,
  resolveLocalGatewayEnvironmentId,
} from "./useFamilyGatewaySync";

const FULL_ADMIN_SCOPES: readonly AuthEnvironmentScope[] = [
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
];

function makeSessionState(scopes: readonly AuthEnvironmentScope[]): AuthSessionState {
  return {
    authenticated: true,
    auth: { policy: "desktop-managed-local" },
    sessionMethod: "bearer-session-token",
    permissions: scopes,
  } as unknown as AuthSessionState;
}

const SPARK_ENV = EnvironmentId.make("env-spark-gateway");
const MEMBER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHANNEL_ID = "11111111-1111-4111-8111-111111111111";
const LOOPBACK_CHANNEL_ID = "44444444-4444-4444-8444-444444444444";
const ISO_NOW = "2026-12-19T12:00:00.000Z";
const TEST_RELAY_PUBLIC_KEY = noisePublicKey(new Uint8Array(32).fill(0x33));
const TEST_RELAY_ORIGIN = pavraRelayOrigin("wss://relay.example.test", TEST_RELAY_PUBLIC_KEY);
const TEST_RELAY_HOST_ID = pavraHostId(TEST_RELAY_PUBLIC_KEY);
const TEST_RELAY_FINGERPRINT = `${TEST_RELAY_HOST_ID.slice(0, 8)}…${TEST_RELAY_HOST_ID.slice(-8)}`;

const SPARK_COORDINATOR: FamilyCoordinatorHost = {
  environmentId: SPARK_ENV,
  label: "Spark",
  hostName: "Spark",
  displayName: "Spark",
  hostId: "1".repeat(64),
  hostFingerprint: "11111111…11111111",
  relayHost: null,
  legacy: false,
  chatSupported: true,
  workersSupported: true,
  gatewaySupported: true,
  status: "eligible",
};

const MEMBERS: readonly PavraFamilyMember[] = [
  {
    id: MEMBER_ID,
    name: "Alice",
    avatar: "🦊",
    joinedAt: ISO_NOW,
    devices: [{ id: "22222222-2222-4222-8222-222222222222", label: "Alice Mac", addedAt: ISO_NOW }],
  },
];

function makeGatewayRegistry(
  handler: (input: PavraFamilyGatewayAdminInput) => Promise<PavraFamilyGatewayAdminResult>,
) {
  const target = new PrimaryConnectionTarget({
    environmentId: SPARK_ENV,
    label: "Spark",
    httpBaseUrl: "https://example.test",
    wsBaseUrl: "wss://example.test",
  });
  const session = {
    client: {
      [WS_METHODS.pavraFamilyGatewayAdmin]: (input: PavraFamilyGatewayAdminInput) =>
        Effect.tryPromise({
          try: () => handler(input),
          catch: () => new PavraFamilyError({ code: "unavailable" }),
        }),
    },
  };
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_targetId, effect) =>
    SubscriptionRef.make(Option.some(session)).pipe(
      Effect.flatMap((sessionRef) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, {
          target,
          session: sessionRef,
        } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
      ),
    );
  const envRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

  const httpClient = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(request, Response.json(makeSessionState(FULL_ADMIN_SCOPES))),
    ),
  );
  const runtimeContext = Context.make(EnvironmentRegistry.EnvironmentRegistry, envRegistry).pipe(
    Context.add(HttpClient.HttpClient, httpClient),
  );
  const preparedConnection = {
    environmentId: SPARK_ENV,
    target,
    httpBaseUrl: "https://example.test",
    wsBaseUrl: "wss://example.test",
    authMode: "none" as const,
  };
  const atoms: Array<Atom.Atom<unknown>> = [];
  const seed = <A,>(atom: Atom.Atom<A>, value: A) => {
    atoms.push(atom);
    return Atom.initialValue(atom, value, { skipInitialRun: true });
  };
  const registry = AtomRegistry.make({
    initialValues: [
      seed(connectionAtomRuntime, AsyncResult.success(runtimeContext as never)),
      seed(
        environmentCatalog.catalogAtom,
        AsyncResult.success({ isReady: true, entries: new Map() }),
      ),
      seed(
        environmentSession.preparedConnectionAtom(SPARK_ENV),
        AsyncResult.success(Option.some(preparedConnection as never)),
      ),
      seed(
        environmentSession.transportSessionAtom(SPARK_ENV),
        AsyncResult.success(Option.some(session as never)),
      ),
      seed(
        environmentSession.sessionStateAtom(SPARK_ENV),
        AsyncResult.success(makeSessionState(FULL_ADMIN_SCOPES)),
      ),
    ],
  });
  const unmounts = atoms.map((atom) => registry.mount(atom));
  return {
    registry,
    [Symbol.dispose]() {
      for (const unmount of unmounts) unmount();
      registry.dispose();
    },
  };
}

describe("Family Gateway web UI", () => {
  it("lists, adds, validates selected members & loopback key transition, edits (preserving API key), toggles, and deletes shared model channels", async () => {
    setLocale("en");
    const calls: PavraFamilyGatewayAdminInput[] = [];
    let channels: PavraFamilyGatewayChannelAdmin[] = [
      {
        id: CHANNEL_ID,
        name: "Spark OpenAI",
        protocol: "openai-responses",
        targetDriver: "codex",
        upstreamBaseUrl: "https://api.openai.com/v1",
        allowLoopbackUpstream: false,
        hasApiKey: true,
        apiKeyHint: "••••4321",
        models: [{ id: "gpt-5.4" }],
        defaultModel: "gpt-5.4",
        allowedMemberIds: "all",
        rpmLimit: 30,
        dailyRequestLimit: 500,
        enabled: true,
      },
      {
        id: LOOPBACK_CHANNEL_ID,
        name: "Local Relay",
        protocol: "openai-responses",
        targetDriver: "codex",
        upstreamBaseUrl: "http://127.0.0.1:4000/v1",
        allowLoopbackUpstream: true,
        hasApiKey: false,
        apiKeyHint: null,
        models: [{ id: "gpt-5.4" }],
        defaultModel: "gpt-5.4",
        allowedMemberIds: "all",
        rpmLimit: 30,
        dailyRequestLimit: 500,
        enabled: true,
      },
    ];

    using env = makeGatewayRegistry(async (input) => {
      calls.push(input);
      switch (input.action) {
        case "list":
          break;
        case "upsert": {
          const nextId = input.id ?? "33333333-3333-4333-8333-333333333333";
          const existing = channels.find((item) => item.id === nextId);
          const nextChannel: PavraFamilyGatewayChannelAdmin = {
            id: nextId,
            name: input.name,
            protocol: input.protocol,
            targetDriver: "codex",
            upstreamBaseUrl: input.upstreamBaseUrl,
            allowLoopbackUpstream: Boolean(input.allowLoopbackUpstream),
            proxyUrl:
              input.proxyUrl === undefined
                ? (existing?.proxyUrl ?? null)
                : input.proxyUrl && input.proxyUrl.trim().length > 0
                  ? input.proxyUrl.trim()
                  : null,
            hasApiKey: Boolean(input.apiKey) || Boolean(existing?.hasApiKey),
            apiKeyHint: input.apiKey ? "••••9999" : (existing?.apiKeyHint ?? null),
            models: input.models,
            defaultModel: input.defaultModel,
            allowedMemberIds: input.allowedMemberIds,
            rpmLimit: input.rpmLimit,
            dailyRequestLimit: input.dailyRequestLimit,
            enabled: input.enabled,
          };
          channels = existing
            ? channels.map((item) => (item.id === nextId ? nextChannel : item))
            : [...channels, nextChannel];
          break;
        }
        case "setEnabled":
          channels = channels.map((item) =>
            item.id === input.channelId ? { ...item, enabled: input.enabled } : item,
          );
          break;
        case "delete":
          channels = channels.filter((item) => item.id !== input.channelId);
          break;
      }
      return {
        channels,
        usage: [
          {
            channelId: CHANNEL_ID,
            memberId: MEMBER_ID,
            model: "gpt-5.4",
            requestsToday: 4,
            requestsTotal: 17,
            lastUsedAt: ISO_NOW,
          },
        ],
      };
    });

    await using screen = await render(
      <GTProvider>
        <ToastProvider>
          <RegistryContext.Provider value={env.registry}>
            <FamilyGatewayAdminSection coordinator={SPARK_COORDINATOR} members={MEMBERS} />
          </RegistryContext.Provider>
        </ToastProvider>
      </GTProvider>,
    );

    await expect
      .element(
        screen.getByText(
          "Share OpenAI Responses API channels with approved family members. API keys stay on the coordinator and are never shared with family devices.",
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByText("Spark OpenAI")).toBeVisible();
    await expect.element(screen.getByText("••••4321")).toBeVisible();
    await expect.element(screen.getByText("Today: 4")).toBeVisible();
    await expect.element(screen.getByText("Total: 17")).toBeVisible();

    // Editing a loopback channel without a saved key -> unchecking loopback requires an API key inline.
    const editButtons = screen.getByRole("button", { name: "Edit" });
    await userEvent.click(editButtons.nth(1));
    await userEvent.click(
      page.getByText("Allow local loopback upstream (http://127.0.0.1 or http://[::1])"),
    );
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));
    await expect
      .element(
        page.getByText(
          "An API key is required when switching away from a local loopback upstream.",
        ),
      )
      .toBeVisible();
    expect(calls.filter((c) => c.action === "upsert")).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));

    // Edit existing channel leaving API key blank -> upsert omits apiKey so stored key is preserved, and setting proxyUrl saves and renders it.
    await userEvent.click(editButtons.nth(0));
    const nameInput = page.getByLabelText("Channel name");
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, "Spark OpenAI Pro");
    const proxyInput = page.getByLabelText("Local HTTP proxy (optional)");
    await userEvent.type(proxyInput, "http://192.168.0.10:7893");
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));
    await expect
      .element(
        page.getByText("Enter a local HTTP proxy URL with port, such as http://127.0.0.1:7893."),
      )
      .toBeVisible();
    await userEvent.clear(proxyInput);
    await userEvent.type(proxyInput, "http://127.0.0.1:7893");
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));

    await expect.element(screen.getByText("Spark OpenAI Pro")).toBeVisible();
    await expect.element(screen.getByText("Proxy: http://127.0.0.1:7893")).toBeVisible();
    const editCall = calls.find((call) => call.action === "upsert");
    expect(editCall).toMatchObject({
      action: "upsert",
      id: CHANNEL_ID,
      name: "Spark OpenAI Pro",
      proxyUrl: "http://127.0.0.1:7893",
    });
    expect(editCall && "apiKey" in editCall).toBe(false);

    // Clearing proxyUrl sends null and removes the proxy badge.
    await userEvent.click(screen.getByRole("button", { name: "Edit" }).nth(0));
    await userEvent.clear(page.getByLabelText("Local HTTP proxy (optional)"));
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));
    await expect.element(screen.getByText("Proxy: http://127.0.0.1:7893")).not.toBeInTheDocument();
    const clearProxyCall = calls.filter((call) => call.action === "upsert").at(-1);
    expect(clearProxyCall).toMatchObject({
      action: "upsert",
      id: CHANNEL_ID,
      proxyUrl: null,
    });

    // Toggle channel off -> calls setEnabled(false).
    await userEvent.click(screen.getByRole("switch", { name: "Enable channel Spark OpenAI Pro" }));
    await expect.element(screen.getByText("Paused")).toBeVisible();
    expect(calls.some((call) => call.action === "setEnabled" && call.enabled === false)).toBe(true);

    // Delete first channel -> confirm dialog -> removes channel.
    await userEvent.click(screen.getByRole("button", { name: "Delete" }).nth(0));
    await userEvent.click(page.getByRole("button", { name: "Delete channel" }));
    expect(calls.some((call) => call.action === "delete" && call.channelId === CHANNEL_ID)).toBe(
      true,
    );

    // Add a new channel: selecting "Selected members" with 0 members shows inline error and blocks submit.
    await userEvent.click(screen.getByRole("button", { name: "Add channel" }));
    await userEvent.type(page.getByLabelText("Channel name"), "Family Mini");
    await userEvent.type(page.getByLabelText("API key"), "sk-new-secret-9999");
    await userEvent.click(page.getByRole("button", { name: "Selected members" }));
    await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "Add channel" }));
    await expect
      .element(page.getByText("Select at least one family member, or choose All family members."))
      .toBeVisible();

    // Selecting Alice lets the save succeed and shows masked last-4 key hint.
    await userEvent.click(page.getByRole("dialog").getByText("Alice"));
    await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "Add channel" }));
    await expect.element(screen.getByText("Family Mini")).toBeVisible();
    await expect.element(screen.getByText("••••9999")).toBeVisible();
  });

  it("renders pavra-family-<uuid> ProviderInstanceDetail with coordinator origin/fingerprint, sync, and install support", async () => {
    setLocale("en");
    const onSyncFamilyGateway = vi.fn();
    const onInstallRecommended = vi.fn();
    const instanceId = pavraFamilyProviderInstanceId(CHANNEL_ID);
    expect(instanceId).toBe(`pavra-family-${CHANNEL_ID}`);
    const liveProvider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Family OpenAI · Spark",
      enabled: true,
      installed: false,
      version: null,
      status: "error",
      auth: { status: "authenticated", type: "apiKey", label: "Shared via Spark" },
      checkedAt: ISO_NOW,
      message: "Codex CLI is not installed.",
      setup: { canAuthenticate: false, canInstall: true },
      models: [
        { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    };

    await using screen = await render(
      <GTProvider>
        <ToastProvider>
          <ProviderInstanceDetail
            environmentId={SPARK_ENV}
            instanceId={instanceId}
            instance={{
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              displayName: "Family OpenAI · Spark",
            }}
            driverOption={undefined}
            provider={liveProvider}
            readOnly
            canWriteSettings
            projectOverride={undefined}
            secretSources={[]}
            account={() => (
              <Button type="button" size="xs" onClick={onInstallRecommended}>
                Install Codex
              </Button>
            )}
            managedRuntime={null}
            familyManaged
            familyGatewayOrigin={TEST_RELAY_ORIGIN}
            onSyncFamilyGateway={onSyncFamilyGateway}
            isUpdateDispatching={false}
            onUpdate={async () => false}
            onRemove={undefined}
            programActions={[]}
            onRunUpdate={undefined}
            onAcceptUrlAuth={undefined}
            hiddenModels={[]}
            favoriteModels={[]}
            modelOrder={[]}
            onHiddenModelsChange={async () => false}
            onFavoriteModelsChange={() => undefined}
            onToggleFavorite={() => undefined}
            onModelOrderChange={() => undefined}
          />
        </ToastProvider>
      </GTProvider>,
    );

    await expect.element(screen.getByText("Family shared")).toBeVisible();
    await expect.element(screen.getByText("Family OpenAI · Spark")).toBeVisible();
    await expect.element(screen.getByText("relay.example.test")).toBeVisible();
    await expect.element(screen.getByText(TEST_RELAY_FINGERPRINT)).toBeVisible();
    expect(screen.getByRole("button", { name: "Delete" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Sign in" }).query()).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Sync shared models" }));
    expect(onSyncFamilyGateway).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole("button", { name: "Install Codex" }));
    expect(onInstallRecommended).toHaveBeenCalledTimes(1);
  });

  it("renders calm unsupported state and Provider settings copy in FamilySharedModelsSection, targets only local loopback envs, and bounds retry backoff", async () => {
    setLocale("en");

    // 1. Local-only gateway environment targeting never falls back to a remote paired environment.
    const remotePrimaryId = EnvironmentId.make("env-remote-spark");
    const localDesktopId = EnvironmentId.make("env-local-mac");
    const remotePrimary = {
      environmentId: remotePrimaryId,
      entry: {
        target: new PrimaryConnectionTarget({
          environmentId: remotePrimaryId,
          label: "Remote Spark",
          httpBaseUrl: "https://spark.example.com",
          wsBaseUrl: "wss://spark.example.com",
        }),
      },
      connection: { phase: "connected" as const },
      relayManaged: false,
    };
    const relayEnv = {
      environmentId: EnvironmentId.make("env-relay"),
      entry: {
        target: new RelayConnectionTarget({
          environmentId: EnvironmentId.make("env-relay"),
          label: "Relay Host",
        }),
      },
      connection: { phase: "connected" as const },
      relayManaged: true,
    };
    const loopbackPrimary = {
      environmentId: EnvironmentId.make("env-loopback-primary"),
      entry: {
        target: new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("env-loopback-primary"),
          label: "Loopback Web",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        }),
      },
      connection: { phase: "connected" as const },
      relayManaged: false,
    };
    const desktopLocalEnv = {
      environmentId: localDesktopId,
      entry: {
        target: new BearerConnectionTarget({
          environmentId: localDesktopId,
          label: "Local Mac",
          connectionId: desktopLocalConnectionId("primary"),
        }),
      },
      connection: { phase: "connected" as const },
      relayManaged: false,
    };

    expect(isLocalLoopbackGatewayEnvironment(remotePrimary)).toBe(false);
    expect(isLocalLoopbackGatewayEnvironment(relayEnv)).toBe(false);
    expect(isLocalLoopbackGatewayEnvironment(loopbackPrimary)).toBe(true);
    expect(isLocalLoopbackGatewayEnvironment(desktopLocalEnv)).toBe(true);
    expect(resolveLocalGatewayEnvironmentId([remotePrimary, relayEnv], remotePrimaryId)).toBeNull();
    expect(
      resolveLocalGatewayEnvironmentId([remotePrimary, relayEnv, desktopLocalEnv], remotePrimaryId),
    ).toBe(localDesktopId);

    // 2. Bounded exponential backoff sequence: 5s -> 15s -> 60s -> 5m (capped).
    expect(nextFamilyGatewayRetryDelayMs(1)).toBe(FAMILY_GATEWAY_RETRY_BACKOFF_MS[0]);
    expect(nextFamilyGatewayRetryDelayMs(2)).toBe(FAMILY_GATEWAY_RETRY_BACKOFF_MS[1]);
    expect(nextFamilyGatewayRetryDelayMs(3)).toBe(FAMILY_GATEWAY_RETRY_BACKOFF_MS[2]);
    expect(nextFamilyGatewayRetryDelayMs(4)).toBe(FAMILY_GATEWAY_RETRY_BACKOFF_MS[3]);
    expect(nextFamilyGatewayRetryDelayMs(10)).toBe(FAMILY_GATEWAY_RETRY_BACKOFF_MS[3]);

    // 3. FamilySharedModelsSection renders calm unsupported copy (no alert) and "Provider settings".
    const rootRoute = createRootRoute({
      component: () => (
        <FamilySharedModelsSection
          snapshot={{
            syncing: false,
            status: null,
            errorCode: null,
            unsupported: true,
            hasFamilyLocation: true,
            localEnvironmentId: localDesktopId,
          }}
          onSyncNow={() => undefined}
        />
      ),
    });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    await using screen = await render(
      <GTProvider>
        <RouterProvider router={router} />
      </GTProvider>,
    );
    await expect
      .element(screen.getByText("Coordinator does not support shared models yet."))
      .toBeVisible();
    await expect.element(screen.getByText("Provider settings")).toBeVisible();
    expect(screen.getByRole("alert").query()).toBeNull();
  });

  it("clears stale active local gateway bridge on boot when no stored family location exists", async () => {
    setLocale("en");
    resetFamilyGatewaySyncForTests();
    writeStoredFamilyLocationRaw(null);

    const localEnvId = EnvironmentId.make("env-local-boot-clear");
    const target = new BearerConnectionTarget({
      environmentId: localEnvId,
      label: "Local Mac",
      connectionId: desktopLocalConnectionId("primary"),
    });
    const localCalls: PavraFamilyGatewayLocalInput[] = [];
    let bridgeActive = true;
    const session = {
      client: {
        [WS_METHODS.pavraFamilyGatewayLocal]: (input: PavraFamilyGatewayLocalInput) =>
          Effect.sync((): PavraFamilyGatewayLocalResult => {
            localCalls.push(input);
            if (input.action === "clear") {
              bridgeActive = false;
            }
            return {
              active: bridgeActive,
              origin: bridgeActive ? TEST_RELAY_ORIGIN : null,
              coordinatorName: bridgeActive ? "Spark" : null,
              channelCount: bridgeActive ? 1 : 0,
              syncedInstanceIds: bridgeActive ? [pavraFamilyProviderInstanceId(CHANNEL_ID)] : [],
              leaseExpiresAt: bridgeActive ? "2099-01-01T00:00:00.000Z" : null,
              lastError: null,
              needsResync: false,
              resyncNonce: 0,
            };
          }),
      },
    };
    const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_targetId, effect) =>
      SubscriptionRef.make(Option.some(session)).pipe(
        Effect.flatMap((sessionRef) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, {
            target,
            session: sessionRef,
          } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
        ),
      );
    const envRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
      run,
    } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
    const localScopes = [...FULL_ADMIN_SCOPES, AuthProvidersManageScope];
    const httpClient = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json(makeSessionState(localScopes))),
      ),
    );
    const runtimeContext = Context.make(EnvironmentRegistry.EnvironmentRegistry, envRegistry).pipe(
      Context.add(HttpClient.HttpClient, httpClient),
    );
    const preparedConnection = {
      environmentId: localEnvId,
      target,
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
      authMode: "none" as const,
    };
    const presentationEntry = {
      entry: { target, pinned: false, profile: Option.none(), routes: [] },
      connection: { phase: "connected" as const },
      serverConfig: null,
    };
    const atoms: Array<Atom.Atom<unknown>> = [];
    const seed = <A,>(atom: Atom.Atom<A>, value: A) => {
      atoms.push(atom);
      return Atom.initialValue(atom, value, { skipInitialRun: true });
    };
    const registry = AtomRegistry.make({
      initialValues: [
        seed(connectionAtomRuntime, AsyncResult.success(runtimeContext as never)),
        seed(
          environmentCatalog.catalogAtom,
          AsyncResult.success({
            isReady: true,
            entries: new Map([[localEnvId, { target, profile: Option.none(), enabled: true }]]),
          }),
        ),
        seed(
          environmentPresentations.presentationsAtom,
          new Map([[localEnvId, presentationEntry as never]]),
        ),
        seed(primaryEnvironmentIdAtom, localEnvId),
        seed(
          environmentSession.preparedConnectionAtom(localEnvId),
          AsyncResult.success(Option.some(preparedConnection as never)),
        ),
        seed(
          environmentSession.transportSessionAtom(localEnvId),
          AsyncResult.success(Option.some(session as never)),
        ),
        seed(
          environmentSession.sessionStateAtom(localEnvId),
          AsyncResult.success(makeSessionState(localScopes)),
        ),
      ],
    });
    const unmounts = atoms.map((atom) => registry.mount(atom));
    try {
      await using _screen = await render(
        <RegistryContext.Provider value={registry}>
          <FamilyGatewaySyncCoordinator />
        </RegistryContext.Provider>,
      );

      await vi.waitFor(() => {
        expect(localCalls.map((call) => call.action)).toEqual(["status", "clear"]);
      });
    } finally {
      for (const unmount of unmounts) unmount();
      registry.dispose();
      resetFamilyGatewaySyncForTests();
    }
  });
});
