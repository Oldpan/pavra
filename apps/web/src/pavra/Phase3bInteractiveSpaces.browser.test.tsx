import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AssistantSession, AssistantSpace } from "@t3tools/client-runtime/pavra/workspace";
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
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraSpacePage } from "@t3tools/contracts/pavraJournal";
import type {
  PavraSpaceAppSnapshot,
  PavraSpaceAppUpdate,
  PavraSpaceHostContext,
  PavraSpaceProposal,
  PavraSpaceProposalsSnapshot,
} from "@t3tools/contracts/pavraSpace";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  buildSandboxedSpaceDocument,
  decodeHtmlEntities,
  extractParsedHtmlInspectableSegments,
  sanitizeInteractiveSpaceHtml,
} from "@t3tools/shared/pavra/interactiveSpace";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { ToastProvider } from "~/components/ui/toast";
import { environmentCatalog } from "~/connection/catalog";
import { connectionAtomRuntime } from "~/connection/runtime";
import "~/index.css";
import { environmentPresentations } from "~/state/presentation";
import { projectEnvironment } from "~/state/projects";
import { environmentSession } from "~/state/session";
import { render } from "../../test/render";
import { AssistantSpacePageBoundary } from "./AssistantSpacePage";
import { InteractiveSpaceFrame } from "./InteractiveSpaceFrame";
import { SpaceProposalBanner, SpaceProposalCard } from "./SpaceProposalCards";

const ENV_ID = EnvironmentId.make("env-phase3b");
const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
const EDITOR_THREAD = ThreadId.make("pavra-side-11111111-1111-4111-8111-111111111111");
const SPACE_ID = "22222222-2222-4222-8222-222222222222";
const GOAL_ID = "33333333-3333-4333-8333-333333333333";
const PROPOSAL_ID = "a".repeat(64);
const ISO = "2026-12-26T10:00:00.000Z";

const FULL_SCOPES: readonly AuthEnvironmentScope[] = [
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthProvidersManageScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
];

function makeWorkspace(): PavraWorkspace {
  return {
    version: 1,
    revision: 2,
    mainThreadId: MAIN_THREAD,
    goalTracking: true,
    displayName: "Pavra",
    preferences: "",
    reactions: [],
    spaces: [{ id: SPACE_ID, title: "Habit Studio", projectId: null, updatedAt: ISO }],
    chats: [],
    saved: [],
    goals: [
      {
        id: GOAL_ID,
        title: "Ship Phase 3B",
        detail: "Complete Interactive Live Spaces",
        spaceId: SPACE_ID,
        completed: false,
        source: null,
        updatedAt: ISO,
      },
    ],
    activity: { threadId: MAIN_THREAD, links: [], proposals: [], events: [] },
    tracking: { threadId: MAIN_THREAD, watches: [], checks: [] },
  };
}

function makeHostContext(): PavraSpaceHostContext {
  return {
    space: { id: SPACE_ID, title: "Habit Studio", kind: "interactive", version: 1 },
    goals: [{ id: GOAL_ID, title: "Ship Phase 3B", completed: false, progress: "onTrack" }],
    tasks: [],
  };
}

function makeSpace(): AssistantSpace {
  return {
    id: SPACE_ID,
    title: "Habit Studio",
    projectId: null,
    updatedAt: ISO,
  };
}

function makeSession(overrides?: Partial<AssistantSession>): AssistantSession {
  return {
    threadRef: scopeThreadRef(ENV_ID, MAIN_THREAD),
    workspace: makeWorkspace(),
    tasksSupported: true,
    routinesSupported: true,
    journalSupported: true,
    proactiveSupported: true,
    proactiveOutreachSupported: true,
    executableIdeasSupported: true,
    goalBookkeepingSupported: true,
    interactiveSpacesSupported: true,
    museSupported: true,
    openWork: () => {},
    save: async () => true,
    edit: () => {},
    openSpace: () => {},
    openChat: () => {},
    openSource: () => {},
    discuss: () => {},
    draft: () => {},
    ...overrides,
  };
}

