import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveDeliveryRoute,
  type DeliveryEnvironmentCandidate,
  type DeliveryRoute,
} from "@t3tools/client-runtime/pavra/deliveryRoute";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraTaskDelivery } from "@t3tools/contracts/pavraAssistant";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Option from "effect/Option";
import { GTProvider } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import "~/i18n/initializeI18n";
import { AssistantDeliveriesList } from "./AssistantDeliveries";
import type { WebDeliveryRpcCommands } from "./AssistantDeliveries.logic";

const HOST_ENV = EnvironmentId.make("env-host");
const MEMBER_ENV = EnvironmentId.make("env-member");
const OTHER_ENV = EnvironmentId.make("env-other");
const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
const SUPERVISOR_THREAD = ThreadId.make("pavra-supervisor-member");
const TASK_ID = "a".repeat(64);
const DELIVERY_ID = "b".repeat(64);
const SHA_256 = "c".repeat(64);
const HOST_KEY = new Uint8Array(32).fill(11);
const MEMBER_KEY = new Uint8Array(32).fill(22);
const OTHER_KEY = new Uint8Array(32).fill(33);
const HOST_MACHINE_ID = pavraHostId(HOST_KEY);
const MEMBER_MACHINE_ID = pavraHostId(MEMBER_KEY);
const OTHER_MACHINE_ID = pavraHostId(OTHER_KEY);

function makeEntry(
  environmentId: EnvironmentId,
  label: string,
  httpBaseUrl: string,
): ConnectionCatalogEntry {
  const connectionId = `${environmentId}-conn`;
  return {
    target: new BearerConnectionTarget({ environmentId, label, connectionId }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId,
        environmentId,
        label,
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
    ),
    enabled: true,
  };
}

function makeHostConfig() {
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
  };
}

const sampleFile: PavraTaskDelivery = {
  id: DELIVERY_ID,
  name: "release-notes.pdf",
  mimeType: "application/pdf",
  sizeBytes: 2048,
  sha256: SHA_256,
};

function makeCommands() {
  return {
    authorize: vi.fn<WebDeliveryRpcCommands["authorize"]>(),
    readMember: vi.fn<WebDeliveryRpcCommands["readMember"]>(),
    fetchDelivery: vi.fn<WebDeliveryRpcCommands["fetchDelivery"]>(),
  };
}

function renderList(route: DeliveryRoute, commands = makeCommands()): string {
  return renderToStaticMarkup(
    <GTProvider locale="en" translations={{}}>
      <AssistantDeliveriesList
        threadRef={scopeThreadRef(HOST_ENV, MAIN_THREAD)}
        taskId={TASK_ID}
        machineId={MEMBER_MACHINE_ID}
        deliveries={[sampleFile]}
        route={route}
        readLiveRoute={() => route}
        commands={commands}
      />
    </GTProvider>,
  );
}

