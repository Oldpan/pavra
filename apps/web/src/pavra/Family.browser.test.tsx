import { RegistryContext } from "@effect/atom-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import {
  createPavraFamilyClient,
  encodeFamilyKey,
  PavraFamilyError,
  type PavraFamilyClient,
} from "@t3tools/client-runtime/pavra/family";
import {
  AuthAccessReadScope,
  EnvironmentAuthorizationError,
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PavraFamilyAdminInput,
  PavraFamilyAdminResult,
  PavraFamilyInvitation,
  PavraFamilyMember,
  PavraFamilySession,
} from "@t3tools/contracts/pavraFamily";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { GTProvider, setLocale } from "gt-react";
import { StrictMode } from "react";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { HostedEmptyState } from "~/components/HostedEmptyState";
import { PairingRouteSurface } from "~/components/auth/PairingRouteSurface";
import { ToastProvider } from "~/components/ui/toast";
import { environmentCatalog } from "~/connection/catalog";
import { connectionAtomRuntime } from "~/connection/runtime";
import "~/index.css";
import { environmentPresentations } from "~/state/presentation";
import { environmentSession } from "~/state/session";
import { render } from "../../test/render";
import { PavraFamilyClientProvider } from "./FamilyContext";
import { FamilyMemberView } from "./FamilyMemberView";
import { FamilyOwnerSection } from "./FamilyOwnerSection";
import { FamilySettingsPage } from "./FamilySettingsPage";
import { FamilyStandalonePage } from "./FamilyStandalonePage";
import {
  FAMILY_LOCATION_STORAGE_KEY,
  readStoredFamilyLocation,
  readStoredFamilyLocationRaw,
  writeStoredFamilyLocationRaw,
} from "./familyStorage";

const MOBILE_VIEWPORT = { width: 412, height: 915 } as const;
const PUBKEY = new Uint8Array(32).fill(0x33);
const PUBKEY_B = new Uint8Array(32).fill(0x55);
const TEST_ORIGIN = pavraRelayOrigin("wss://family-relay.example.test", PUBKEY);
const TEST_ORIGIN_B = pavraRelayOrigin("wss://family-relay-b.example.test", PUBKEY_B);
const TEST_HOST_ID = pavraHostId(PUBKEY);
const JOIN_KEY_HEX = "b".repeat(64);
const JOIN_KEY_B_HEX = "d".repeat(64);
const DEVICE_KEY_HEX = "c".repeat(64);
const MEMBER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DEVICE_1_ID = "11111111-1111-4111-8111-111111111111";
const DEVICE_2_ID = "22222222-2222-4222-8222-222222222222";
const DEVICE_3_ID = "33333333-3333-4333-8333-333333333333";
const INVITE_1_ID = "44444444-4444-4444-8444-444444444444";
const INVITE_2_ID = "55555555-5555-4555-8555-555555555555";
const ISO_NOW = "2026-12-17T12:00:00.000Z";
const ISO_FUTURE = "2099-01-01T00:00:00.000Z";
const ISO_FUTURE_2 = "2099-01-02T00:00:00.000Z";

const isFamilyError = Schema.is(Schema.Union([PavraFamilyError, EnvironmentAuthorizationError]));

const FULL_ADMIN_SCOPES: readonly AuthEnvironmentScope[] = [
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
];

function makeJoinInvitation(): PavraFamilyInvitation {
  return {
    origin: TEST_ORIGIN,
    key: JOIN_KEY_HEX,
    kind: "join",
    expiresAt: ISO_FUTURE,
  };
}

function makeDeviceInvitation(): PavraFamilyInvitation {
  return {
    origin: TEST_ORIGIN,
    key: DEVICE_KEY_HEX,
    kind: "device",
    expiresAt: ISO_FUTURE,
  };
}

function makeMember(overrides: Partial<PavraFamilyMember> = {}): PavraFamilyMember {
  return {
    id: MEMBER_ID,
    name: "小明",
    avatar: "🐼",
    joinedAt: ISO_NOW,
    devices: [
      { id: DEVICE_1_ID, label: "Mac", addedAt: ISO_NOW },
      { id: DEVICE_2_ID, label: "Android", addedAt: ISO_NOW },
    ],
    ...overrides,
  };
}

function makeSessionState(permissions: readonly AuthEnvironmentScope[]): AuthSessionState {
  return {
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["dpop-access-token"],
      sessionCookieName: "t3_session",
    },
    permissions,
  };
}