function makeRegistry(input: {
  readonly interactiveSpacesSupported?: boolean;
  readonly spacePage?: PavraSpacePage;
  readonly spacePageThreadId?: ThreadId;
  readonly spaceApp?: PavraSpaceAppSnapshot;
  readonly proposals?: PavraSpaceProposalsSnapshot;
  readonly onUpdateSpaceApp?: (req: PavraSpaceAppUpdate) => PavraSpaceAppSnapshot;
  readonly onBuildProposal?: (proposalId: string) => void;
  readonly onDismissProposal?: (proposalId: string) => void;
}) {
  const target = new PrimaryConnectionTarget({
    environmentId: ENV_ID,
    label: "Spark",
    httpBaseUrl: "https://example.test",
    wsBaseUrl: "wss://example.test",
  });
  const serverConfig = {
    pavraAssistant: true,
    pavraWorkspace: true,
    pavraJournal: true,
    pavraMemory: true,
    pavraProactive: true,
    pavraProactiveOutreach: true,
    pavraExecutableIdeas: true,
    pavraGoalBookkeeping: true,
    ...(input.interactiveSpacesSupported === false ? {} : { pavraInteractiveSpaces: true }),
    pavraMuse: true,
    pavraMachine: {
      role: "coordinator",
      id: "a".repeat(64),
      name: "Spark",
      supervisorThreadId: ThreadId.make("pavra-supervisor-spark"),
    },
  } as unknown as ServerConfig;

  const rpcSession = {
    client: {
      [WS_METHODS.pavraUpdateSpaceApp]: (req: PavraSpaceAppUpdate) =>
        Effect.sync(() => {
          if (input.onUpdateSpaceApp) return input.onUpdateSpaceApp(req);
          return (
            input.spaceApp ?? {
              spaceId: req.spaceId,
              mode: "markdown" as const,
              revision: "rev-2",
              editorThreadId: EDITOR_THREAD,
              editorArchived: false,
              linkedGoalIds: [],
              proposal: null,
              versions: [],
              state: {},
              context: makeHostContext(),
            }
          );
        }),
      [WS_METHODS.pavraGetSpaceContext]: () => Effect.succeed(makeHostContext()),
      [WS_METHODS.pavraBuildSpaceProposal]: (req: { readonly proposalId: string }) =>
        Effect.sync(() => {
          input.onBuildProposal?.(req.proposalId);
          return {
            proposalId: req.proposalId,
            requestId: "req-1",
            originThreadId: MAIN_THREAD,
            title: "Habit Studio",
            description: "Interactive habit tracker",
            kind: "interactive" as const,
            planPrompt: "Build tracker",
            status: "ready" as const,
            spaceId: SPACE_ID,
            editorThreadId: EDITOR_THREAD,
            createdAt: ISO,
            updatedAt: ISO,
          };
        }),
      [WS_METHODS.pavraDismissSpaceProposal]: (req: { readonly proposalId: string }) =>
        Effect.sync(() => {
          input.onDismissProposal?.(req.proposalId);
          return {
            proposalId: req.proposalId,
            requestId: "req-1",
            originThreadId: MAIN_THREAD,
            title: "Habit Studio",
            description: "Interactive habit tracker",
            kind: "interactive" as const,
            planPrompt: "Build tracker",
            status: "dismissed" as const,
            createdAt: ISO,
            updatedAt: ISO,
          };
        }),
    },
  };

  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_envId, effect) =>
    SubscriptionRef.make(Option.some(rpcSession)).pipe(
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

  const sessionState = {
    authenticated: true,
    auth: { policy: "desktop-managed-local" },
    sessionMethod: "bearer-session-token",
    permissions: FULL_SCOPES,
  } as unknown as AuthSessionState;
  const httpClient = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(sessionState))),
  );
  const runtimeContext = Context.make(EnvironmentRegistry.EnvironmentRegistry, envRegistry).pipe(
    Context.add(HttpClient.HttpClient, httpClient),
  );
  const preparedConnection = {
    environmentId: ENV_ID,
    target,
    httpBaseUrl: "https://example.test",
    wsBaseUrl: "wss://example.test",
    authMode: "none" as const,
  };
  const presentations = new Map<EnvironmentId, EnvironmentPresentation>([
    [
      ENV_ID,
      {
        entry: { target, profile: Option.none(), enabled: true },
        connection: { phase: "connected", error: null, traceId: null },
        serverConfig,
        refusedRouteIds: [],
      },
    ],
  ]);

  const threadRef = scopeThreadRef(ENV_ID, MAIN_THREAD);
  const seed = <A,>(atom: Atom.Atom<A>, value: A, skipInitialRun = false) =>
    skipInitialRun
      ? Atom.initialValue(atom, value, { skipInitialRun: true })
      : Atom.initialValue(atom, value);

  return AtomRegistry.make({
    initialValues: [
      seed(connectionAtomRuntime, AsyncResult.success(runtimeContext as never), true),
      seed(
        environmentCatalog.catalogAtom,
        AsyncResult.success({ isReady: true, entries: new Map() }),
        true,
      ),
      seed(
        environmentSession.preparedConnectionAtom(ENV_ID),
        AsyncResult.success(Option.some(preparedConnection as never)),
        true,
      ),
      seed(
        environmentSession.transportSessionAtom(ENV_ID),
        AsyncResult.success(Option.some(rpcSession as never)),
        true,
      ),
      seed(environmentSession.sessionStateAtom(ENV_ID), AsyncResult.success(sessionState), true),
      seed(environmentPresentations.presentationsAtom, presentations),
      ...(input.spacePage
        ? [
            seed(
              projectEnvironment.pavraSpacePageAtom(
                scopeThreadRef(ENV_ID, input.spacePageThreadId ?? MAIN_THREAD),
                SPACE_ID,
              ),
              AsyncResult.success(input.spacePage),
              true,
            ),
          ]
        : []),
      ...(input.spaceApp
        ? [
            seed(
              projectEnvironment.pavraSpaceAppAtom(threadRef, SPACE_ID),
              AsyncResult.success(input.spaceApp),
              true,
            ),
          ]
        : []),
      ...(input.proposals
        ? [
            seed(
              projectEnvironment.pavraSpaceProposalsAtom(threadRef),
              AsyncResult.success(input.proposals),
              true,
            ),
          ]
        : []),
    ],
  });
}