describe("AssistantDeliveriesList (web UI routing)", () => {
  it("shows direct download and explicit 24h host-copy controls for a permitted connected member without auto-fetching", () => {
    const memberUrl = pavraRelayOrigin("wss://relay.example", MEMBER_KEY);
    const member: DeliveryEnvironmentCandidate = {
      environmentId: MEMBER_ENV,
      entry: makeEntry(MEMBER_ENV, "Mac", memberUrl),
      connection: { phase: "connected" },
      serverConfig: {
        pavraMemberId: MEMBER_MACHINE_ID,
        pavraMachine: {
          role: "member",
          id: MEMBER_MACHINE_ID,
          name: "Mac",
          supervisorThreadId: SUPERVISOR_THREAD,
          directDeliveries: true,
        },
      },
      memberReadPermission: "granted",
    };
    const route = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      environments: [member],
    });
    const commands = makeCommands();
    const html = renderList(route, commands);

    expect(html).toContain("Direct from the member.");
    expect(html).toContain("Retrieve");
    expect(html).toContain("Save a 24h host copy");
    expect(html).not.toContain("Retrieve via assistant");
    expect(html).not.toContain('disabled=""');
    expect(commands.authorize).not.toHaveBeenCalled();
    expect(commands.readMember).not.toHaveBeenCalled();
    expect(commands.fetchDelivery).not.toHaveBeenCalled();
  });

  it("disables all file and host-copy actions with a refusal alert when a connected member lacks permission or capability", () => {
    const memberUrl = pavraRelayOrigin("wss://relay.example", MEMBER_KEY);
    const deniedPermRoute = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      environments: [
        {
          environmentId: MEMBER_ENV,
          entry: makeEntry(MEMBER_ENV, "Mac", memberUrl),
          connection: { phase: "connected" },
          serverConfig: { pavraMemberId: MEMBER_MACHINE_ID },
          memberReadPermission: "pending",
        },
      ],
    });
    const deniedPermHtml = renderList(deniedPermRoute);
    expect(deniedPermHtml).toContain("You don’t have permission to retrieve or copy these files.");
    expect(deniedPermHtml).not.toContain("Retrieve via assistant");
    expect((deniedPermHtml.match(/disabled=""/g) ?? []).length).toBe(2);

    const deniedCapRoute = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      environments: [
        {
          environmentId: MEMBER_ENV,
          entry: makeEntry(MEMBER_ENV, "Mac", memberUrl),
          connection: { phase: "connected" },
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
        },
      ],
    });
    const deniedCapHtml = renderList(deniedCapRoute);
    expect(deniedCapHtml).toContain("Update the paired machine to access these files.");
    expect(deniedCapHtml).not.toContain("Retrieve via assistant");
    expect((deniedCapHtml.match(/disabled=""/g) ?? []).length).toBe(2);

    const mismatchRoute = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      taskMachineIdMismatch: true,
      environments: [],
    });
    expect(renderList(mismatchRoute)).toContain("The execution machine couldn’t be verified.");
  });

  it("waits until pairing catalog is ready and offers explicit assistant relay for offline or unpaired members", () => {
    const memberUrl = pavraRelayOrigin("wss://relay.example", MEMBER_KEY);
    const offlineEnv: DeliveryEnvironmentCandidate = {
      environmentId: MEMBER_ENV,
      entry: makeEntry(MEMBER_ENV, "Mac", memberUrl),
      connection: { phase: "offline" },
      serverConfig: null,
      memberReadPermission: "pending",
    };

    const resolvingRoute = resolveDeliveryRoute({
      catalogReady: false,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      environments: [offlineEnv],
    });
    const resolvingHtml = renderList(resolvingRoute);
    expect(resolvingHtml).toContain("Checking access…");
    expect(resolvingHtml).not.toContain("Retrieve via assistant");

    const offlineRoute = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      environments: [offlineEnv],
    });
    const commands = makeCommands();
    const offlineHtml = renderList(offlineRoute, commands);
    expect(offlineHtml).toContain("No direct connection.");
    expect(offlineHtml).toContain("Retrieve via assistant");
    expect(offlineHtml).toContain("Save a 24h host copy");
    expect(commands.fetchDelivery).not.toHaveBeenCalled();

    // Unpaired member does not match another connected member that shares the same name.
    const otherUrl = pavraRelayOrigin("wss://relay.example", OTHER_KEY);
    const unpairedRoute = resolveDeliveryRoute({
      catalogReady: true,
      hostEnvironmentId: HOST_ENV,
      hostCanAuthorize: true,
      hostCanFetch: true,
      hostServerConfig: makeHostConfig(),
      taskMachineId: MEMBER_MACHINE_ID,
      environments: [
        {
          environmentId: OTHER_ENV,
          entry: makeEntry(OTHER_ENV, "Mac", otherUrl),
          connection: { phase: "connected" },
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
          memberReadPermission: "granted",
        },
      ],
    });
    const unpairedHtml = renderList(unpairedRoute);
    expect(unpairedHtml).toContain("This device isn’t paired with the member.");
    expect(unpairedHtml).toContain("Retrieve via assistant");
    expect(unpairedHtml).toContain("Save a 24h host copy");
  });
});