function createFakeFamilyClient(initial: PavraFamilySession = { state: "signedOut" }) {
  let session: PavraFamilySession = initial;
  const restore = vi.fn<PavraFamilyClient["restore"]>(async () => session);
  const join = vi.fn<PavraFamilyClient["join"]>(async (_invitation, profile) => {
    session = {
      state: "active",
      deviceId: DEVICE_1_ID,
      member: {
        id: MEMBER_ID,
        name: profile.name,
        avatar: profile.avatar,
        joinedAt: ISO_NOW,
        devices: [{ id: DEVICE_1_ID, label: profile.label, addedAt: ISO_NOW }],
      },
      invites: [],
    };
    return session;
  });
  const claim = vi.fn<PavraFamilyClient["claim"]>(async () => {
    session = {
      state: "pending",
      deviceId: DEVICE_2_ID,
      code: "12345678",
      expiresAt: ISO_FUTURE,
    };
    return session;
  });
  const send = vi.fn<PavraFamilyClient["send"]>(async (command) => {
    if (command.action === "status") return session;
    if (command.action === "logout") {
      session = { state: "signedOut" };
      return session;
    }
    if (session.state !== "active") throw new PavraFamilyError({ code: "revoked" });
    if (command.action === "profile") {
      session = {
        ...session,
        member: { ...session.member, name: command.name, avatar: command.avatar },
      };
      return session;
    }
    if (command.action === "inviteDevice") {
      const invitation = makeDeviceInvitation();
      session = {
        state: "active",
        deviceId: session.deviceId,
        member: session.member,
        invites: [
          { id: INVITE_1_ID, kind: "device", memberId: session.member.id, expiresAt: ISO_FUTURE },
        ],
      };
      return { ...session, invitation };
    }
    if (command.action === "revokeInvite") {
      session = {
        state: "active",
        deviceId: session.deviceId,
        member: session.member,
        invites: session.invites.filter((invite) => invite.id !== command.inviteId),
      };
      return session;
    }
    if (command.action === "confirm") {
      if (command.code !== "87654321") {
        throw new PavraFamilyError({ code: "invalidCode" });
      }
      session = {
        state: "active",
        deviceId: session.deviceId,
        member: {
          ...session.member,
          devices: [...session.member.devices, { id: DEVICE_3_ID, label: "Web", addedAt: ISO_NOW }],
        },
        invites: [],
      };
      return session;
    }
    if (command.action === "revokeDevice") {
      session = {
        state: "active",
        deviceId: session.deviceId,
        member: {
          ...session.member,
          devices: session.member.devices.filter((device) => device.id !== command.targetId),
        },
        invites: session.invites,
      };
      return session;
    }
    return session;
  });

  const forgetLocal = vi.fn<PavraFamilyClient["forgetLocal"]>(async () => {
    session = { state: "signedOut" };
  });

  return {
    client: { restore, join, claim, send, forgetLocal } satisfies PavraFamilyClient,
    setSession(next: PavraFamilySession) {
      session = next;
    },
    mocks: { restore, join, claim, send, forgetLocal },
  };
}

type TestServerConfig = Pick<ServerConfig, "pavraHost" | "pavraMachine" | "pavraFamily">;

function makePresentation(
  environmentId: EnvironmentId,
  label: string,
  serverConfig: TestServerConfig,
  phase: "connected" | "offline" = "connected",
): EnvironmentPresentation {
  return {
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId,
        label,
        httpBaseUrl: "https://example.test",
        wsBaseUrl: "wss://example.test",
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase, error: null, traceId: null },
    serverConfig: serverConfig as EnvironmentPresentation["serverConfig"],
    refusedRouteIds: [],
  };
}

function makeOwnerRegistry(options: {
  readonly adminHandler: (
    environmentId: EnvironmentId,
    input: PavraFamilyAdminInput,
  ) => Promise<PavraFamilyAdminResult>;
  readonly sparkAuthorized?: boolean;
  readonly sparkSupportsFamily?: boolean;
  readonly empty?: boolean;
}) {
  const macEnv = EnvironmentId.make("env-mac-member");
  const sparkEnv = EnvironmentId.make("env-spark-coordinator");
  const offlineEnv = EnvironmentId.make("env-spark-offline");

  const presentations = options.empty
    ? new Map<EnvironmentId, EnvironmentPresentation>()
    : new Map<EnvironmentId, EnvironmentPresentation>([
        [
          macEnv,
          makePresentation(macEnv, "MacBook", {
            pavraMachine: {
              role: "member",
              name: "MacBook",
              supervisorThreadId: ThreadId.make("pavra-supervisor-mac"),
            },
            pavraFamily: true,
          }),
        ],
        [
          sparkEnv,
          makePresentation(sparkEnv, "Spark", {
            pavraHost: { role: "coordinator", id: TEST_HOST_ID, name: "Spark" },
            ...(options.sparkSupportsFamily === false ? {} : { pavraFamily: true as const }),
          }),
        ],
        [
          offlineEnv,
          makePresentation(
            offlineEnv,
            "Backup Coordinator",
            {
              pavraHost: { role: "coordinator", id: TEST_HOST_ID, name: "Backup Coordinator" },
              pavraFamily: true,
            },
            "offline",
          ),
        ],
      ]);

  const makeSupervisorSpec = (environmentId: EnvironmentId, label: string) => ({
    target: new PrimaryConnectionTarget({
      environmentId,
      label,
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    session: {
      client: {
        [WS_METHODS.pavraFamilyAdmin]: (input: PavraFamilyAdminInput) =>
          Effect.tryPromise({
            try: () => options.adminHandler(environmentId, input),
            catch: (cause) =>
              isFamilyError(cause) ? cause : new PavraFamilyError({ code: "unavailable" }),
          }),
      },
    },
  });

  const supervisors = new Map([
    [macEnv, makeSupervisorSpec(macEnv, "MacBook")],
    [sparkEnv, makeSupervisorSpec(sparkEnv, "Spark")],
    [offlineEnv, makeSupervisorSpec(offlineEnv, "Backup Coordinator")],
  ]);

  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (targetId, effect) => {
    const spec = supervisors.get(targetId);
    if (!spec) {
      return Effect.fail(
        new EnvironmentRegistry.EnvironmentNotRegisteredError({ environmentId: targetId }),
      );
    }
    return SubscriptionRef.make(Option.some(spec.session)).pipe(
      Effect.flatMap((sessionRef) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, {
          target: spec.target,
          session: sessionRef,
        } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
      ),
    );
  };

  const envRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

  let sparkPermissions: readonly AuthEnvironmentScope[] =
    options.sparkAuthorized === false ? [] : FULL_ADMIN_SCOPES;
  const httpClient = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(request, Response.json(makeSessionState(sparkPermissions))),
    ),
  );
  const runtimeContext = Context.make(EnvironmentRegistry.EnvironmentRegistry, envRegistry).pipe(
    Context.add(HttpClient.HttpClient, httpClient),
  );
  const sparkSpec = supervisors.get(sparkEnv)!;
  const sparkPreparedConnection = {
    environmentId: sparkEnv,
    target: sparkSpec.target,
    httpBaseUrl: "https://example.test",
    wsBaseUrl: "wss://example.test",
    authMode: "none" as const,
  };
  const sparkTransportSession = Option.some(sparkSpec.session as never);

  const atoms: Array<Atom.Atom<unknown>> = [];
  const seed = <A,>(atom: Atom.Atom<A>, value: A, skipInitialRun = false) => {
    atoms.push(atom);
    return skipInitialRun
      ? Atom.initialValue(atom, value, { skipInitialRun: true })
      : Atom.initialValue(atom, value);
  };

  const registry = AtomRegistry.make({
    initialValues: [
      seed(connectionAtomRuntime, AsyncResult.success(runtimeContext as never), true),
      seed(
        environmentCatalog.catalogAtom,
        AsyncResult.success({ isReady: true, entries: new Map() }),
        true,
      ),
      seed(environmentPresentations.presentationsAtom, presentations),
      seed(
        environmentSession.preparedConnectionAtom(sparkEnv),
        AsyncResult.success(Option.some(sparkPreparedConnection as never)),
        true,
      ),
      seed(
        environmentSession.transportSessionAtom(sparkEnv),
        AsyncResult.success(sparkTransportSession),
        true,
      ),
      seed(
        environmentSession.sessionStateAtom(macEnv),
        AsyncResult.success(makeSessionState(FULL_ADMIN_SCOPES)),
        true,
      ),
      seed(
        environmentSession.sessionStateAtom(sparkEnv),
        AsyncResult.success(makeSessionState(sparkPermissions)),
        true,
      ),
      seed(
        environmentSession.sessionStateAtom(offlineEnv),
        AsyncResult.success(makeSessionState(FULL_ADMIN_SCOPES)),
        true,
      ),
    ],
  });
  const unmounts = atoms.map((atom) => registry.mount(atom));

  return {
    registry,
    macEnv,
    sparkEnv,
    revokeSparkPermissions() {
      sparkPermissions = [];
      registry.refresh(environmentSession.sessionStateAtom(sparkEnv));
    },
    [Symbol.dispose]() {
      for (const unmount of unmounts) unmount();
      registry.dispose();
    },
  };
}