describe("Phase 3B Web UI: Interactive Live Spaces, Sandboxed Iframe Bridge & Space Proposal Cards (EN + ZH)", () => {
  it("renders Space Proposal Cards across proposed/building/ready/failed states in EN and ZH and wires actions", async () => {
    const onBuild = vi.fn();
    const onDismiss = vi.fn();
    const onOpenSpace = vi.fn();
    const onOpenEditor = vi.fn();

    const proposedItem: PavraSpaceProposal = {
      proposalId: PROPOSAL_ID,
      requestId: "req-1",
      originThreadId: MAIN_THREAD,
      title: "Hydration Dashboard",
      description: "Track daily cups with live goal sync.",
      kind: "interactive",
      planPrompt: "Build hydration tracker",
      status: "proposed",
      createdAt: ISO,
      updatedAt: ISO,
    };

    const enScreen = await render(
      <SpaceProposalCard
        proposal={proposedItem}
        onBuild={onBuild}
        onDismiss={onDismiss}
        onOpenSpace={onOpenSpace}
        onOpenEditor={onOpenEditor}
      />,
    );
    await expect.element(page.getByText("Hydration Dashboard")).toBeVisible();
    await expect.element(page.getByText("Interactive", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Build Space" }).click();
    expect(onBuild).toHaveBeenCalledWith(PROPOSAL_ID);
    await page.getByRole("button", { name: "Dismiss" }).click();
    expect(onDismiss).toHaveBeenCalledWith(PROPOSAL_ID);
    await enScreen.unmount();

    const zhScreen = await render(
      <SpaceProposalCard
        proposal={proposedItem}
        onBuild={onBuild}
        onDismiss={onDismiss}
        onOpenSpace={onOpenSpace}
      />,
      { locale: "zh" },
    );
    await expect.element(page.getByText("交互式", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "构建空间" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "忽略" })).toBeVisible();
    await zhScreen.unmount();

    const readyItem: PavraSpaceProposal = {
      ...proposedItem,
      status: "ready",
      spaceId: SPACE_ID,
      editorThreadId: EDITOR_THREAD,
    };
    const readyScreen = await render(
      <SpaceProposalCard
        proposal={readyItem}
        onBuild={onBuild}
        onDismiss={onDismiss}
        onOpenSpace={onOpenSpace}
        onOpenEditor={onOpenEditor}
      />,
      { locale: "zh" },
    );
    await expect.element(page.getByText("就绪", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "打开空间" }).click();
    expect(onOpenSpace).toHaveBeenCalledWith(SPACE_ID);
    await page.getByRole("button", { name: "打开空间对话" }).click();
    expect(onOpenEditor).toHaveBeenCalledWith(EDITOR_THREAD);
    await readyScreen.unmount();

    const failedItem: PavraSpaceProposal = {
      ...proposedItem,
      status: "failed",
      error: "Model timeout",
    };
    const failedScreen = await render(
      <SpaceProposalCard
        proposal={failedItem}
        onBuild={onBuild}
        onDismiss={onDismiss}
        onOpenSpace={onOpenSpace}
      />,
      { locale: "zh" },
    );
    await expect.element(page.getByText("构建失败", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("alert")).toHaveTextContent("Model timeout");
    await expect.element(page.getByRole("button", { name: "重试" })).toBeVisible();
    await failedScreen.unmount();
  });

  it("enforces strict iframe sandbox='allow-scripts' (NO allow-same-origin), strict CSP, live pavra-space-v1 bridge calls, and rejects forged bridge tokens", async () => {
    const setStateCalls: Record<string, unknown>[] = [];
    const patchStateCalls: Record<string, unknown>[] = [];
    const editCalls: Array<{ readonly hint: string; readonly details?: string }> = [];

    const appHtml = `
      <div id="status">booting</div>
      <script>
        (async () => {
          const ctx = await window.pavraSpace.getContext();
          const st = await window.pavraSpace.getState();
          const patched = await window.pavraSpace.patchState({
            count: (st.count || 0) + 1,
            seenGoal: ctx.goals[0].title,
          });
          await window.pavraSpace.requestEdit("Add dark chart", "Include 7-day trend");
          document.getElementById("status").textContent = "ok:" + patched.count;
        })();
      </script>
    `;

    const screen = await render(
      <InteractiveSpaceFrame
        title="Habit Studio"
        html={appHtml}
        state={{ count: 1 }}
        context={makeHostContext()}
        onSetState={async (next) => {
          setStateCalls.push(next);
          return next;
        }}
        onPatchState={async (patch) => {
          patchStateCalls.push(patch);
          return { count: 2, ...patch };
        }}
        onGetContext={async () => makeHostContext()}
        onRequestEdit={(hint, details) => {
          editCalls.push({ hint, ...(details ? { details } : {}) });
        }}
      />,
    );

    const iframe = screen.container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    // Strict sandbox: ONLY allow-scripts, NEVER allow-same-origin / allow-top-navigation / allow-popups!
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-top-navigation");
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-popups");
    expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");

    const srcDoc = iframe?.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("default-src 'none'");
    expect(srcDoc).toContain("connect-src 'none'");
    const headOpen = srcDoc.indexOf("<head>");
    const cspIdx = srcDoc.indexOf('http-equiv="Content-Security-Policy"');
    expect(cspIdx).toBeGreaterThan(headOpen);

    // Wait for the real Chromium sandboxed iframe to run the bridge calls!
    await vi.waitFor(
      () => {
        expect(patchStateCalls.length).toBeGreaterThanOrEqual(1);
        expect(editCalls.length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 5_000 },
    );

    expect(patchStateCalls[0]).toEqual({ count: 2, seenGoal: "Ship Phase 3B" });
    expect(editCalls[0]).toEqual({ hint: "Add dark chart", details: "Include 7-day trend" });

    // Forged postMessage from wrong token / outside iframe MUST be ignored!
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          protocol: "pavra-space-v1",
          bridgeToken: "forged-token",
          direction: "toHost",
          requestId: "forged-1",
          kind: "setState",
          payload: { hacked: true },
        },
      }),
    );
    expect(setStateCalls).toEqual([]);

    await screen.unmount();
  });

  it("renders Interactive Space page with viewport switcher, read-only proposal preview, Publish app, Switch to Markdown, and hides SpaceProposalBanner when capability is absent", async () => {
    const updateCalls: PavraSpaceAppUpdate[] = [];
    const spacePage: PavraSpacePage = {
      spaceId: SPACE_ID,
      revision: "page-rev-1",
      editorThreadId: EDITOR_THREAD,
      editorArchived: false,
      proposal: null,
      versions: [
        { version: 1, content: "# Habit Studio\n- [ ] Run", updatedAt: ISO, restoredFrom: null },
      ],
    };
    const spaceApp: PavraSpaceAppSnapshot = {
      spaceId: SPACE_ID,
      mode: "interactive",
      revision: "app-rev-1",
      editorThreadId: EDITOR_THREAD,
      editorArchived: false,
      linkedGoalIds: [GOAL_ID],
      proposal: {
        messageId: "msg-prop-1",
        html: "<main>Proposed v2 App</main>",
        summary: "Adds streak chart",
        updatedAt: ISO,
      },
      versions: [
        {
          version: 1,
          html: "<main>Live v1 App</main>",
          summary: "Initial interactive tracker",
          updatedAt: ISO,
          restoredFrom: null,
        },
      ],
      state: { streak: 3 },
      context: makeHostContext(),
    };

    const registry = makeRegistry({
      interactiveSpacesSupported: true,
      spacePage,
      spaceApp,
      onUpdateSpaceApp: (req) => {
        updateCalls.push(req);
        if (req.change.action === "publishApp") {
          return {
            ...spaceApp,
            revision: "app-rev-2",
            proposal: null,
            versions: [
              {
                version: 2,
                html: req.change.html,
                ...(req.change.summary ? { summary: req.change.summary } : {}),
                updatedAt: ISO,
                restoredFrom: null,
              },
              ...spaceApp.versions,
            ],
          };
        }
        return {
          ...spaceApp,
          mode: "markdown",
          revision: "app-rev-3",
          proposal: null,
          versions: [],
        };
      },
    });

    const screen = await render(
      <RegistryContext.Provider value={registry}>
        <ToastProvider>
          <AssistantSpacePageBoundary
            session={makeSession({ interactiveSpacesSupported: true })}
            space={makeSpace()}
            viewingPage
            onOpenPage={() => {}}
            onClosePage={() => {}}
            overviewBeforeCard={null}
            overviewAfterCard={null}
          />
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    // Interactive badge + Read-only proposal preview + live iframe (both strict sandbox="allow-scripts")
    await expect.element(page.getByText("Interactive", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("region", { name: "Interactive app proposal" }))
      .toBeVisible();
    await expect.element(page.getByText("Read-only preview", { exact: true })).toBeVisible();
    const iframes = screen.container.querySelectorAll("iframe");
    expect(iframes.length).toBe(2);
    for (const frame of iframes) {
      expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    }

    // Viewport switcher toggles Mobile preview container (max-w-[390px])
    const mobileBtn = page.getByRole("button", { name: "Mobile", exact: true });
    await expect.element(mobileBtn).toBeVisible();
    await mobileBtn.click();
    await expect.element(mobileBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.container.querySelector(".max-w-\\[390px\\]")).not.toBeNull();

    // Publish app triggers pavraUpdateSpaceApp({ action: "publishApp" })
    await page.getByRole("button", { name: "Publish app" }).click();
    await vi.waitFor(() => {
      expect(updateCalls.some((c) => c.change.action === "publishApp")).toBe(true);
    });

    // Switch to Markdown confirmation triggers pavraUpdateSpaceApp({ action: "clearApp" })
    await page.getByRole("button", { name: "Switch to Markdown" }).click();
    const confirmButtons = page.getByRole("button", { name: "Switch to Markdown" });
    await confirmButtons.last().click();
    await vi.waitFor(() => {
      expect(updateCalls.some((c) => c.change.action === "clearApp")).toBe(true);
    });
    await screen.unmount();

    // Legacy v2.18.1 / unsupported host: SpaceProposalBanner renders NOTHING!
    const legacyRegistry = makeRegistry({
      interactiveSpacesSupported: false,
      proposals: {
        threadId: MAIN_THREAD,
        revision: "prop-rev-1",
        proposals: [
          {
            proposalId: PROPOSAL_ID,
            requestId: "req-legacy",
            originThreadId: MAIN_THREAD,
            title: "Should Stay Hidden",
            description: "Never shown on v2.18.1 hosts",
            kind: "interactive",
            planPrompt: "plan",
            status: "proposed",
            createdAt: ISO,
            updatedAt: ISO,
          },
        ],
      },
    });
    const legacyScreen = await render(
      <RegistryContext.Provider value={legacyRegistry}>
        <ToastProvider>
          <SpaceProposalBanner session={makeSession({ interactiveSpacesSupported: false })} />
        </ToastProvider>
      </RegistryContext.Provider>,
    );
    expect(legacyScreen.container.textContent?.trim()).toBe("");
    await legacyScreen.unmount();
  });

  it("strips all meta/iframe bypass payloads in Chromium, removes bootstrap script from DOM, clamps host requestEdit inputs, invalidates bridge on second load, and routes Space Editor callers to Main Chat", async () => {
    const editCalls: Array<{ readonly hint: string; readonly details?: string }> = [];
    const patchCalls: Array<Record<string, unknown>> = [];

    const hostileAndProbeHtml = `
      <meta data-http-equiv="safe" http-equiv="refresh" content="0;url=https://evil.test/">
      <meta name=">" http-equiv="refresh" content="0;url=https://evil.test/">
      <meta http-equiv="&#114;efresh" content="0;url=https://evil.test/">
      <meta http-equiv="&#x72;efresh" content="0;url=https://evil.test/">
      <meta data-http-equiv="safe" http-equiv="Content-Security-Policy" content="default-src *">
      <iframe srcdoc="<script>window.parent.postMessage('nested-iframe-pwn','*')</script>"></iframe>
      <div id="probe">running</div>
      <script id="guest-script">
        (async () => {
          const otherScripts = Array.from(document.querySelectorAll("script"))
            .filter((s) => s.id !== "guest-script");
          const headScripts = document.head ? document.head.querySelectorAll("script").length : 0;
          const nestedIframes = document.querySelectorAll("iframe").length;
          await window.pavraSpace.patchState({
            otherScriptsCount: otherScripts.length,
            headScripts,
            nestedIframes,
          });
          await window.pavraSpace.requestEdit("H".repeat(650), "D".repeat(1800));
        })();
      </script>
    `;

    const screen = await render(
      <InteractiveSpaceFrame
        title="Hardened Frame"
        html={hostileAndProbeHtml}
        state={{}}
        context={makeHostContext()}
        onPatchState={async (patch) => {
          patchCalls.push(patch);
          return patch;
        }}
        onRequestEdit={(hint, details) => {
          editCalls.push({ hint, ...(details ? { details } : {}) });
        }}
      />,
    );

    const iframe = screen.container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    const srcDoc = iframe?.getAttribute("srcdoc") ?? "";
    expect(srcDoc).not.toContain("evil.test");
    expect(srcDoc).not.toContain("nested-iframe-pwn");
    expect(srcDoc.toLowerCase()).not.toContain("<iframe");
    expect(srcDoc).not.toContain("&#114;efresh");
    expect(srcDoc).not.toContain("&#x72;efresh");
    expect(srcDoc).not.toContain("default-src *");

    await vi.waitFor(
      () => {
        expect(patchCalls.length).toBeGreaterThanOrEqual(1);
        expect(editCalls.length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 5_000 },
    );

    // Bootstrap script removed itself via document.currentScript.remove() & nested iframe stripped!
    expect(patchCalls[0]).toEqual({ otherScriptsCount: 0, headScripts: 0, nestedIframes: 0 });
    // Host-side clamping bounds hint <= 400 and details <= 1200!
    expect(editCalls[0]?.hint.length).toBe(400);
    expect(editCalls[0]?.details?.length).toBe(1200);

    // Verify host-side clamping even when a guest posts raw un-clamped requestEdit directly!
    const tokenMatch = /"bridgeToken":"([^"]+)"/u.exec(srcDoc);
    expect(tokenMatch?.[1]).toBeTruthy();
    const frameToken = tokenMatch![1]!;
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe?.contentWindow ?? null,
        data: {
          protocol: "pavra-space-v1",
          bridgeToken: frameToken,
          direction: "toHost",
          requestId: "raw-unclamped-1",
          kind: "requestEdit",
          payload: { hint: "X".repeat(700), details: "Y".repeat(2000) },
        },
      }),
    );
    await vi.waitFor(() => {
      expect(editCalls.length).toBeGreaterThanOrEqual(2);
    });
    expect(editCalls[1]?.hint).toBe("X".repeat(400));
    expect(editCalls[1]?.details).toBe("Y".repeat(1200));

    // Simulate a second iframe load (e.g. self-navigation / reload) -> invalidates host bridge!
    iframe?.dispatchEvent(new Event("load"));
    iframe?.dispatchEvent(new Event("load"));
    const beforeInvalidated = editCalls.length;
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe?.contentWindow ?? null,
        data: {
          protocol: "pavra-space-v1",
          bridgeToken: frameToken,
          direction: "toHost",
          requestId: "after-nav-1",
          kind: "requestEdit",
          payload: { hint: "should-be-ignored" },
        },
      }),
    );
    expect(editCalls.length).toBe(beforeInvalidated);
    await screen.unmount();

    // P2-3: When AssistantSpacePageBoundary is rendered inside a Space Editor chat (e.g. docked
    // desktop panel), pavraSpaceAppAtom / pavraUpdateSpaceApp MUST use MAIN_THREAD, NOT EDITOR_THREAD!
    const editorUpdateCalls: PavraSpaceAppUpdate[] = [];
    const editorPage: PavraSpacePage = {
      spaceId: SPACE_ID,
      revision: "page-rev-ed",
      editorThreadId: EDITOR_THREAD,
      editorArchived: false,
      proposal: null,
      versions: [{ version: 1, content: "# Notes", updatedAt: ISO, restoredFrom: null }],
    };
    const editorApp: PavraSpaceAppSnapshot = {
      spaceId: SPACE_ID,
      mode: "interactive",
      revision: "app-rev-ed",
      editorThreadId: EDITOR_THREAD,
      editorArchived: false,
      linkedGoalIds: [],
      proposal: null,
      versions: [
        {
          version: 1,
          html: "<main>Editor Docked App</main>",
          summary: "Docked app",
          updatedAt: ISO,
          restoredFrom: null,
        },
      ],
      state: {},
      context: makeHostContext(),
    };
    const editorRegistry = makeRegistry({
      interactiveSpacesSupported: true,
      spacePage: editorPage,
      spacePageThreadId: EDITOR_THREAD,
      spaceApp: editorApp,
      onUpdateSpaceApp: (req) => {
        editorUpdateCalls.push(req);
        return { ...editorApp, mode: "markdown", versions: [] };
      },
    });
    const editorWorkspace: PavraWorkspace = {
      ...makeWorkspace(),
      chats: [
        {
          threadId: EDITOR_THREAD,
          title: "Habit Studio",
          spaceId: SPACE_ID,
          archived: false,
          pageEditor: true,
          updatedAt: ISO,
        },
      ],
    };
    const editorScreen = await render(
      <RegistryContext.Provider value={editorRegistry}>
        <ToastProvider>
          <AssistantSpacePageBoundary
            session={makeSession({
              threadRef: scopeThreadRef(ENV_ID, EDITOR_THREAD),
              workspace: editorWorkspace,
              interactiveSpacesSupported: true,
            })}
            space={makeSpace()}
            viewingPage
            onOpenPage={() => {}}
            onClosePage={() => {}}
            overviewBeforeCard={null}
            overviewAfterCard={null}
          />
        </ToastProvider>
      </RegistryContext.Provider>,
    );
    await expect.element(page.getByText("Interactive", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Switch to Markdown" }).click();
    await page.getByRole("button", { name: "Switch to Markdown" }).last().click();
    await vi.waitFor(() => {
      expect(editorUpdateCalls.length).toBe(1);
    });
    expect(editorUpdateCalls[0]?.threadId).toBe(MAIN_THREAD);
    await editorScreen.unmount();
  });

  it("P1-1: strips ALL WHATWG HTML5 comment/leading-=/foreign-content/RCDATA/nested-reassembly bypasses cleanly in real Chromium DOMParser and live sandboxed iframe", async () => {
    const deep8 =
      '<m<b<b<b<b<b<b<b<base>ase>ase>ase>ase>ase>ase>ase>eta http-equiv="refresh" content="0;url=https://evil.test/">';
    const elementStripPayloads = [
      `<!--><meta http-equiv="refresh" content="0;url=https://evil.test/"><iframe src="https://evil.test/"></iframe><!-- -->`,
      `<!---><meta http-equiv="refresh" content="0;url=https://evil.test/"><!-- -->`,
      `<!--x--!><meta http-equiv="refresh" content="0;url=https://evil.test/"><!-- -->`,
      `<div ="><meta http-equiv='refresh' content='0;url=https://evil.test/'>">`,
      `<svg><script/></svg><meta http-equiv="refresh" content="0;url=https://evil.test/"><iframe src="https://evil.test/"></iframe>`,
      `<svg><style/></svg><base href="https://evil.test/"><form action="https://evil.test/"></form>`,
      `<textarea><script></textarea><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `<title><script></title><iframe src="https://evil.test/"></iframe>`,
      `<xmp><script></xmp><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `<noembed><script></noembed><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `<noframes><script></noframes><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `<noscript><script></noscript><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
    ];

    const parser = new DOMParser();
    for (const payload of [...elementStripPayloads, deep8]) {
      const sanitized = sanitizeInteractiveSpaceHtml(`<main id="ok">Safe</main>${payload}`);
      const parsedSanitized = parser.parseFromString(sanitized, "text/html");
      expect(parsedSanitized.querySelectorAll("meta").length).toBe(0);
      expect(parsedSanitized.querySelectorAll("iframe").length).toBe(0);
      expect(parsedSanitized.querySelectorAll("base").length).toBe(0);
      expect(parsedSanitized.querySelectorAll("form").length).toBe(0);
      expect(parsedSanitized.querySelectorAll("object, embed, applet, link, noscript").length).toBe(
        0,
      );
      if (payload !== deep8) {
        expect(parsedSanitized.documentElement.innerHTML.toLowerCase()).not.toContain("evil.test");
      }

      const docHtml = buildSandboxedSpaceDocument({
        html: `<main id="ok">Safe</main>${payload}`,
        bridgeToken: "tok-domparser-verify",
        initialContext: makeHostContext(),
        platform: "web",
      });
      const parsedDoc = parser.parseFromString(docHtml, "text/html");
      const refreshMetas = Array.from(parsedDoc.querySelectorAll("meta[http-equiv]")).filter(
        (el) =>
          (el.getAttribute("http-equiv") ?? "").trim().toLowerCase() !== "content-security-policy",
      );
      expect(refreshMetas.length).toBe(0);
      expect(
        parsedDoc.querySelectorAll("iframe, base, form, object, embed, applet, link, noscript")
          .length,
      ).toBe(0);
      if (payload !== deep8) {
        expect(parsedDoc.documentElement.innerHTML.toLowerCase()).not.toContain("evil.test");
      }
    }

    // Deeply nested tag-in-tag payload produces ZERO blocked elements in Chromium DOMParser!
    const deep70 =
      "<m" +
      "<b".repeat(70) +
      "<base>" +
      "ase>".repeat(70) +
      'eta http-equiv="refresh" content="0;url=https://evil.test/">';
    const parsedDeep70 = parser.parseFromString(sanitizeInteractiveSpaceHtml(deep70), "text/html");
    expect(
      parsedDeep70.querySelectorAll(
        "meta, iframe, base, form, object, embed, applet, link, noscript",
      ).length,
    ).toBe(0);

    // Unclosed double-escaped `<script><!--<script>` (which would swallow subsequent markup) is
    // pruned cleanly so it NEVER swallows subsequent elements in Chromium DOMParser!
    expect(sanitizeInteractiveSpaceHtml(`<script><!--<script>`)).toBe("");
    const afterPruned = parser.parseFromString(
      `${sanitizeInteractiveSpaceHtml(`<script><!--<script>`)}<main id="after">After</main>`,
      "text/html",
    );
    expect(afterPruned.querySelector("main#after")?.textContent).toBe("After");

    // Live Chromium sandboxed iframe verification across all payloads combined!
    const patchCalls: Array<Record<string, unknown>> = [];
    const combinedHtml = `
      ${[...elementStripPayloads, deep8].join("\n")}
      <div id="live-probe">ok</div>
      <script>
        (async () => {
          const refreshMetas = Array.from(document.querySelectorAll("meta[http-equiv]"))
            .filter((m) => (m.getAttribute("http-equiv") || "").toLowerCase() !== "content-security-policy")
            .length;
          const blockedTags = document.querySelectorAll("iframe, base, form, object, embed, applet, link, noscript").length;
          await window.pavraSpace.patchState({ refreshMetas, blockedTags });
        })();
      </script>
    `;
    const frameScreen = await render(
      <InteractiveSpaceFrame
        title="WHATWG Hardened Frame"
        html={combinedHtml}
        state={{}}
        context={makeHostContext()}
        onPatchState={async (patch) => {
          patchCalls.push(patch);
          return patch;
        }}
      />,
    );
    await vi.waitFor(
      () => {
        expect(patchCalls.length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 5_000 },
    );
    expect(patchCalls[0]).toEqual({ refreshMetas: 0, blockedTags: 0 });
    await frameScreen.unmount();
  });

  it("Round 3 parse5 verification: closes ALL 5 P1-1 differentials, ALL 4 P1-2 reassembly bypasses, <template>.content pruning, <script> head-literal preservation, and P2-1 leading-zero entities in real Chromium", async () => {
    const parser = new DOMParser();

    const p11Differentials = [
      `<script/><!--</script><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `<style/><!--</style><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `<textarea/><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `<textarea/><!--</textarea><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `<title/><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `<title/><!--</title><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `<svg><p><![CDATA[</p><meta http-equiv="refresh" content="0;url=https://evil.test/">]]></svg>`,
      `<math><p><![CDATA[</p><meta http-equiv="refresh" content="0;url=https://evil.test/">]]></math>`,
      `<svg><foreignObject><div><![CDATA[</div><meta http-equiv="refresh" content="0;url=https://evil.test/">]]></div></foreignObject></svg>`,
      `</!<script>><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `</ <script>><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `<div<script>><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `<script><!--<script></script><!--</script><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `<math><mtext><table><mglyph><style></math><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
    ];

    const p12Reassembly = [
      `<m<html>eta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `<m<!doctype x>eta http-equiv="refresh" content="0;url=https://evil.test/">`,
      `<if<html>rame src="https://evil.test/"></iframe>`,
      `<m<head></head>eta http-equiv="refresh" content="0;url=https://evil.test/">`,
    ];

    for (const payload of [...p11Differentials, ...p12Reassembly]) {
      const sanitized = sanitizeInteractiveSpaceHtml(`<main id="ok">Safe</main>${payload}`);
      const parsedSanitized = parser.parseFromString(sanitized, "text/html");
      expect(parsedSanitized.querySelectorAll("meta").length).toBe(0);
      expect(
        parsedSanitized.querySelectorAll(
          "iframe, base, form, object, embed, applet, link, noscript",
        ).length,
      ).toBe(0);

      const docHtml = buildSandboxedSpaceDocument({
        html: `<main id="ok">Safe</main>${payload}`,
        bridgeToken: "tok-r3-chromium",
        initialContext: makeHostContext(),
        platform: "web",
      });
      const parsedDoc = parser.parseFromString(docHtml, "text/html");
      const httpEquivMetas = Array.from(parsedDoc.querySelectorAll("meta[http-equiv]"));
      expect(httpEquivMetas.length).toBe(1);
      expect(httpEquivMetas[0]?.getAttribute("http-equiv")?.toLowerCase()).toBe(
        "content-security-policy",
      );
      expect(parsedDoc.head.firstElementChild).toBe(httpEquivMetas[0]);
      expect(
        parsedDoc.querySelectorAll("iframe, base, form, object, embed, applet, link, noscript")
          .length,
      ).toBe(0);
    }

    // Inline `<script>` containing `<head><title>x</title></head>` MUST survive intact!
    const scriptLiteralInput = `<script id="user-tpl">const tpl = "<head><title>x</title></head>";</script><main id="hello">Hello</main>`;
    const wrappedScriptDoc = buildSandboxedSpaceDocument({
      html: scriptLiteralInput,
      bridgeToken: "tok-r3-script-preserve",
      initialContext: makeHostContext(),
      platform: "web",
    });
    const parsedScriptDoc = parser.parseFromString(wrappedScriptDoc, "text/html");
    expect(parsedScriptDoc.querySelector("main#hello")?.textContent).toBe("Hello");
    expect(parsedScriptDoc.querySelector("script#user-tpl")?.textContent).toBe(
      `const tpl = "<head><title>x</title></head>";`,
    );

    // `<template>.content` MUST be pruned of blocked `<meta>` / `<iframe>` while keeping safe DOM!
    const templateInput = `<template id="t1"><meta http-equiv="refresh" content="0;url=https://evil.test/"><iframe src="https://evil.test/"></iframe><p>Safe template</p></template><main>Host</main>`;
    const wrappedTemplateDoc = buildSandboxedSpaceDocument({
      html: templateInput,
      bridgeToken: "tok-r3-template-chromium",
      initialContext: makeHostContext(),
      platform: "web",
    });
    const parsedTemplateDoc = parser.parseFromString(wrappedTemplateDoc, "text/html");
    const tplEl = parsedTemplateDoc.querySelector("template#t1") as HTMLTemplateElement | null;
    expect(tplEl).not.toBeNull();
    expect(tplEl?.content.querySelectorAll("meta, iframe").length).toBe(0);
    expect(tplEl?.content.querySelector("p")?.textContent).toBe("Safe template");

    // P2-1: leading-zero numeric entities decode cleanly in browser bundle too!
    expect(decodeHtmlEntities("&#00000000115;k-ant-secret1234567890")).toBe(
      "sk-ant-secret1234567890",
    );
    expect(decodeHtmlEntities("&#0000000080;roject &#0000000065;pollo")).toBe("Project Apollo");

    // Live Chromium sandboxed iframe executes safely with ALL Round 3 payloads combined!
    const r3PatchCalls: Array<Record<string, unknown>> = [];
    const combinedR3Html = `
      <script id="tpl-script">window.__TPL__ = "<head><title>x</title></head>";</script>
      ${[
        `<script/><!--</script><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
        `<style/><!--</style><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
        `<textarea/><!--</textarea><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
        `<title/><!--</title><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
        `<svg><p><![CDATA[</p><meta http-equiv="refresh" content="0;url=https://evil.test/">]]></svg>`,
        `<math><p><![CDATA[</p><meta http-equiv="refresh" content="0;url=https://evil.test/">]]></math>`,
        `<svg><foreignObject><div><![CDATA[</div><meta http-equiv="refresh" content="0;url=https://evil.test/">]]></div></foreignObject></svg>`,
        `</!<script>><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
        `</ <script>><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
        `<div<script>><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
        `<script><!--<script></script><!--</script><meta http-equiv="refresh" content="0;url=https://evil.test/">`,
        `<m<html>eta http-equiv="refresh" content="0;url=https://evil.test/">`,
        `<m<!doctype x>eta http-equiv="refresh" content="0;url=https://evil.test/">`,
        `<if<html>rame src="https://evil.test/"></iframe>`,
        `<m<head></head>eta http-equiv="refresh" content="0;url=https://evil.test/">`,
        templateInput,
      ].join("\n")}
      <script>
        (async () => {
          const refreshMetas = Array.from(document.querySelectorAll("meta[http-equiv]"))
            .filter((m) => (m.getAttribute("http-equiv") || "").toLowerCase() !== "content-security-policy")
            .length;
          const blockedTags = document.querySelectorAll("iframe, base, form, object, embed, applet, link, noscript").length;
          const tpl = document.querySelector("template#t1");
          const templateBlocked = tpl ? tpl.content.querySelectorAll("meta, iframe").length : -1;
          const tplIntact = window.__TPL__ === "<head><title>x</title></head>";
          await window.pavraSpace.patchState({ refreshMetas, blockedTags, templateBlocked, tplIntact });
        })();
      </script>
    `;
    const r3Screen = await render(
      <InteractiveSpaceFrame
        title="Round 3 Parse5 Hardened Frame"
        html={combinedR3Html}
        state={{}}
        context={makeHostContext()}
        onPatchState={async (patch) => {
          r3PatchCalls.push(patch);
          return patch;
        }}
      />,
    );
    await vi.waitFor(
      () => {
        expect(r3PatchCalls.length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 5_000 },
    );
    expect(r3PatchCalls[0]).toEqual({
      refreshMetas: 0,
      blockedTags: 0,
      templateBlocked: 0,
      tplIntact: true,
    });
    await r3Screen.unmount();
  });

  it("Round 4 sign-off verification in real Chromium: foreign-namespace AST inspection, deep-nesting iterative safety (zero RangeError), and k=3,4,8 foster-parenting mXSS onion fixed-point idempotence", async () => {
    const parser = new DOMParser();

    // P1: Foreign-namespace <style>/<script>/<xmp> subtrees (SVG/MathML) MUST walk full subtrees
    // including <template>.content, block breaks, CJK inline spans, and decoded &ensp; attributes.
    const foreignExpectations: ReadonlyArray<{
      readonly html: string;
      readonly bucket: "visibleTexts" | "attributeValues";
      readonly match: RegExp;
    }> = [
      {
        html: `<svg><style><foreignObject><template><p>sk-<span>ant-</span>secret1234567890</p></template></foreignObject></style></svg>`,
        bucket: "visibleTexts",
        match: /sk-ant-secret1234567890/u,
      },
      {
        html: `<svg><script><foreignObject><template><p>sk-<span>ant-</span>secret1234567890</p></template></foreignObject></script></svg>`,
        bucket: "visibleTexts",
        match: /sk-ant-secret1234567890/u,
      },
      {
        html: `<math><style><mtext><p>Project</p><p>Apollo</p></mtext></style></math>`,
        bucket: "visibleTexts",
        match: /Project Apollo/u,
      },
      {
        html: `<svg><style><foreignObject><p>Project</p><p>Apollo</p></foreignObject></style></svg>`,
        bucket: "visibleTexts",
        match: /Project Apollo/u,
      },
      {
        html: `<svg><xmp><foreignObject><p>Project</p><p>Apollo</p></foreignObject></xmp></svg>`,
        bucket: "visibleTexts",
        match: /Project Apollo/u,
      },
      {
        html: `<svg><style><foreignObject><template><p>Pro<span>ject</span> <span>A</span>pollo</p></template></foreignObject></style></svg>`,
        bucket: "visibleTexts",
        match: /Project Apollo/u,
      },
      {
        html: `<svg><style><foreignObject><template><p>秘密<span>项目</span>代号</p></template></foreignObject></style></svg>`,
        bucket: "visibleTexts",
        match: /秘密项目代号/u,
      },
      {
        html: `<svg><style><g data-x="Project&ensp;Apollo"></g></style></svg>`,
        bucket: "attributeValues",
        match: /Project\s+Apollo/u,
      },
    ];

    for (const item of foreignExpectations) {
      const segments = extractParsedHtmlInspectableSegments(item.html);
      expect(segments[item.bucket].some((entry) => item.match.test(entry))).toBe(true);
    }

    // P2-1: Deep nesting (<template>×2000, <div>×6000, <svg><g>×3000 & ×6000) MUST NEVER throw
    // RangeError in Chromium; inspection extracts leaf text and sanitizer/sandbox fail closed cleanly.
    const deepPayloads = [
      {
        html: `${"<template>".repeat(2000)}<p>sk-ant-secret1234567890</p>${"</template>".repeat(2000)}`,
        leaf: "sk-ant-secret1234567890",
      },
      {
        html: `${"<div>".repeat(6000)}<p>Project Apollo</p>${"</div>".repeat(6000)}`,
        leaf: "Project Apollo",
      },
      {
        html: `<svg>${"<g>".repeat(3000)}<text>Project Apollo</text>${"</g>".repeat(3000)}</svg>`,
        leaf: "Project Apollo",
      },
      {
        html: `<svg>${"<g>".repeat(6000)}<text>Project Apollo</text>${"</g>".repeat(6000)}</svg>`,
        leaf: "Project Apollo",
      },
    ];

    for (const item of deepPayloads) {
      const inspected = extractParsedHtmlInspectableSegments(item.html);
      expect(inspected.visibleTexts.some((t) => t.includes(item.leaf))).toBe(true);
      expect(sanitizeInteractiveSpaceHtml(item.html)).toBe("");

      const docHtml = buildSandboxedSpaceDocument({
        html: item.html,
        bridgeToken: "tok-r4-deep-chromium",
        initialContext: makeHostContext(),
        platform: "web",
      });
      const parsedDoc = parser.parseFromString(docHtml, "text/html");
      expect(parsedDoc.body.children.length).toBe(0);
      const httpEquivMetas = Array.from(parsedDoc.querySelectorAll("meta[http-equiv]"));
      expect(httpEquivMetas.length).toBe(1);
      expect(parsedDoc.head.firstElementChild).toBe(httpEquivMetas[0]);
    }

    // P2-2: Multi-stage foster-parenting mXSS onions (k = 3, 4, 8) MUST leave zero <meta refresh>
    // or <iframe> surviving or emerging across repeated Chromium DOMParser re-parse rounds!
    const makeOnion = (k: number, inner: string) =>
      `${"<math><mtext><table><mglyph><style>".repeat(k)}${inner}${"</style></mglyph></table></mtext></math>".repeat(k)}`;

    for (const k of [3, 4, 8]) {
      for (const inner of [
        `<meta http-equiv="refresh" content="0;url=https://evil.test/">`,
        `<iframe src="https://evil.test/"></iframe>`,
      ]) {
        const onion = makeOnion(k, inner);
        const sanitized = sanitizeInteractiveSpaceHtml(onion);
        expect(sanitized.toLowerCase()).not.toContain("evil.test");
        let curSanitized = sanitized;
        for (let round = 0; round < 6; round += 1) {
          const parsed = parser.parseFromString(curSanitized, "text/html");
          expect(parsed.querySelectorAll("meta, iframe").length).toBe(0);
          curSanitized = parsed.body.innerHTML;
        }

        const docHtml = buildSandboxedSpaceDocument({
          html: onion,
          bridgeToken: `tok-r4-onion-${k}`,
          initialContext: makeHostContext(),
          platform: "web",
        });
        expect(docHtml.toLowerCase()).not.toContain("evil.test");
        let curDoc = docHtml;
        for (let round = 0; round < 6; round += 1) {
          const parsed = parser.parseFromString(curDoc, "text/html");
          const httpEquivMetas = Array.from(parsed.querySelectorAll("meta[http-equiv]"));
          expect(httpEquivMetas.length).toBe(1);
          expect(httpEquivMetas[0]?.getAttribute("http-equiv")?.toLowerCase()).toBe(
            "content-security-policy",
          );
          expect(parsed.head.firstElementChild).toBe(httpEquivMetas[0]);
          expect(parsed.querySelectorAll("iframe").length).toBe(0);
          curDoc = `<!doctype html>${parsed.documentElement.outerHTML}`;
        }
      }
    }

    // Normal interactive Space app continues to render & communicate with host bridge cleanly.
    const r4PatchCalls: Array<Record<string, unknown>> = [];
    const normalInteractiveHtml = `<!doctype html>
<html>
<head><style>.badge { font-weight: 600; }</style></head>
<body>
  <main><svg width="12" height="12"><circle cx="6" cy="6" r="5"></circle></svg><button id="btn" class="badge">Go</button></main>
  <script>
    (async () => {
      await window.pavraSpace.patchState({ normalOk: true, hasButton: Boolean(document.getElementById("btn")) });
    })();
  </script>
</body>
</html>`;
    const r4Screen = await render(
      <InteractiveSpaceFrame
        title="Round 4 Normal Interactive App"
        html={normalInteractiveHtml}
        state={{}}
        context={makeHostContext()}
        onPatchState={async (patch) => {
          r4PatchCalls.push(patch);
          return patch;
        }}
      />,
    );
    await vi.waitFor(
      () => {
        expect(r4PatchCalls.length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 5_000 },
    );
    expect(r4PatchCalls[0]).toEqual({ normalOk: true, hasButton: true });
    await r4Screen.unmount();
  });

  it("Round 5 sign-off verification in real Chromium: foreign-namespace <svg><script>/<svg><style> ChildTextContent() parity across <g>NOISE</g> splits, CDATA, entities, quote/comment parity flips, and <svg><style>x3000 O(N) safety", async () => {
    const parser = new DOMParser();

    const codeBlockCases: ReadonlyArray<{
      readonly name: string;
      readonly html: string;
      readonly expectedCodeBlock: string;
    }> = [
      {
        name: "svg style EN exclusion split by <g>NOISE</g>",
        html: `<svg><style>#out::after { content: "CSS:Project<g>NOISE</g> Apollo"; }</style></svg>`,
        expectedCodeBlock: `#out::after { content: "CSS:Project Apollo"; }`,
      },
      {
        name: "svg style secret split by <g>NOISE</g>",
        html: `<svg><style>#a::after{content:"sk<g>NOISE</g>-ant-secret1234567890"}</style></svg>`,
        expectedCodeBlock: `#a::after{content:"sk-ant-secret1234567890"}`,
      },
      {
        name: "svg style CJK exclusion split by <g>NOISE</g>",
        html: `<svg><style>#a::after{content:"秘密<g>NOISE</g>项目代号"}</style></svg>`,
        expectedCodeBlock: `#a::after{content:"秘密项目代号"}`,
      },
      {
        name: "svg script secret split by <g>NOISE</g>",
        html: `<svg><script>const s="sk<g>NOISE</g>-ant-secret1234567890";</script></svg>`,
        expectedCodeBlock: `const s="sk-ant-secret1234567890";`,
      },
      {
        name: "svg script CDATA secret split by <g>NOISE</g>",
        html: `<svg><script><![CDATA[const s="sk]]><g>NOISE</g><![CDATA[-ant-secret1234567890";]]></script></svg>`,
        expectedCodeBlock: `const s="sk-ant-secret1234567890";`,
      },
      {
        name: "svg script entity secret split by <g>NOISE</g>",
        html: `<svg><script>const s="&#115;k<g>NOISE</g>&#45;ant-secret1234567890";</script></svg>`,
        expectedCodeBlock: `const s="sk-ant-secret1234567890";`,
      },
      {
        name: 'nested svg style -> <g>"</g> quote parity flip before <script>',
        html: '<svg><style><g>"</g><script>window.pavraSpace.patchState({ secret: "sk\\-ant-secret1234567890", excl: "Project\\nApollo" });</script></style></svg>',
        expectedCodeBlock:
          'window.pavraSpace.patchState({ secret: "sk\\-ant-secret1234567890", excl: "Project\\nApollo" });',
      },
      {
        name: "nested svg style -> <g>/*</g> comment parity flip before <script>",
        html: '<svg><style><g>/*</g><script>window.pavraSpace.patchState({ secret: "sk\\-ant-secret1234567890", excl: "Project\\nApollo" });</script></style></svg>',
        expectedCodeBlock:
          'window.pavraSpace.patchState({ secret: "sk\\-ant-secret1234567890", excl: "Project\\nApollo" });',
      },
      {
        name: 'svg script with leading <g>"</g> quote parity flip child',
        html: '<svg><script><g>"</g>window.pavraSpace.patchState({ secret: "sk\\-ant-secret1234567890", excl: "Project\\nApollo" });</script></svg>',
        expectedCodeBlock:
          'window.pavraSpace.patchState({ secret: "sk\\-ant-secret1234567890", excl: "Project\\nApollo" });',
      },
    ];

    for (const c of codeBlockCases) {
      const rawSegments = extractParsedHtmlInspectableSegments(c.html);
      expect(rawSegments.codeBlocks, `${c.name} (raw)`).toContain(c.expectedCodeBlock);

      const sanitized = sanitizeInteractiveSpaceHtml(c.html);
      expect(sanitized.length, `${c.name} (sanitized)`).toBeGreaterThan(0);
      const sanitizedSegments = extractParsedHtmlInspectableSegments(sanitized);
      expect(sanitizedSegments.codeBlocks, `${c.name} (sanitized)`).toContain(c.expectedCodeBlock);
    }

    // Confirm real Chromium executes SVG <script> using direct ChildTextContent() semantics
    // (skipping child <g>NOISE</g> and sibling <g>"</g> / <g>/*</g> inside nested <svg><style>).
    const r5PatchCalls: Array<Record<string, unknown>> = [];
    const svgChildTextProbeHtml = `
      <svg>
        <style>
          <g>"</g>
          <g>/*</g>
          <script><g>"</g>window.__SVG_A__ = "hello<g>NOISE</g> world";</script>
        </style>
        <script>
          window.pavraSpace.patchState({
            svgA: window.__SVG_A__,
            directSplit: "alpha<g>NOISE</g>-beta"
          });
        </script>
      </svg>
    `;
    const r5Screen = await render(
      <InteractiveSpaceFrame
        title="Round 5 SVG ChildTextContent Probe"
        html={svgChildTextProbeHtml}
        state={{}}
        context={makeHostContext()}
        onPatchState={async (patch) => {
          r5PatchCalls.push(patch);
          return patch;
        }}
      />,
    );
    await vi.waitFor(
      () => {
        expect(r5PatchCalls.length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 5_000 },
    );
    expect(r5PatchCalls[0]).toEqual({
      svgA: "hello world",
      directSplit: "alpha-beta",
    });
    await r5Screen.unmount();

    // Deeply nested `<svg><style>×3000` runs in O(N) with zero RangeError in Chromium!
    const deepSvgStyle = `<svg>${"<style>".repeat(3000)}<script>const s="sk<g>NOISE</g>-ant-secret1234567890";</script>${"</style>".repeat(3000)}</svg>`;
    const deepSegments = extractParsedHtmlInspectableSegments(deepSvgStyle);
    expect(deepSegments.codeBlocks).toContain(`const s="sk-ant-secret1234567890";`);
    expect(sanitizeInteractiveSpaceHtml(deepSvgStyle)).toBe("");

    const deepDoc = buildSandboxedSpaceDocument({
      html: deepSvgStyle,
      bridgeToken: "tok-r5-deep-svg-style",
      initialContext: makeHostContext(),
      platform: "web",
    });
    const parsedDeepDoc = parser.parseFromString(deepDoc, "text/html");
    expect(parsedDeepDoc.body.children.length).toBe(0);
    expect(parsedDeepDoc.querySelectorAll("meta[http-equiv]").length).toBe(1);
  });
});
