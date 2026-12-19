import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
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
  EnvironmentId,
  ProviderDriverKind,
  WS_METHODS,
  pavraFamilyProviderInstanceId,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type PavraFamilyGatewayAdminInput,
  type PavraFamilyGatewayAdminResult,
  type PavraFamilyGatewayChannelAdmin,
  type PavraFamilyMember,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientResponse } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { GTProvider, setLocale } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { ProviderInstanceCard } from "~/components/settings/ProviderInstanceCard";
import { Button } from "~/components/ui/button";
import { ToastProvider } from "~/components/ui/toast";
import { environmentCatalog } from "~/connection/catalog";
import { connectionAtomRuntime } from "~/connection/runtime";
import "~/index.css";
import { environmentSession } from "~/state/session";
import { render } from "../../test/render";
import { FamilyGatewayAdminSection } from "./FamilyGatewayAdminSection";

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
const ISO_NOW = "2026-12-19T12:00:00.000Z";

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
  it("lists, adds, edits (preserving API key), toggles, and deletes shared model channels", async () => {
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
        apiKeyHint: "sk-…4321",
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
            hasApiKey: Boolean(input.apiKey) || Boolean(existing?.hasApiKey),
            apiKeyHint: input.apiKey ? "sk-…9999" : (existing?.apiKeyHint ?? null),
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

    await expect.element(screen.getByText("Spark OpenAI")).toBeVisible();
    await expect.element(screen.getByText("sk-…4321")).toBeVisible();
    await expect.element(screen.getByText("Today: 4")).toBeVisible();
    await expect.element(screen.getByText("Total: 17")).toBeVisible();

    // Edit existing channel leaving API key blank -> upsert omits apiKey so stored key is preserved.
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const nameInput = page.getByLabelText("Channel name");
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, "Spark OpenAI Pro");
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));

    await expect.element(screen.getByText("Spark OpenAI Pro")).toBeVisible();
    const editCall = calls.find((call) => call.action === "upsert");
    expect(editCall).toMatchObject({
      action: "upsert",
      id: CHANNEL_ID,
      name: "Spark OpenAI Pro",
    });
    expect(editCall && "apiKey" in editCall).toBe(false);

    // Toggle channel off -> calls setEnabled(false).
    await userEvent.click(screen.getByRole("switch", { name: "Enable channel Spark OpenAI Pro" }));
    await expect.element(screen.getByText("Paused")).toBeVisible();
    expect(calls.some((call) => call.action === "setEnabled" && call.enabled === false)).toBe(true);

    // Delete channel -> confirm dialog -> removes channel.
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    await userEvent.click(page.getByRole("button", { name: "Delete channel" }));
    await expect.element(screen.getByText(/No shared model channels configured yet/)).toBeVisible();
    expect(calls.some((call) => call.action === "delete" && call.channelId === CHANNEL_ID)).toBe(
      true,
    );

    // Add a new channel with write-only API key -> appears in the list with masked key hint.
    await userEvent.click(screen.getByRole("button", { name: "Add channel" }));
    await userEvent.type(page.getByLabelText("Channel name"), "Family Mini");
    await userEvent.type(page.getByLabelText("API key"), "sk-new-secret-9999");
    await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "Add channel" }));
    await expect.element(screen.getByText("Family Mini")).toBeVisible();
    await expect.element(screen.getByText("sk-…9999")).toBeVisible();
  });

  it("renders pavra-family:* ProviderInstanceCard as read-only managed provider with sync and install support", async () => {
    setLocale("en");
    const onSyncFamilyGateway = vi.fn();
    const onInstallRecommended = vi.fn();
    const instanceId = pavraFamilyProviderInstanceId(CHANNEL_ID);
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
          <ProviderInstanceCard
            instanceId={instanceId}
            instance={{
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              displayName: "Family OpenAI · Spark",
            }}
            driverOption={undefined}
            liveProvider={liveProvider}
            mode="editor"
            readOnly
            familyManaged
            setup={
              <Button type="button" size="xs" onClick={onInstallRecommended}>
                Install Codex
              </Button>
            }
            onSyncFamilyGateway={onSyncFamilyGateway}
            onUpdate={async () => false}
            hiddenModels={[]}
            favoriteModels={[]}
            modelOrder={[]}
            onHiddenModelsChange={() => undefined}
            onFavoriteModelsChange={() => undefined}
            onToggleFavorite={() => undefined}
            onModelOrderChange={() => undefined}
          />
        </ToastProvider>
      </GTProvider>,
    );

    await expect.element(screen.getByText("Family shared")).toBeVisible();
    await expect.element(screen.getByText("Family OpenAI · Spark")).toBeVisible();
    expect(screen.getByRole("button", { name: "Delete" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Sign in" }).query()).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Sync shared models" }));
    expect(onSyncFamilyGateway).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole("button", { name: "Install Codex" }));
    expect(onInstallRecommended).toHaveBeenCalledTimes(1);
  });
});