describe("Family web UI", () => {
  it("exposes unpaired family entries, hides owner management when unpaired, and reflects saved profile state", async () => {
    await page.viewport(MOBILE_VIEWPORT.width, MOBILE_VIEWPORT.height);
    writeStoredFamilyLocationRaw(null);

    await using pairScreen = await render(
      <PairingRouteSurface
        auth={{
          policy: "remote-reachable",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["browser-session-cookie"],
          sessionCookieName: "t3_session",
        }}
        onAuthenticated={() => undefined}
      />,
      { router: "/pair" },
    );
    await expect.element(pairScreen.getByRole("link", { name: "Join a family" })).toBeVisible();

    writeStoredFamilyLocationRaw(JSON.stringify({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID }));
    await expect
      .element(pairScreen.getByRole("link", { name: "Open family profile" }))
      .toBeVisible();

    await using emptyScreen = await render(<HostedEmptyState />, { router: "/" });
    await expect
      .element(emptyScreen.getByRole("link", { name: "Open family profile" }))
      .toBeVisible();

    writeStoredFamilyLocationRaw(null);

    // Unpaired FamilySettingsPage must NOT leak Family management UI.
    const fake = createFakeFamilyClient({ state: "signedOut" });
    using unpairedEnv = makeOwnerRegistry({
      empty: true,
      adminHandler: async () => ({ members: [], invites: [] }),
    });
    await using settingsScreen = await render(
      <RegistryContext.Provider value={unpairedEnv.registry}>
        <PavraFamilyClientProvider client={fake.client} readStoredLocation={() => null}>
          <FamilySettingsPage />
        </PavraFamilyClientProvider>
      </RegistryContext.Provider>,
      { router: "/settings/family" },
    );
    await expect.element(settingsScreen.getByLabelText("Family invitation key")).toBeVisible();
    await expect
      .element(settingsScreen.getByRole("heading", { name: "Family management" }))
      .not.toBeInTheDocument();
  });

  it("validates invitation keys, shows host and scope notices, recovers from join failure, and fits 412x915", async () => {
    await page.viewport(MOBILE_VIEWPORT.width, MOBILE_VIEWPORT.height);
    const fake = createFakeFamilyClient({ state: "signedOut" });
    fake.mocks.join.mockRejectedValueOnce(new PavraFamilyError({ code: "unavailable" }));
    const joinKey = encodeFamilyKey(makeJoinInvitation());

    await using screen = await render(
      <ToastProvider>
        <PavraFamilyClientProvider
          client={fake.client}
          readStoredLocation={() => ({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID })}
        >
          <FamilyStandalonePage />
        </PavraFamilyClientProvider>
      </ToastProvider>,
      { router: "/family" },
    );

    const keyInput = screen.getByLabelText("Family invitation key");
    await expect.element(keyInput).toBeVisible();

    await userEvent.fill(keyInput, "https://host.example/pair?token=secret-token");
    await expect.element(screen.getByText(/ordinary environment pairing link/i)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Join family" })).toBeDisabled();

    await userEvent.fill(keyInput, joinKey);
    await expect.element(screen.getByText("family-relay.example.test")).toBeVisible();
    await expect
      .element(screen.getByText(/does not create a T3 account, environment session/i))
      .toBeVisible();
    await expect
      .element(screen.getByText(/host owner can view and intervene in tasks/i))
      .toBeVisible();

    await userEvent.fill(screen.getByLabelText("Nickname"), "小明");
    await userEvent.click(screen.getByRole("radio", { name: "Panda" }));
    await userEvent.fill(screen.getByLabelText("Device label"), "Mac");

    // Transient failure preserves inputs for durable retry.
    await userEvent.click(screen.getByRole("button", { name: "Join family" }));
    await expect.element(screen.getByText(/Could not reach the family host/i)).toBeVisible();
    await expect.element(screen.getByLabelText("Nickname")).toHaveValue("小明");

    await userEvent.click(screen.getByRole("button", { name: "Join family" }));
    await expect.element(screen.getByRole("tab", { name: "Chats" })).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(MOBILE_VIEWPORT.width + 1);
    await userEvent.click(screen.getByRole("tab", { name: "Me" }));
    await expect.element(screen.getByRole("heading", { name: "小明" })).toBeVisible();
    await expect.element(screen.getByText("This device")).toBeVisible();
    expect(document.body.textContent).not.toContain(joinKey);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(MOBILE_VIEWPORT.width + 1);
  });

  it("handles active member edits, device invite QR, 8-digit confirmation, revocation, race safety, and last-device logout", async () => {
    await page.viewport(MOBILE_VIEWPORT.width, MOBILE_VIEWPORT.height);
    const fake = createFakeFamilyClient({
      state: "active",
      deviceId: DEVICE_1_ID,
      member: makeMember(),
      invites: [],
    });

    await using screen = await render(
      <ToastProvider>
        <PavraFamilyClientProvider
          client={fake.client}
          readStoredLocation={() => ({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID })}
        >
          <FamilyMemberView />
        </PavraFamilyClientProvider>
      </ToastProvider>,
      { router: "/family" },
    );

    await expect.element(screen.getByRole("heading", { name: "小明" })).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Edit profile" }));
    const editInput = page.getByLabelText("Nickname");
    await userEvent.clear(editInput);
    await userEvent.fill(editInput, "阿明");
    await userEvent.click(page.getByRole("radio", { name: "Fox" }));
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));
    await expect.element(screen.getByRole("heading", { name: "阿明" })).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Invite new device" }));
    await expect
      .element(screen.getByRole("img", { name: "New device invitation QR code" }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Invite new device" })).toBeDisabled();

    const codeInput = screen.getByLabelText(/Confirm a waiting device/i);
    await userEvent.fill(codeInput, "0000 0000");
    await userEvent.click(screen.getByRole("button", { name: "Confirm device" }));
    await expect
      .element(screen.getByText(/8-digit confirmation code did not match/i))
      .toBeVisible();

    await userEvent.clear(codeInput);
    await userEvent.fill(codeInput, "8765 4321");
    await userEvent.click(screen.getByRole("button", { name: "Confirm device" }));
    await expect.element(screen.getByText("Web")).toBeVisible();

    // Remove other devices; self device never shows Remove.
    await userEvent.click(screen.getByRole("button", { name: "Remove" }).first());
    await userEvent.click(page.getByRole("button", { name: "Remove device" }));
    await expect.element(screen.getByText("Android")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await userEvent.click(page.getByRole("button", { name: "Remove device" }));
    await expect.element(screen.getByText("Web")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Remove" })).not.toBeInTheDocument();

    // Stale focus refresh resolving after sign-out must not resurrect active session.
    let resolveStaleStatus!: (value: PavraFamilySession) => void;
    const staleStatusPromise = new Promise<PavraFamilySession>((resolve) => {
      resolveStaleStatus = resolve;
    });
    const activeSnapshot: PavraFamilySession = {
      state: "active",
      deviceId: DEVICE_1_ID,
      member: makeMember({
        name: "阿明",
        devices: [{ id: DEVICE_1_ID, label: "Mac", addedAt: ISO_NOW }],
      }),
      invites: [],
    };
    fake.mocks.send.mockImplementationOnce(async () => staleStatusPromise);
    window.dispatchEvent(new Event("focus"));

    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await expect.element(page.getByText(/This is your only signed-in device/i)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Sign out and leave family" }));
    await expect.element(screen.getByLabelText("Family invitation key")).toBeVisible();

    resolveStaleStatus(activeSnapshot);
    await vi.waitFor(() => {
      expect(screen.getByLabelText("Family invitation key").query()).not.toBeNull();
    });
  });

  it("supports pending device claim, auto-poll into active, focus revocation, and pending cancellation", async () => {
    await page.viewport(MOBILE_VIEWPORT.width, MOBILE_VIEWPORT.height);
    const fake = createFakeFamilyClient({ state: "signedOut" });
    const deviceKey = encodeFamilyKey(makeDeviceInvitation());

    await using screen = await render(
      <ToastProvider>
        <PavraFamilyClientProvider
          client={fake.client}
          readStoredLocation={() => ({ origin: TEST_ORIGIN, deviceId: DEVICE_2_ID })}
          pendingPollIntervalMs={80}
        >
          <FamilyMemberView />
        </PavraFamilyClientProvider>
      </ToastProvider>,
      { router: "/family" },
    );

    await userEvent.fill(screen.getByLabelText("Family invitation key"), deviceKey);
    await expect.element(screen.getByText("New device invitation")).toBeVisible();
    await expect.element(screen.getByLabelText("Nickname")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Continue on this device" }));

    await expect.element(screen.getByText("1234 5678")).toBeVisible();
    await expect
      .element(screen.getByRole("img", { name: "Device confirmation QR code" }))
      .toBeVisible();

    // Auto-poll transitions pending -> active.
    fake.setSession({
      state: "active",
      deviceId: DEVICE_2_ID,
      member: makeMember(),
      invites: [],
    });
    await expect.element(screen.getByRole("heading", { name: "小明" })).toBeVisible();

    // Focus recheck detects revocation immediately.
    fake.mocks.send.mockRejectedValueOnce(new PavraFamilyError({ code: "revoked" }));
    window.dispatchEvent(new Event("focus"));
    await expect.element(screen.getByText(/Access on this device was revoked/i)).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "小明" })).not.toBeInTheDocument();

    // Pending setup cancels cleanly via logout.
    const pendingFake = createFakeFamilyClient({
      state: "pending",
      deviceId: DEVICE_2_ID,
      code: "24681357",
      expiresAt: ISO_FUTURE,
    });
    await using pendingScreen = await render(
      <ToastProvider>
        <PavraFamilyClientProvider
          client={pendingFake.client}
          readStoredLocation={() => ({ origin: TEST_ORIGIN, deviceId: DEVICE_2_ID })}
          pendingPollIntervalMs={60_000}
        >
          <FamilyMemberView />
        </PavraFamilyClientProvider>
      </ToastProvider>,
      { router: "/family" },
    );
    await expect.element(pendingScreen.getByText("2468 1357")).toBeVisible();
    await userEvent.click(pendingScreen.getByRole("button", { name: "Cancel setup" }));
    await expect.element(pendingScreen.getByText("Pending device setup cancelled.")).toBeVisible();
    expect(pendingFake.mocks.send).toHaveBeenCalledWith({
      action: "logout",
      deviceId: DEVICE_2_ID,
    });
  });

  it("preserves saved host on transient restore failure and syncs cross-tab storage", async () => {
    await page.viewport(MOBILE_VIEWPORT.width, MOBILE_VIEWPORT.height);
    writeStoredFamilyLocationRaw(JSON.stringify({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID }));

    const activeSession: PavraFamilySession = {
      state: "active",
      deviceId: DEVICE_1_ID,
      member: makeMember(),
      invites: [],
    };
    const fake = createFakeFamilyClient(activeSession);
    fake.mocks.restore.mockRejectedValueOnce(new PavraFamilyError({ code: "unavailable" }));

    await using screen = await render(
      <ToastProvider>
        <PavraFamilyClientProvider
          client={fake.client}
          readStoredLocation={readStoredFamilyLocation}
        >
          <FamilyMemberView />
        </PavraFamilyClientProvider>
      </ToastProvider>,
      { router: "/family" },
    );

    await expect.element(screen.getByText("Could not restore family session")).toBeVisible();
    await expect.element(screen.getByText("family-relay.example.test")).toBeVisible();
    expect(readStoredFamilyLocation()).toEqual({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID });

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await expect.element(screen.getByRole("heading", { name: "小明" })).toBeVisible();

    // Another tab signs out and clears localStorage -> active tab signs out immediately.
    localStorage.removeItem(FAMILY_LOCATION_STORAGE_KEY);
    window.dispatchEvent(new StorageEvent("storage", { key: FAMILY_LOCATION_STORAGE_KEY }));
    await expect.element(screen.getByLabelText("Family invitation key")).toBeVisible();

    // Another tab joins -> signed-out tab restores automatically.
    localStorage.setItem(
      FAMILY_LOCATION_STORAGE_KEY,
      JSON.stringify({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID }),
    );
    window.dispatchEvent(new StorageEvent("storage", { key: FAMILY_LOCATION_STORAGE_KEY }));
    await expect.element(screen.getByRole("heading", { name: "小明" })).toBeVisible();

    // Real server returns "denied" on mutations after revocation; status probe detects signedOut and clears UI.
    fake.setSession({ state: "signedOut" });
    fake.mocks.send.mockRejectedValueOnce(new PavraFamilyError({ code: "denied" }));
    await userEvent.click(screen.getByRole("button", { name: "Invite new device" }));
    await expect.element(screen.getByText(/Access on this device was revoked/i)).toBeVisible();

    writeStoredFamilyLocationRaw(null);
  });

  it("recovers from permanently offline host or lost DPoP key with confirmation, write-failure retry, and joining a new family at 412x915", async () => {
    await page.viewport(MOBILE_VIEWPORT.width, MOBILE_VIEWPORT.height);
    writeStoredFamilyLocationRaw(JSON.stringify({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID }));

    const dummyKey = {
      publicJwk: {
        kty: "EC" as const,
        crv: "P-256" as const,
        x: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        y: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      },
      sign: () => Effect.succeed(new Uint8Array(64).fill(1)),
    };
    let failWriteOnce = true;
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.startsWith(TEST_ORIGIN)) {
        // Host rejects a regenerated DPoP key with "denied" while localStorage keeps old deviceId.
        return new Response(JSON.stringify({ error: "denied" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          state: "active",
          deviceId: DEVICE_2_ID,
          member: makeMember({
            name: "新成员",
            devices: [{ id: DEVICE_2_ID, label: "Web", addedAt: ISO_NOW }],
          }),
          invites: [],
        } satisfies PavraFamilySession),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const realClient = createPavraFamilyClient({
      loadKey: () => Effect.succeed(dummyKey),
      read: () => Promise.resolve(readStoredFamilyLocationRaw()),
      write: (value) => {
        if (value === null && failWriteOnce) {
          failWriteOnce = false;
          return Promise.reject(new Error("localStorage unavailable"));
        }
        writeStoredFamilyLocationRaw(value);
        return Promise.resolve();
      },
      fetch: fetchMock,
      retryDelayMs: 0,
    });

    await using screen = await render(
      <ToastProvider>
        <PavraFamilyClientProvider
          client={realClient}
          readStoredLocation={readStoredFamilyLocation}
        >
          <FamilyMemberView />
        </PavraFamilyClientProvider>
      </ToastProvider>,
      { router: "/family" },
    );

    // Lost DPoP key -> restoreError without silently wiping saved host.
    await expect.element(screen.getByText("Could not restore family session")).toBeVisible();
    await expect.element(screen.getByText(/host denied this family action/i)).toBeVisible();
    expect(readStoredFamilyLocation()).toEqual({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(MOBILE_VIEWPORT.width + 1);

    // Cancel confirmation keeps saved host intact.
    await userEvent.click(screen.getByRole("button", { name: "Remove from this device" }));
    const dialog = page.getByRole("alertdialog");
    await expect
      .element(dialog.getByText(/does not revoke your registration on the host/i))
      .toBeVisible();
    await expect
      .element(dialog.getByText(/another signed-in device or ask the host owner/i))
      .toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await expect.element(screen.getByText("Could not restore family session")).toBeVisible();
    expect(readStoredFamilyLocation()).toEqual({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID });

    // Storage write failure refuses false clear and preserves saved host for retry.
    const fetchesBeforeClear = fetchMock.mock.calls.length;
    await userEvent.click(screen.getByRole("button", { name: "Remove from this device" }));
    await userEvent.click(
      page.getByRole("alertdialog").getByRole("button", { name: "Remove from this device" }),
    );
    await expect
      .element(screen.getByText("Could not clear the saved family on this device. Try again."))
      .toBeVisible();
    expect(readStoredFamilyLocation()).toEqual({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID });

    // Retry succeeds locally without dialing the unreachable/old host, then allows joining a new family.
    await userEvent.click(screen.getByRole("button", { name: "Remove from this device" }));
    await userEvent.click(
      page.getByRole("alertdialog").getByRole("button", { name: "Remove from this device" }),
    );
    await expect.element(screen.getByLabelText("Family invitation key")).toBeVisible();
    await expect
      .element(screen.getByText(/did not revoke your registration on the host/i))
      .toBeVisible();
    expect(readStoredFamilyLocation()).toBeNull();
    expect(fetchMock.mock.calls.length).toBe(fetchesBeforeClear);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(MOBILE_VIEWPORT.width + 1);

    const newHostJoinKey = encodeFamilyKey({
      origin: TEST_ORIGIN_B,
      key: JOIN_KEY_B_HEX,
      kind: "join",
      expiresAt: ISO_FUTURE,
    });
    await userEvent.fill(screen.getByLabelText("Family invitation key"), newHostJoinKey);
    await expect.element(screen.getByText("family-relay-b.example.test")).toBeVisible();
    await userEvent.fill(screen.getByLabelText("Nickname"), "新成员");
    await userEvent.click(screen.getByRole("button", { name: "Join family" }));
    await expect.element(screen.getByRole("heading", { name: "新成员" })).toBeVisible();
    expect(readStoredFamilyLocation()).toEqual({ origin: TEST_ORIGIN_B, deviceId: DEVICE_2_ID });

    writeStoredFamilyLocationRaw(null);
  });

  it("keeps remote logout first, recovers locally on logout or pending cancel failure, suppresses stale replies, guards cross-tab switches, and drops hidden raw invitations", async () => {
    await page.viewport(MOBILE_VIEWPORT.width, MOBILE_VIEWPORT.height);
    const activeSnapshot: PavraFamilySession = {
      state: "active",
      deviceId: DEVICE_1_ID,
      member: makeMember(),
      invites: [],
    };
    const fake = createFakeFamilyClient(activeSnapshot);

    await using screen = await render(
      <ToastProvider>
        <PavraFamilyClientProvider
          client={fake.client}
          readStoredLocation={() => ({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID })}
        >
          <FamilyMemberView />
        </PavraFamilyClientProvider>
      </ToastProvider>,
      { router: "/family" },
    );

    await expect.element(screen.getByRole("heading", { name: "小明" })).toBeVisible();

    // Hiding a revealed device invitation drops it from UI state even across subsequent status refreshes.
    await userEvent.click(screen.getByRole("button", { name: "Invite new device" }));
    await expect
      .element(screen.getByRole("img", { name: "New device invitation QR code" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Hide" }));
    await expect
      .element(screen.getByRole("img", { name: "New device invitation QR code" }))
      .not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(encodeFamilyKey(makeDeviceInvitation()));
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await expect
      .element(screen.getByRole("img", { name: "New device invitation QR code" }))
      .not.toBeInTheDocument();

    // Normal logout tries remote revocation first; local recovery appears only after logout fails.
    await expect
      .element(screen.getByRole("button", { name: "Remove from this device" }))
      .not.toBeInTheDocument();
    fake.mocks.send.mockRejectedValueOnce(new PavraFamilyError({ code: "unavailable" }));
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await userEvent.click(page.getByRole("alertdialog").getByRole("button", { name: "Sign out" }));
    expect(fake.mocks.send).toHaveBeenLastCalledWith({ action: "logout", deviceId: DEVICE_1_ID });
    await expect.element(screen.getByText(/Could not reach the family host/i)).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Remove from this device" }))
      .toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(MOBILE_VIEWPORT.width + 1);

    // Stale focus status reply resolving after local clear must not resurrect the active view.
    let resolveStaleStatus!: (value: PavraFamilySession) => void;
    const staleStatus = new Promise<PavraFamilySession>((resolve) => {
      resolveStaleStatus = resolve;
    });
    fake.mocks.send.mockImplementationOnce(async () => staleStatus);
    window.dispatchEvent(new Event("focus"));

    await userEvent.click(screen.getByRole("button", { name: "Remove from this device" }));
    await userEvent.click(
      page.getByRole("alertdialog").getByRole("button", { name: "Remove from this device" }),
    );
    expect(fake.mocks.forgetLocal).toHaveBeenCalledTimes(1);
    await expect.element(screen.getByLabelText("Family invitation key")).toBeVisible();
    await expect
      .element(screen.getByText(/did not revoke your registration on the host/i))
      .toBeVisible();

    resolveStaleStatus(activeSnapshot);
    await vi.waitFor(() => {
      expect(screen.getByLabelText("Family invitation key").query()).not.toBeNull();
    });

    // Pending setup cancel failure also exposes confirmed local recovery.
    const pendingFake = createFakeFamilyClient({
      state: "pending",
      deviceId: DEVICE_2_ID,
      code: "24681357",
      expiresAt: ISO_FUTURE,
    });
    pendingFake.mocks.send.mockRejectedValueOnce(new PavraFamilyError({ code: "unavailable" }));
    await using pendingScreen = await render(
      <ToastProvider>
        <PavraFamilyClientProvider
          client={pendingFake.client}
          readStoredLocation={() => ({ origin: TEST_ORIGIN, deviceId: DEVICE_2_ID })}
          pendingPollIntervalMs={60_000}
        >
          <FamilyMemberView />
        </PavraFamilyClientProvider>
      </ToastProvider>,
      { router: "/family" },
    );
    await expect.element(pendingScreen.getByText("2468 1357")).toBeVisible();
    await userEvent.click(pendingScreen.getByRole("button", { name: "Cancel setup" }));
    await expect
      .element(pendingScreen.getByRole("button", { name: "Remove from this device" }))
      .toBeVisible();
    await userEvent.click(pendingScreen.getByRole("button", { name: "Remove from this device" }));
    await userEvent.click(
      page.getByRole("alertdialog").getByRole("button", { name: "Remove from this device" }),
    );
    expect(pendingFake.mocks.forgetLocal).toHaveBeenCalledTimes(1);
    await expect.element(pendingScreen.getByLabelText("Family invitation key")).toBeVisible();

    // Cross-tab guard: if another tab switches to Host B before confirmation, confirm restores Host B without wiping it.
    writeStoredFamilyLocationRaw(JSON.stringify({ origin: TEST_ORIGIN, deviceId: DEVICE_1_ID }));
    const crossTabFake = createFakeFamilyClient({
      state: "active",
      deviceId: DEVICE_2_ID,
      member: makeMember({ name: "另一标签页" }),
      invites: [],
    });
    crossTabFake.mocks.restore.mockRejectedValueOnce(new PavraFamilyError({ code: "unavailable" }));
    await using crossTabScreen = await render(
      <ToastProvider>
        <PavraFamilyClientProvider
          client={crossTabFake.client}
          readStoredLocation={readStoredFamilyLocation}
        >
          <FamilyMemberView />
        </PavraFamilyClientProvider>
      </ToastProvider>,
      { router: "/family" },
    );
    await expect
      .element(crossTabScreen.getByText("Could not restore family session"))
      .toBeVisible();
    await userEvent.click(crossTabScreen.getByRole("button", { name: "Remove from this device" }));

    // Simulate Tab B replacing localStorage before the storage event reaches Tab A.
    localStorage.setItem(
      FAMILY_LOCATION_STORAGE_KEY,
      JSON.stringify({ origin: TEST_ORIGIN_B, deviceId: DEVICE_2_ID }),
    );
    await userEvent.click(
      page.getByRole("alertdialog").getByRole("button", { name: "Remove from this device" }),
    );
    expect(crossTabFake.mocks.forgetLocal).not.toHaveBeenCalled();
    await expect.element(crossTabScreen.getByRole("heading", { name: "另一标签页" })).toBeVisible();
    expect(readStoredFamilyLocation()).toEqual({ origin: TEST_ORIGIN_B, deviceId: DEVICE_2_ID });

    writeStoredFamilyLocationRaw(null);
  });

  it("loads the family roster in StrictMode and drops it when the server denies an action", async () => {
    await page.viewport(MOBILE_VIEWPORT.width, MOBILE_VIEWPORT.height);
    using env = makeOwnerRegistry({
      adminHandler: async (_, input) => {
        if (input.action === "list") return { members: [makeMember()], invites: [] };
        throw new EnvironmentAuthorizationError({
          message: "Missing environment permission.",
          requiredScope: AuthAccessWriteScope,
        });
      },
    });
    // Match the app: StrictMode must surround the router, including the toast provider.
    const router = createRouter({
      history: createMemoryHistory({ initialEntries: ["/"] }),
      routeTree: createRootRoute({
        component: () => (
          <ToastProvider>
            <RegistryContext.Provider value={env.registry}>
              <FamilyOwnerSection />
            </RegistryContext.Provider>
          </ToastProvider>
        ),
      }),
    });
    await router.load();
    await setLocale("en");
    await using screen = await render(
      <StrictMode>
        <GTProvider>
          <RouterProvider router={router} />
        </GTProvider>
      </StrictMode>,
      { router: false, locale: false },
    );
    await expect.element(screen.getByText("小明")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Create one-time invitation" }));
    await expect.element(screen.getByText("The host denied this family action.")).toBeVisible();
    await expect.element(screen.getByText("小明")).not.toBeInTheDocument();
  });

  it("manages family members via real projectEnvironment.pavraFamilyAdmin and revokes UI immediately on permission loss", async () => {
    await page.viewport(MOBILE_VIEWPORT.width, MOBILE_VIEWPORT.height);
    let state: PavraFamilyAdminResult = {
      members: [
        makeMember({
          devices: [{ id: DEVICE_1_ID, label: "Mac", addedAt: ISO_NOW }],
        }),
      ],
      invites: [{ id: INVITE_1_ID, kind: "join", memberId: null, expiresAt: ISO_FUTURE }],
    };
    const seenCalls: Array<{
      readonly envId: EnvironmentId;
      readonly input: PavraFamilyAdminInput;
    }> = [];

    using env = makeOwnerRegistry({
      adminHandler: async (environmentId, input) => {
        seenCalls.push({ envId: environmentId, input });
        if (input.action === "invite") {
          const invitation = { ...makeJoinInvitation(), expiresAt: ISO_FUTURE_2 };
          state = {
            members: state.members,
            invites: [
              ...state.invites,
              { id: INVITE_2_ID, kind: "join", memberId: null, expiresAt: ISO_FUTURE_2 },
            ],
            invitation,
          };
          return state;
        }
        if (input.action === "revokeInvite") {
          state = {
            members: state.members,
            invites: state.invites.filter((invite) => invite.id !== input.inviteId),
          };
          return state;
        }
        if (input.action === "revokeDevice") {
          state = {
            members: state.members.flatMap((member) => {
              if (member.id !== input.memberId) return [member];
              const remaining = member.devices.filter((device) => device.id !== input.deviceId);
              return remaining.length === 0 ? [] : [{ ...member, devices: remaining }];
            }),
            invites: state.invites,
          };
          return state;
        }
        return state;
      },
    });

    await using screen = await render(
      <ToastProvider>
        <RegistryContext.Provider value={env.registry}>
          <FamilyOwnerSection />
        </RegistryContext.Provider>
      </ToastProvider>,
      { router: "/settings/family" },
    );

    await expect.element(screen.getByText("Spark")).toBeVisible();
    await expect.element(screen.getByText("小明")).toBeVisible();
    expect(seenCalls.every((call) => call.envId === env.sparkEnv)).toBe(true);

    await userEvent.click(screen.getByRole("button", { name: "Create one-time invitation" }));
    await expect
      .element(screen.getByRole("img", { name: "Family member invitation QR code" }))
      .toBeVisible();

    const revokeInviteButtons = screen.getByRole("button", { name: "Revoke", exact: true });
    await userEvent.click(revokeInviteButtons.nth(1));
    await userEvent.click(page.getByRole("button", { name: "Revoke invitation" }));
    await expect
      .element(screen.getByRole("img", { name: "Family member invitation QR code" }))
      .not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /Revoke device Mac for 小明/i }));
    await expect
      .element(page.getByText(/last signed-in device\. Revoking it will also remove/i))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Revoke and remove member" }));
    await expect.element(screen.getByText(/No family members yet/i)).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(MOBILE_VIEWPORT.width + 1);

    // Mid-session scope revocation unmounts management controls immediately.
    env.revokeSparkPermissions();
    await expect
      .element(screen.getByText(/does not have access-management permissions on Spark/i))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Create one-time invitation" }))
      .not.toBeInTheDocument();
  });

  it("blocks owner management on unauthorized or older coordinators without sending RPCs", async () => {
    const adminHandler = vi.fn<
      (
        environmentId: EnvironmentId,
        input: PavraFamilyAdminInput,
      ) => Promise<PavraFamilyAdminResult>
    >(async () => ({ members: [], invites: [] }));

    // Unauthorized coordinator (server omits pavraFamily too): must report permission denial, not update required.
    using deniedEnv = makeOwnerRegistry({
      adminHandler,
      sparkAuthorized: false,
      sparkSupportsFamily: false,
    });
    await using deniedScreen = await render(
      <RegistryContext.Provider value={deniedEnv.registry}>
        <FamilyOwnerSection />
      </RegistryContext.Provider>,
      { router: "/settings/family" },
    );
    await expect
      .element(deniedScreen.getByText(/does not have access-management permissions on Spark/i))
      .toBeVisible();

    // Authorized older coordinator without pavraFamily: shows update notice and sends no RPC.
    using oldEnv = makeOwnerRegistry({
      adminHandler,
      sparkAuthorized: true,
      sparkSupportsFamily: false,
    });
    await using oldScreen = await render(
      <RegistryContext.Provider value={oldEnv.registry}>
        <FamilyOwnerSection />
      </RegistryContext.Provider>,
      { router: "/settings/family" },
    );
    await expect
      .element(oldScreen.getByText(/Update Spark to enable family member management/i))
      .toBeVisible();
    expect(adminHandler).not.toHaveBeenCalled();
  });
});
