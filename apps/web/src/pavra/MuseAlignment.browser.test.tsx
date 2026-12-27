import { useEffect } from "react";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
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
import {
  PavraJournalUpdate,
  type PavraJournal,
  type PavraJournalChange,
  type PavraSpacePage,
} from "@t3tools/contracts/pavraJournal";
import type {
  PavraMemoryCommandInput,
  PavraMemoryCommandResult,
  PavraMemorySnapshot,
} from "@t3tools/contracts/pavraMemory";
import type { PavraWorkspace, PavraWorkspaceChange } from "@t3tools/contracts/pavraWorkspace";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig, ServerConfigStreamEvent } from "@t3tools/contracts/server";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { ToastProvider, toastManager } from "~/components/ui/toast";
import { environmentCatalog } from "~/connection/catalog";
import { connectionAtomRuntime } from "~/connection/runtime";
import "~/index.css";
import { environmentPresentations } from "~/state/presentation";
import { projectEnvironment } from "~/state/projects";
import { environmentSession } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { render } from "../../test/render";
import { AssistantActivityDialog } from "./AssistantActivity";
import { AssistantIdentityView } from "./AssistantIdentityFiles";
import { AssistantEditor } from "./AssistantDrawer";
import { AssistantGoals } from "./AssistantGoals";
import { AssistantJournalFeedPage } from "./AssistantJournal";
import { AssistantLibraryBrowser } from "./AssistantLibraryBrowser";
import { AssistantMemoryPanel } from "./AssistantMemoryPanel";
import { AssistantQuickSearchDialog } from "./AssistantQuickSearchDialog";
import { AssistantSpacePageBoundary } from "./AssistantSpacePage";
import { AssistantChatBody, AssistantWorkspace } from "./AssistantWorkspace";

const ENV_ID = EnvironmentId.make("env-muse-align");
const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
const SIDE_THREAD = ThreadId.make("pavra-side-11111111-1111-4111-8111-111111111111");
const SPACE_ID = "22222222-2222-4222-8222-222222222222";
const GOAL_USER_ID = "44444444-4444-4444-8444-444444444444";
const GOAL_TRACK_ID = "55555555-5555-4555-8555-555555555555";
const GOAL_DONE_JAN = "66666666-6666-4666-8666-666666666666";
const GOAL_DONE_DEC = "77777777-7777-4777-8777-777777777777";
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

function makeWorkspace(overrides?: Partial<PavraWorkspace>): PavraWorkspace {
  return {
    version: 1,
    revision: 1,
    mainThreadId: MAIN_THREAD,
    goalTracking: true,
    goalReorder: true,
    displayName: "Pavra",
    preferences: "",
    reactions: [],
    spaces: [{ id: SPACE_ID, title: "Trip Plan", projectId: null, updatedAt: ISO }],
    chats: [],
    goals: [],
    saved: [],
    activity: {
      threadId: MAIN_THREAD,
      proposals: [],
      events: [],
      links: [],
    },
    tracking: {
      threadId: MAIN_THREAD,
      watches: [],
      checks: [],
    },
    ...overrides,
  };
}

function makeSession(overrides?: Partial<AssistantSession>): AssistantSession {
  const workspace = overrides?.workspace ?? makeWorkspace();
  return {
    threadRef: { environmentId: ENV_ID, threadId: MAIN_THREAD },
    workspace,
    journalSupported: true,
    tasksSupported: true,
    proactiveSupported: true,
    memorySupported: true,
    museSupported: true,
    save: async () => true,
    openChat: () => {},
    edit: () => {},
    openSpace: () => {},
    openSource: () => {},
    discuss: () => {},
    draft: () => true,
    ...overrides,
  };
}

const isValidJournalUpdate = Schema.is(PavraJournalUpdate);

function createHarness(options: {
  readonly threadId?: ThreadId;
  readonly memoryHandler?: (
    input: PavraMemoryCommandInput,
  ) => PavraMemoryCommandResult | Promise<PavraMemoryCommandResult>;
  readonly journalHandler?: (change: PavraJournalChange) => PavraJournal | Promise<PavraJournal>;
  readonly workspaceHandler?: (
    change: PavraWorkspaceChange,
  ) => PavraWorkspace | Promise<PavraWorkspace>;
  readonly initialMemory?: PavraMemorySnapshot;
  readonly liveMemory?: boolean;
  readonly initialJournal?: PavraJournal;
  readonly initialWorkspace?: PavraWorkspace;
  readonly initialSpacePage?: PavraSpacePage;
  readonly allowMemoryCommand?: boolean;
  readonly liveServerConfig?: boolean;
}) {
  const target = new PrimaryConnectionTarget({
    environmentId: ENV_ID,
    label: "Test Host",
    httpBaseUrl: "https://example.test",
    wsBaseUrl: "wss://example.test",
  });
  const serverConfig = {
    cwd: "/tmp/pavra-test",
    keybindingsConfigPath: "/tmp/pavra-test/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    settings: DEFAULT_SERVER_SETTINGS,
    pavraAssistant: true,
    pavraWorkspace: true,
    pavraJournal: true,
    pavraMemory: true,
    pavraProactive: true,
    pavraMuse: true,
    pavraHost: {
      role: "coordinator",
      id: "h".repeat(64),
      name: "Test Host",
      taskProgress: true,
      sideChatTasks: true,
    },
  } as unknown as ServerConfig;

  const threadRef = scopeThreadRef(ENV_ID, options.threadId ?? MAIN_THREAD);
  const memoryAtom = projectEnvironment.pavraMemoryAtom(threadRef);
  const journalAtom = projectEnvironment.pavraJournalAtom(threadRef);
  const workspaceAtom = projectEnvironment.pavraWorkspaceAtom(threadRef);
  const memoryListeners = new Set<(next: PavraMemorySnapshot) => void>();
  const journalListeners = new Set<(next: PavraJournal) => void>();
  const workspaceListeners = new Set<(next: PavraWorkspace) => void>();
  const configListeners = new Set<(next: ServerConfigStreamEvent) => void>();
  let latestMemory = options.initialMemory;
  let latestJournal = options.initialJournal;
  let latestWorkspace = options.initialWorkspace;
  let latestServerConfig = serverConfig;

  const rpcSession = {
    client: {
      [WS_METHODS.subscribeServerConfig]: () =>
        Stream.callback<ServerConfigStreamEvent>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              Queue.offerUnsafe(queue, {
                version: 1,
                type: "snapshot",
                config: latestServerConfig,
              });
              const listener = (next: ServerConfigStreamEvent) => {
                Queue.offerUnsafe(queue, next);
              };
              configListeners.add(listener);
              return listener;
            }),
            (listener) =>
              Effect.sync(() => {
                configListeners.delete(listener);
              }),
          ),
        ),
      [WS_METHODS.pavraSubscribeMemory]: () =>
        Stream.callback<PavraMemorySnapshot>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              if (latestMemory) Queue.offerUnsafe(queue, latestMemory);
              const listener = (next: PavraMemorySnapshot) => {
                Queue.offerUnsafe(queue, next);
              };
              memoryListeners.add(listener);
              return listener;
            }),
            (listener) =>
              Effect.sync(() => {
                memoryListeners.delete(listener);
              }),
          ),
        ),
      [WS_METHODS.pavraMemoryCommand]: (cmd: PavraMemoryCommandInput) =>
        Effect.promise(async () => {
          return options.memoryHandler
            ? await options.memoryHandler(cmd)
            : ({
                kind: "state" as const,
                snapshot: options.initialMemory!,
              } satisfies PavraMemoryCommandResult);
        }),
      [WS_METHODS.pavraSubscribeJournal]: () =>
        Stream.callback<PavraJournal>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              if (latestJournal) Queue.offerUnsafe(queue, latestJournal);
              const listener = (next: PavraJournal) => {
                Queue.offerUnsafe(queue, next);
              };
              journalListeners.add(listener);
              return listener;
            }),
            (listener) =>
              Effect.sync(() => {
                journalListeners.delete(listener);
              }),
          ),
        ),
      [WS_METHODS.pavraUpdateJournal]: (req: {
        readonly threadId: ThreadId;
        readonly revision: string;
        readonly change: PavraJournalChange;
      }) =>
        Effect.promise(async () => {
          // Validate against the real PavraJournalUpdate schema (including 64-hex revision!)
          // so invalid client payloads like revision:"0" always fail in tests just like on server.
          if (req.change.action === "visitFeed" && !isValidJournalUpdate(req)) {
            throw new Error("Invalid PavraJournalUpdate payload for visitFeed");
          }
          const next = options.journalHandler
            ? await options.journalHandler(req.change)
            : options.initialJournal!;
          latestJournal = next;
          for (const listener of journalListeners) listener(next);
          return next;
        }),
      [WS_METHODS.pavraSubscribeWorkspace]: () =>
        Stream.callback<PavraWorkspace>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              if (latestWorkspace) Queue.offerUnsafe(queue, latestWorkspace);
              const listener = (next: PavraWorkspace) => {
                Queue.offerUnsafe(queue, next);
              };
              workspaceListeners.add(listener);
              return listener;
            }),
            (listener) =>
              Effect.sync(() => {
                workspaceListeners.delete(listener);
              }),
          ),
        ),
      [WS_METHODS.pavraUpdateWorkspace]: (req: { readonly change: PavraWorkspaceChange }) =>
        Effect.promise(async () => {
          const next = options.workspaceHandler
            ? await options.workspaceHandler(req.change)
            : options.initialWorkspace!;
          latestWorkspace = next;
          for (const listener of workspaceListeners) listener(next);
          return next;
        }),
      [WS_METHODS.pavraUpdateSpacePage]: () => Effect.succeed(options.initialSpacePage!),
    },
  };

  const transportListeners = new Set<(connected: boolean) => void>();
  let transportConnected = true;
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_envId, effect) =>
    SubscriptionRef.make(transportConnected ? Option.some(rpcSession) : Option.none()).pipe(
      Effect.flatMap((sessionRef) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, {
          target,
          session: sessionRef,
        } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
      ),
    );
  const runStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["runStream"] = (
    _envId,
    stream,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const sessionRef = yield* SubscriptionRef.make(
          transportConnected ? Option.some(rpcSession) : Option.none(),
        );
        yield* Effect.forkScoped(
          Stream.callback<boolean>((queue) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                const listener = (connected: boolean) => {
                  Queue.offerUnsafe(queue, connected);
                };
                transportListeners.add(listener);
                return listener;
              }),
              (listener) =>
                Effect.sync(() => {
                  transportListeners.delete(listener);
                }),
            ),
          ).pipe(
            Stream.runForEach((connected) =>
              SubscriptionRef.set(sessionRef, connected ? Option.some(rpcSession) : Option.none()),
            ),
          ),
        );
        return Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, {
          target,
          session: sessionRef,
        } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      }),
    );
  const envRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    runStream,
    followStream: runStream,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

  const envServers = EnvironmentServers.EnvironmentServers.of({
    subscription: {},
    projection: () =>
      Stream.callback((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const emit = (cfg: ServerConfig) => {
              Queue.offerUnsafe(
                queue,
                Option.some({
                  config: cfg,
                  latestEvent: { version: 1, type: "snapshot", config: cfg },
                  source: "live" as const,
                }),
              );
            };
            emit(latestServerConfig);
            const listener = (next: ServerConfigStreamEvent) => {
              if (next.type === "snapshot") emit(next.config);
            };
            configListeners.add(listener);
            return listener;
          }),
          (listener) =>
            Effect.sync(() => {
              configListeners.delete(listener);
            }),
        ),
      ),
  } as unknown as EnvironmentServers.EnvironmentServers["Service"]);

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
    Context.add(EnvironmentServers.EnvironmentServers, envServers),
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
        AsyncResult.success({
          isReady: true,
          entries: options.liveServerConfig
            ? new Map([[ENV_ID, { target, profile: Option.none(), enabled: true }]])
            : new Map(),
        }),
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
      ...(options.liveServerConfig
        ? [
            seed(
              environmentCatalog.stateAtom(ENV_ID),
              AsyncResult.success({
                phase: "connected",
                error: null,
                traceId: null,
                routeId: null,
                reconnecting: false,
                refusedRouteIds: [],
              } as never),
              true,
            ),
          ]
        : [seed(environmentPresentations.presentationsAtom, presentations)]),
      seed(
        projectEnvironment.pavraMemoryCommand.permissionAtom(ENV_ID),
        options.allowMemoryCommand ?? true,
      ),
      seed(projectEnvironment.pavraUpdateWorkspace.permissionAtom(ENV_ID), true),
      seed(projectEnvironment.pavraUpdateJournal.permissionAtom(ENV_ID), true),
      seed(projectEnvironment.pavraUpdateSpacePage.permissionAtom(ENV_ID), true),
      seed(projectEnvironment.pavraWorkOverview.permissionAtom(ENV_ID), false),
      seed(projectEnvironment.pavraTasksAtom(threadRef), AsyncResult.success([]), true),
      ...(options.initialMemory
        ? [seed(memoryAtom, AsyncResult.success(options.initialMemory), !options.liveMemory)]
        : []),
      ...(options.initialJournal
        ? [seed(journalAtom, AsyncResult.success(options.initialJournal), false)]
        : []),
      ...(options.initialWorkspace
        ? [seed(workspaceAtom, AsyncResult.success(options.initialWorkspace), false)]
        : []),
      ...(options.initialSpacePage
        ? [
            seed(
              projectEnvironment.pavraSpacePageAtom(threadRef, SPACE_ID),
              AsyncResult.success(options.initialSpacePage),
              true,
            ),
          ]
        : []),
    ],
  });

  for (const atom of atoms) registry.mount(atom);
  const pushMemory = (next: PavraMemorySnapshot) => {
    latestMemory = next;
    for (const listener of memoryListeners) listener(next);
  };
  const pushWorkspace = (next: PavraWorkspace) => {
    latestWorkspace = next;
    for (const listener of workspaceListeners) listener(next);
  };
  const setMuseSupported = (enabled: boolean) => {
    latestServerConfig = { ...latestServerConfig, pavraMuse: enabled } as unknown as ServerConfig;
    const event: ServerConfigStreamEvent = {
      version: 1,
      type: "snapshot",
      config: latestServerConfig,
    };
    for (const listener of configListeners) listener(event);
  };
  const setTransportConnected = (connected: boolean) => {
    transportConnected = connected;
    for (const listener of transportListeners) listener(connected);
  };
  return { registry, pushMemory, pushWorkspace, setMuseSupported, setTransportConnected };
}

describe("Muse 16.1 strict alignment (Web browser)", () => {
  it("separates Feed Love (feedReaction) from Save excerpt, opens Why I created this post dialog, and dispatches Ideas 5-reason feedback & Reset ideas", async () => {
    await page.viewport(960, 900);
    const changes: PavraJournalChange[] = [];
    let currentJournal: PavraJournal = {
      threadId: MAIN_THREAD,
      revision: "j-rev-1",
      preferences: {
        autoNotes: true,
        autoBriefs: true,
        importantReminders: true,
        quietFrom: 1320,
        quietUntil: 480,
      },
      notes: [],
      shared: [],
      feed: [
        {
          id: "a".repeat(64),
          title: "Morning release digest",
          detail: "All checks green on Spark.",
          reason: "conversation",
          source: { kind: "message", threadId: MAIN_THREAD, messageId: "m-1" },
          updatedAt: ISO,
          editionKind: "morning",
          whyDidISeeThis: "Created from your morning release checklist.",
        },
      ],
      ideas: [
        {
          id: "b".repeat(64),
          title: "Automate weekly dependency check",
          detail: "Run a quick check every Monday.",
          reason: "followUp",
          source: { kind: "message", threadId: MAIN_THREAD, messageId: "m-2" },
          updatedAt: ISO,
          featured: true,
        },
      ],
      reminders: [],
      topics: [],
      briefing: { read: [], feedback: [], focus: "" },
      feedBrief: {
        text: "Focus on engineering updates",
        updatedAt: ISO,
        generating: false,
        lastGeneratedAt: ISO,
        lastResult: "updated",
        cooldownUntil: null,
      },
      proactiveBudget: {
        dailyEditionsUsed: 1,
        dailyEditionsMax: 5,
        urgentEditionsMax: 1,
        lastEditionAt: null,
      },
    };

    const { registry } = createHarness({
      initialJournal: currentJournal,
      journalHandler: (change) => {
        changes.push(change);
        if (change.action === "feedReaction") {
          currentJournal = {
            ...currentJournal,
            revision: `j-rev-${changes.length + 1}`,
            feed: currentJournal.feed.map((item) =>
              item.id === change.itemId
                ? change.reaction === "love"
                  ? { ...item, loved: true as const }
                  : (() => {
                      const { loved: _removed, ...rest } = item;
                      return rest;
                    })()
                : item,
            ),
          };
        } else if (change.action === "ideaFeedback") {
          // Real server removes the dismissed idea from active ideas immediately!
          currentJournal = {
            ...currentJournal,
            revision: `j-rev-${changes.length + 1}`,
            ideas: currentJournal.ideas.filter((item) => item.id !== change.itemId),
          };
        } else {
          currentJournal = {
            ...currentJournal,
            revision: `j-rev-${changes.length + 1}`,
          };
        }
        return currentJournal;
      },
    });

    const saveWorkspace = vi.fn(async (_change: PavraWorkspaceChange) => true);
    const session = makeSession({ save: saveWorkspace });

    // 1. Feed: Heart calls feedReaction (NOT workspace save!), and "Why I created this" opens Muse dialog.
    {
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantJournalFeedPage
              session={session}
              tab="feed"
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              tasks={[]}
              renderSaved={() => null}
            />
          </ToastProvider>
        </RegistryContext>,
      );

      await expect.element(page.getByText(/Today's editions: 1\/5/)).toBeVisible();
      await page.getByRole("button", { name: "Love", exact: true }).click();
      expect(changes.some((c) => c.action === "feedReaction" && c.reaction === "love")).toBe(true);
      expect(saveWorkspace).not.toHaveBeenCalled();

      await page.getByRole("button", { name: "Feedback · Morning release digest" }).click();
      await page.getByRole("menuitem", { name: "Why I created this" }).click();
      await expect.element(page.getByText("Why I created this post")).toBeVisible();
      await expect
        .element(page.getByText("Created from your morning release checklist."))
        .toBeVisible();
    }

    // 2. Ideas: immediate X dismiss + Give feedback 5-reason dialog + Reset ideas button.
    {
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantJournalFeedPage
              session={session}
              tab="ideas"
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              tasks={[]}
              renderSaved={() => null}
            />
          </ToastProvider>
        </RegistryContext>,
      );

      await expect.element(page.getByText("Featured")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Start chat" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Track as goal" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Create space" })).toBeVisible();

      await page.getByRole("button", { name: "Reset ideas" }).click();
      expect(changes.some((c) => c.action === "resetIdeas")).toBe(true);

      await page
        .getByRole("button", { name: "Hide this item · Automate weekly dependency check" })
        .click();
      expect(changes.some((c) => c.action === "ideaFeedback" && c.reason === "just_hide")).toBe(
        true,
      );

      await page.getByRole("button", { name: "Give feedback" }).click();
      await expect.element(page.getByText("Why dismiss this idea?")).toBeVisible();
      await page.getByRole("button", { name: "Too specific" }).click();
      await page.getByLabelText("Write something").fill("Keep it high level");
      await page.getByRole("button", { name: "Save" }).click();
      expect(
        changes.some(
          (c) =>
            c.action === "ideaFeedback" &&
            c.reason === "too_specific" &&
            c.note === "Keep it high level",
        ),
      ).toBe(true);
    }
  });

  it("Goal starters preserve edits when discussing and keep editor open when composer draft is busy; splits Goals vs Tracking and groups completed goals by month", async () => {
    await page.viewport(960, 900);
    const draftedPrompts: string[] = [];
    const onClose = vi.fn();

    {
      const session = makeSession({
        draft: (text) => {
          draftedPrompts.push(text);
          return false;
        },
      });
      await using _screen = await render(
        <AssistantEditor
          session={session}
          editor={{ type: "goal", starterId: "career" }}
          onClose={onClose}
        />,
      );

      const nameInput = page.getByLabelText("Name");
      await expect.element(nameInput).toHaveValue("Advance a key work milestone");
      await nameInput.fill("Ship Muse strict alignment");
      await page.getByRole("button", { name: "Discuss with assistant" }).click();
      expect(draftedPrompts[0]).toContain("Ship Muse strict alignment");
      expect(onClose).not.toHaveBeenCalled();
    }

    {
      const workspace = makeWorkspace({
        goals: [
          {
            id: GOAL_USER_ID,
            title: "Run 5k three times a week",
            spaceId: null,
            completed: false,
            detail: "",
            source: null,
            updatedAt: ISO,
            origin: "user_goal",
          },
          {
            id: GOAL_TRACK_ID,
            title: "Monitor Spark disk headroom",
            spaceId: null,
            completed: false,
            detail: "",
            source: null,
            updatedAt: ISO,
            origin: "assistant_tracking",
          },
          {
            id: GOAL_DONE_DEC,
            title: "Ship 2.16.0 release",
            spaceId: null,
            completed: true,
            detail: "",
            source: null,
            updatedAt: "2026-12-20T10:00:00.000Z",
            completedAt: "2026-12-20T10:00:00.000Z",
          },
          {
            id: GOAL_DONE_JAN,
            title: "Configure backup mirror",
            spaceId: null,
            completed: true,
            detail: "",
            source: null,
            updatedAt: "2026-01-15T10:00:00.000Z",
            completedAt: "2026-01-15T10:00:00.000Z",
          },
        ],
      });
      await using _screen = await render(<AssistantGoals session={makeSession({ workspace })} />);
      await expect.element(page.getByRole("heading", { name: /Goals/ })).toBeVisible();
      await expect.element(page.getByRole("heading", { name: /Tracking/ })).toBeVisible();
      await page.getByRole("button", { name: /View completed/ }).click();
      await expect.element(page.getByText("Completed goals")).toBeVisible();
      await expect.element(page.getByText("Ship 2.16.0 release")).toBeVisible();
      await expect.element(page.getByText("Configure backup mirror")).toBeVisible();
    }
  });

  it("renders Status Identity tab with SOUL & MEMORY ACCESS WITH CARE cards, Space Stage controls, and clears stale retrievalTest on edit", async () => {
    await page.viewport(960, 900);
    const memoryCommands: PavraMemoryCommandInput[] = [];
    const memorySnapshot: PavraMemorySnapshot = {
      bindingId: "11111111-1111-4111-8111-111111111111",
      threadId: MAIN_THREAD,
      scope: "main",
      paused: false,
      revision: "a".repeat(64),
      content: "- Prefers concise updates",
      activeVersionId: null,
      versions: [],
      claims: [],
      conflicts: [],
      dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
      retrieval: {
        embedding: {
          enabled: true,
          baseUrl: "http://127.0.0.1:8081/v1",
          model: "bge-m3",
          hasApiKey: false,
        },
        rerank: {
          enabled: false,
          baseUrl: "",
          model: "",
          hasApiKey: false,
        },
        activeMode: "hybrid",
        degradedToLexical: false,
        healthStatus: "hybrid",
        indexStats: {
          indexedEntries: 12,
          totalEntries: 12,
          embeddingModel: "bge-m3",
          embeddingDim: 1024,
        },
      },
      exclusionCount: 0,
    };

    const spacePage: PavraSpacePage = {
      spaceId: SPACE_ID,
      revision: "p-rev-1",
      editorThreadId: null,
      editorArchived: false,
      versions: [
        {
          version: 1,
          content: "# Itinerary\n[ ] Book train",
          updatedAt: ISO,
          restoredFrom: null,
        },
      ],
      proposal: {
        messageId: "m-prop",
        content: "# Itinerary\n[x] Book train",
        updatedAt: ISO,
      },
    };

    const { registry } = createHarness({
      initialMemory: memorySnapshot,
      initialSpacePage: spacePage,
      memoryHandler: (input) => {
        memoryCommands.push(input);
        if (input.action === "listIdentityFiles") {
          return {
            kind: "identityFiles",
            files: [
              { fileName: "SOUL.md", exists: true, updatedAt: ISO, lineCount: 12, charCount: 420 },
              { fileName: "MEMORY.md", exists: true, updatedAt: ISO, lineCount: 8, charCount: 300 },
              { fileName: "USER.md", exists: true, updatedAt: ISO, lineCount: 4, charCount: 100 },
            ],
          };
        }
        if (input.action === "testRetrievalAdapter") {
          return {
            kind: "retrievalTest",
            result: {
              embedding: { ok: true, latencyMs: 14, message: "OK (dim 1024)" },
            },
          };
        }
        if (input.action === "reindexMemory") {
          return {
            kind: "reindex",
            stats: { indexedEntries: 12, totalEntries: 12, embeddingModel: "bge-m3" },
            snapshot: memorySnapshot,
          };
        }
        if (input.action === "exportSpaceHtml") {
          return {
            kind: "spaceHtml",
            spaceId: SPACE_ID,
            filename: "trip-plan.html",
            html: "<!doctype html><html><body>Trip Plan</body></html>",
          };
        }
        return { kind: "state", snapshot: memorySnapshot };
      },
    });

    const session = makeSession();

    {
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantActivityDialog
              session={session}
              tasksSupported
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              editIdentity={() => {}}
              onClose={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );

      await page.getByRole("tab", { name: "Approvals" }).click();
      await page.getByRole("tab", { name: "Identity" }).click();
      await expect.element(page.getByText("SOUL", { exact: true })).toBeVisible();
      await expect.element(page.getByText("MEMORY", { exact: true })).toBeVisible();
      await expect.element(page.getByText("ACCESS WITH CARE").first()).toBeVisible();
    }

    {
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantMemoryPanel
              session={session}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );

      await page.getByRole("button", { name: /Retrieval settings/ }).click();
      await expect.element(page.getByText(/Semantic index: 12\/12/)).toBeVisible();
      await page.getByRole("button", { name: "Test connection" }).click();
      await expect.element(page.getByText(/OK \(dim 1024\)/)).toBeVisible();

      await page.getByLabelText("Base URL").first().fill("http://127.0.0.1:9999/v1");
      await expect.element(page.getByText(/OK \(dim 1024\)/)).not.toBeInTheDocument();

      await page.getByRole("button", { name: "Rebuild semantic index" }).click();
      expect(memoryCommands.some((cmd) => cmd.action === "reindexMemory")).toBe(true);
    }

    {
      await using _screen = await render(
        <RegistryContext value={registry}>
          <AssistantSpacePageBoundary
            session={session}
            space={{ id: SPACE_ID, title: "Trip Plan", projectId: null, updatedAt: ISO }}
            viewingPage
            onOpenPage={() => {}}
            onClosePage={() => {}}
            overviewBeforeCard={null}
            overviewAfterCard={null}
          />
        </RegistryContext>,
      );

      await expect.element(page.getByText("Space proposal")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Change something" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Download HTML" })).toBeVisible();
      await page.getByRole("button", { name: "Mobile" }).click();
      await expect
        .element(page.getByRole("button", { name: "Mobile" }))
        .toHaveAttribute("aria-pressed", "true");
    }
  });

  it("enforces createOnly conflict protection, 2.16.0 museSupported gating, side-chat memory scope guard, Approvals fallback, deferred idea activation, and completed subgoal context", async () => {
    await page.viewport(960, 900);

    // 1. Library createOnly conflict keeps dialog open with alert (UI P1 #1)
    {
      const libCommands: PavraMemoryCommandInput[] = [];
      const { registry } = createHarness({
        memoryHandler: (input) => {
          libCommands.push(input);
          if (input.action === "listLibraryFiles") {
            return { kind: "libraryFiles", dir: "", entries: [], total: 0, truncated: false };
          }
          if (input.action === "writeLibraryFile") {
            return {
              kind: "libraryFileSaved",
              path: input.path,
              revision: "rev-existing",
              conflict: true,
            };
          }
          return { kind: "libraryFiles", dir: "", entries: [], total: 0, truncated: false };
        },
      });
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantLibraryBrowser
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
            />
          </ToastProvider>
        </RegistryContext>,
      );

      await page.getByRole("button", { name: "New file" }).click();
      await page.getByLabelText("Name").fill("notes.md");
      await page.getByRole("button", { name: "Save" }).click();
      expect(
        libCommands.some(
          (cmd) =>
            cmd.action === "writeLibraryFile" && cmd.path === "notes.md" && cmd.createOnly === true,
        ),
      ).toBe(true);
      await expect
        .element(page.getByText("A file already exists at this path. Choose a different name."))
        .toBeVisible();
    }

    // 2. Legacy 2.16.0 server (museSupported: false) never dispatches Muse-only journal RPCs (UI P1 #3)
    {
      const legacyChanges: PavraJournalChange[] = [];
      const legacyJournal: PavraJournal = {
        threadId: MAIN_THREAD,
        revision: "j-legacy-1",
        preferences: {
          autoNotes: true,
          autoBriefs: true,
          importantReminders: true,
          quietFrom: 1320,
          quietUntil: 480,
        },
        notes: [],
        shared: [],
        feed: [
          {
            id: "c".repeat(64),
            title: "Legacy feed post",
            detail: "From 2.16.0 host",
            reason: "conversation",
            source: { kind: "message", threadId: MAIN_THREAD, messageId: "m-legacy" },
            updatedAt: ISO,
          },
        ],
        ideas: [],
        reminders: [],
        topics: [],
        briefing: { read: [], feedback: [], focus: "" },
      };
      const { registry } = createHarness({
        initialJournal: legacyJournal,
        journalHandler: (change) => {
          legacyChanges.push(change);
          return legacyJournal;
        },
      });
      const saveWorkspace = vi.fn(async () => true);
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantJournalFeedPage
              session={makeSession({ museSupported: false, save: saveWorkspace })}
              tab="feed"
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              tasks={[]}
              renderSaved={() => null}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: "Save for later", exact: true }).click();
      expect(saveWorkspace).toHaveBeenCalledTimes(1);
      expect(legacyChanges).toHaveLength(0);
    }

    // 3. Side chat hides Pause, Dreaming, Versions, Raw Editor, Retrieval, and Identity files (UI P2 #4)
    {
      const sideMemory: PavraMemorySnapshot = {
        bindingId: "11111111-1111-4111-8111-111111111111",
        threadId: SIDE_THREAD,
        scope: "side",
        paused: false,
        revision: "b".repeat(64),
        content: "",
        activeVersionId: null,
        versions: [],
        claims: [],
        conflicts: [],
        dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
        retrieval: {
          embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
          rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
          activeMode: "lexical",
          degradedToLexical: false,
          healthStatus: "lexical",
        },
        exclusionCount: 0,
      };
      const { registry } = createHarness({
        threadId: SIDE_THREAD,
        initialMemory: sideMemory,
      });
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantMemoryPanel
              session={makeSession({ threadRef: { environmentId: ENV_ID, threadId: SIDE_THREAD } })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await expect.element(page.getByText("Pause memory")).not.toBeInTheDocument();
      await expect.element(page.getByText("Retrieval settings")).not.toBeInTheDocument();
      await expect.element(page.getByText("Version history")).not.toBeInTheDocument();
      await expect.element(page.getByPlaceholder("Find memories to forget…")).toBeVisible();
    }

    // 4. Web Memory panel shows Rebuild button even without indexStats and ignores late explainClaim after close (UI P2 #17, #18)
    {
      const pendingExplain: { resolve?: (v: PavraMemoryCommandResult) => void } = {};
      const claimMemory: PavraMemorySnapshot = {
        bindingId: "11111111-1111-4111-8111-111111111111",
        threadId: MAIN_THREAD,
        scope: "main",
        paused: false,
        revision: "c".repeat(64),
        content: "- Uses bge-m3",
        activeVersionId: null,
        versions: [],
        claims: [
          {
            claimId: "claim-1",
            kind: "preference",
            salience: "high",
            text: "Uses local bge-m3 embeddings",
            speaker: "user",
            confidence: 0.9,
            status: "active",
            createdAt: ISO,
            updatedAt: ISO,
            evidenceHandles: [],
          },
        ],
        conflicts: [],
        dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
        retrieval: {
          embedding: {
            enabled: true,
            baseUrl: "http://127.0.0.1:8081/v1",
            model: "bge-m3",
            hasApiKey: false,
          },
          rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
          activeMode: "hybrid",
          degradedToLexical: false,
          healthStatus: "hybrid",
        },
        exclusionCount: 0,
      };
      const { registry } = createHarness({
        initialMemory: claimMemory,
        memoryHandler: (input) => {
          if (input.action === "explainClaim") {
            return new Promise<PavraMemoryCommandResult>((resolve) => {
              pendingExplain.resolve = resolve;
            });
          }
          return { kind: "state", snapshot: claimMemory };
        },
      });
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantMemoryPanel
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );

      await page.getByRole("button", { name: /Retrieval settings/ }).click();
      await expect.element(page.getByText(/Not indexed yet/)).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Rebuild semantic index" }))
        .toBeVisible();

      await page.getByRole("button", { name: "Why remembered" }).click();
      await expect.element(page.getByRole("heading", { name: /provenance/i })).toBeVisible();
      await page.getByRole("button", { name: "Close" }).first().click();
      await expect
        .element(page.getByRole("heading", { name: /provenance/i }))
        .not.toBeInTheDocument();

      pendingExplain.resolve?.({
        kind: "claimDetail",
        claim: claimMemory.claims[0]!,
        relatedConflicts: [],
        predecessorChain: [],
      });
      await Promise.resolve();
      await Promise.resolve();
      await expect
        .element(page.getByRole("heading", { name: /provenance/i }))
        .not.toBeInTheDocument();
    }

    // 5. Completed subgoal under active parent shows in Completed goals with ancestor breadcrumb (UI P2 #12)
    {
      const workspace = makeWorkspace({
        goals: [
          {
            id: GOAL_USER_ID,
            title: "Launch Q1 Platform",
            spaceId: null,
            completed: false,
            detail: "",
            source: null,
            updatedAt: ISO,
            origin: "user_goal",
          },
          {
            id: GOAL_DONE_DEC,
            parentId: GOAL_USER_ID,
            title: "Finish API schema",
            spaceId: null,
            completed: true,
            detail: "",
            source: null,
            updatedAt: "2026-12-20T10:00:00.000Z",
            completedAt: "2026-12-20T10:00:00.000Z",
          },
        ],
      });
      await using _screen = await render(<AssistantGoals session={makeSession({ workspace })} />);
      await page.getByRole("button", { name: /View completed/ }).click();
      const completedDialog = page.getByRole("dialog");
      await expect.element(completedDialog.getByText("Finish API schema")).toBeVisible();
      await expect.element(completedDialog.getByText("Launch Q1 Platform")).toBeVisible();
    }
  });

  it("closes Round 2 UI findings: unfocused main receipt guard, legacy Ideas save, capability downgrade gating, Start chat activation failure toast, cleared starter fallback, truncated conflict reload, synthetic onboarding summary, and Quick Search path reveal + filter clamp", async () => {
    await page.viewport(960, 900);

    // P1 #2: Unfocused window does NOT send markChatSeen; focus sends once; clearing mainUnreadCount does NOT resend
    {
      const seenChanges: PavraWorkspaceChange[] = [];
      let currentWs = makeWorkspace({ revision: 1, mainUnreadCount: 3 });
      const { registry } = createHarness({
        initialWorkspace: currentWs,
        workspaceHandler: (change) => {
          seenChanges.push(change);
          currentWs = { ...currentWs, revision: currentWs.revision + 1, mainUnreadCount: 0 };
          return currentWs;
        },
      });
      const focusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
      try {
        await using _screen = await render(
          <RegistryContext value={registry}>
            <ToastProvider>
              <AssistantWorkspace
                threadRef={{ environmentId: ENV_ID, threadId: MAIN_THREAD }}
                tasksSupported={false}
                journalSupported={false}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                onOpenThread={() => {}}
                onDraft={() => true}
                onRevealMessage={() => false}
                onSettings={() => {}}
              >
                <AssistantChatBody>
                  <div>Chat Body</div>
                </AssistantChatBody>
              </AssistantWorkspace>
            </ToastProvider>
          </RegistryContext>,
        );
        await expect.element(page.getByText("Chat Body")).toBeVisible();
        await Promise.resolve();
        await Promise.resolve();
        expect(seenChanges.filter((c) => c.action === "markChatSeen")).toHaveLength(0);

        focusSpy.mockReturnValue(true);
        window.dispatchEvent(new Event("focus"));
        await vi.waitFor(() => {
          expect(seenChanges.filter((c) => c.action === "markChatSeen")).toHaveLength(1);
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(seenChanges.filter((c) => c.action === "markChatSeen")).toHaveLength(1);
      } finally {
        focusSpy.mockRestore();
      }
    }

    // P2 #3a: Legacy Ideas (museSupported: false) restores Save for later for message-backed Idea
    {
      const legacyChanges: PavraJournalChange[] = [];
      const legacyIdeasJournal: PavraJournal = {
        threadId: MAIN_THREAD,
        revision: "j-legacy-idea-1",
        preferences: {
          autoNotes: true,
          autoBriefs: true,
          importantReminders: true,
          quietFrom: 1320,
          quietUntil: 480,
        },
        notes: [],
        shared: [],
        feed: [],
        ideas: [
          {
            id: "d".repeat(64),
            title: "Legacy Idea from chat",
            detail: "Follow up on this message",
            reason: "conversation",
            source: { kind: "message", threadId: MAIN_THREAD, messageId: "m-legacy-idea" },
            updatedAt: ISO,
          },
        ],
        reminders: [],
        topics: [],
        briefing: { read: [], feedback: [], focus: "" },
      };
      const { registry } = createHarness({
        initialJournal: legacyIdeasJournal,
        journalHandler: (change) => {
          legacyChanges.push(change);
          return legacyIdeasJournal;
        },
      });
      const saveWorkspace = vi.fn(async () => true);
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantJournalFeedPage
              session={makeSession({ museSupported: false, save: saveWorkspace })}
              tab="ideas"
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              tasks={[]}
              renderSaved={() => null}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: "Save for later", exact: true }).click();
      expect(saveWorkspace).toHaveBeenCalledTimes(1);
      expect(legacyChanges).toHaveLength(0);
    }

    // P2 #3b: Capability downgrade closes Give feedback dialog and prevents second Muse-only RPC
    {
      const museChanges: PavraJournalChange[] = [];
      const ideaId = "e".repeat(64);
      const ideasJournal: PavraJournal = {
        threadId: MAIN_THREAD,
        revision: "j-idea-cap-1",
        preferences: {
          autoNotes: true,
          autoBriefs: true,
          importantReminders: true,
          quietFrom: 1320,
          quietUntil: 480,
        },
        notes: [],
        shared: [],
        feed: [],
        ideas: [
          {
            id: ideaId,
            title: "Refactor build cache",
            detail: "Speed up CI builds",
            reason: "conversation",
            source: { kind: "message", threadId: MAIN_THREAD, messageId: "m-cap" },
            updatedAt: ISO,
          },
        ],
        reminders: [],
        topics: [],
        briefing: { read: [], feedback: [], focus: "" },
      };
      const { registry } = createHarness({
        initialJournal: ideasJournal,
        journalHandler: (change) => {
          museChanges.push(change);
          return { ...ideasJournal, revision: `j-idea-cap-${museChanges.length + 1}` };
        },
      });
      await using screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantJournalFeedPage
              session={makeSession({ museSupported: true })}
              tab="ideas"
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              tasks={[]}
              renderSaved={() => null}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: "Hide this item · Refactor build cache" }).click();
      await expect.element(page.getByRole("button", { name: "Give feedback" })).toBeVisible();
      await page.getByRole("button", { name: "Give feedback" }).click();
      await expect
        .element(page.getByRole("dialog", { name: "Why dismiss this idea?" }))
        .toBeVisible();

      await screen.rerender(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantJournalFeedPage
              session={makeSession({ museSupported: false })}
              tab="ideas"
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              tasks={[]}
              renderSaved={() => null}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await expect
        .element(page.getByRole("dialog", { name: "Why dismiss this idea?" }))
        .not.toBeInTheDocument();
      expect(museChanges.filter((c) => c.action === "ideaFeedback")).toHaveLength(1);
    }

    // P2 #8: Start chat activation failure still reports error toast after AssistantJournal unmounts
    {
      const ideaId = "f".repeat(64);
      const ws = makeWorkspace({ revision: 1 });
      const ideasJournal: PavraJournal = {
        threadId: MAIN_THREAD,
        revision: "j-act-1",
        preferences: {
          autoNotes: true,
          autoBriefs: true,
          importantReminders: true,
          quietFrom: 1320,
          quietUntil: 480,
        },
        notes: [],
        shared: [],
        feed: [],
        ideas: [
          {
            id: ideaId,
            title: "Explore solar storage",
            detail: "Compare home battery payback",
            reason: "conversation",
            source: { kind: "message", threadId: MAIN_THREAD, messageId: "m-act" },
            updatedAt: ISO,
          },
        ],
        reminders: [],
        topics: [],
        briefing: { read: [], feedback: [], focus: "" },
      };
      const { registry } = createHarness({
        initialWorkspace: ws,
        initialJournal: ideasJournal,
        journalHandler: async (change) => {
          if (change.action === "activateIdea") {
            throw new Error("Activation failed on server");
          }
          return ideasJournal;
        },
      });
      const focusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
      try {
        await using _screen = await render(
          <RegistryContext value={registry}>
            <ToastProvider>
              <AssistantWorkspace
                threadRef={{ environmentId: ENV_ID, threadId: MAIN_THREAD }}
                tasksSupported={false}
                journalSupported
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                onOpenThread={() => {}}
                onDraft={() => true}
                onRevealMessage={() => false}
                onSettings={() => {}}
              >
                <AssistantChatBody>
                  <div>Active Chat View</div>
                </AssistantChatBody>
              </AssistantWorkspace>
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("button", { name: "Ideas" }).click();
        await expect.element(page.getByText("Explore solar storage")).toBeVisible();
        await page.getByRole("button", { name: "Start chat" }).click();
        await expect.element(page.getByText("Active Chat View")).toBeVisible();
        await expect.element(page.getByText(/Could not save/i)).toBeVisible();
      } finally {
        focusSpy.mockRestore();
      }
    }

    // P2 #10: Clearing both fields after applying Career starter falls back to neutral discuss prompt
    {
      const drafted: string[] = [];
      await using _screen = await render(
        <AssistantEditor
          editor={{ type: "goal" }}
          session={makeSession({
            draft: (text) => {
              drafted.push(text);
              return true;
            },
          })}
          onClose={() => {}}
        />,
      );
      await page.getByRole("button", { name: "Career" }).click();
      await page.getByLabelText("Name").fill("");
      await page.getByLabelText("Details").fill("");
      await page.getByRole("button", { name: "Discuss with assistant" }).click();
      expect(drafted).toHaveLength(1);
      expect(drafted[0]?.toLowerCase()).not.toContain("career");
    }

    // P2 #15b + P3-1 + P3-2: Truncated conflict reload exits edit mode, Quick Search path reveal opens nested file, and filter clamps to <= 160 chars
    {
      const listQueries: string[] = [];
      const readPaths: string[] = [];
      let readCount = 0;
      const { registry } = createHarness({
        memoryHandler: (input) => {
          if (input.action === "listLibraryFiles") {
            if (input.query) listQueries.push(input.query);
            return {
              kind: "libraryFiles",
              dir: input.subpath ?? "",
              entries: [
                {
                  path: "notes/deep.md",
                  name: "deep.md",
                  kind: "file",
                  sizeBytes: 32,
                  updatedAt: ISO,
                },
              ],
              total: 1,
              truncated: false,
            };
          }
          if (input.action === "readLibraryFile") {
            readPaths.push(input.path);
            readCount += 1;
            return {
              kind: "libraryFileContent",
              path: input.path,
              content: readCount === 1 ? "Initial small note" : "Large truncated preview...",
              revision: readCount === 1 ? "1".repeat(64) : "2".repeat(64),
              sizeBytes: readCount === 1 ? 18 : 90000,
              updatedAt: ISO,
              truncated: readCount > 1,
            };
          }
          if (input.action === "writeLibraryFile") {
            return {
              kind: "libraryFileSaved",
              path: input.path,
              revision: "2".repeat(64),
              conflict: true,
            };
          }
          return { kind: "libraryFiles", dir: "", entries: [], total: 0, truncated: false };
        },
      });
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantLibraryBrowser
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              revealTarget={{ path: "notes/deep.md", kind: "file", token: 1 }}
            />
          </ToastProvider>
        </RegistryContext>,
      );

      // P3-1: Auto-revealed nested file opens immediately
      await expect.element(page.getByText("Initial small note")).toBeVisible();
      expect(readPaths).toContain("notes/deep.md");

      // P2 #15b: Edit -> save conflict -> Reload latest (truncated) -> exits edit mode
      await page.getByRole("button", { name: "Edit" }).click();
      await page.getByRole("button", { name: "Save" }).click();
      await expect.element(page.getByRole("button", { name: "Reload latest" })).toBeVisible();
      await page.getByRole("button", { name: "Reload latest" }).click();
      await expect.element(page.getByText("Large truncated preview...")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Save" })).not.toBeInTheDocument();
      await page.getByRole("button", { name: "Close" }).first().click();

      // P3-2: Filter query clamped to 160 chars
      const filterInput = page.getByLabelText("Filter files");
      await filterInput.fill("x".repeat(200));
      await vi.waitFor(() => {
        expect(listQueries.length).toBeGreaterThan(0);
      });
      expect(Math.max(...listQueries.map((q) => q.length))).toBeLessThanOrEqual(160);
    }

    // P2 #22: Onboarding summary highlights never invoke openSource on synthetic pavra-starter sources
    {
      const openSource = vi.fn();
      const onboardingJournal: PavraJournal = {
        threadId: MAIN_THREAD,
        revision: "j-onboard-1",
        preferences: {
          autoNotes: true,
          autoBriefs: true,
          importantReminders: true,
          quietFrom: 1320,
          quietUntil: 480,
        },
        notes: [],
        shared: [],
        feed: [
          {
            id: "1".repeat(64),
            title: "Raw English daily brief seed",
            detail: "Raw English detail",
            reason: "conversation",
            origin: "onboarding",
            source: {
              kind: "message",
              threadId: MAIN_THREAD,
              messageId: "pavra-starter:daily-brief",
            },
            updatedAt: ISO,
          },
        ],
        ideas: [
          {
            id: "2".repeat(64),
            title: "Raw English first goal seed",
            detail: "Raw English idea detail",
            reason: "conversation",
            origin: "onboarding",
            source: {
              kind: "message",
              threadId: MAIN_THREAD,
              messageId: "pavra-starter:first-goal",
            },
            updatedAt: ISO,
          },
        ],
        reminders: [],
        topics: [],
        briefing: { read: [], feedback: [], focus: "" },
      };
      const { registry } = createHarness({ initialJournal: onboardingJournal });
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantJournalFeedPage
              session={makeSession({ openSource })}
              tab="feed"
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              tasks={[]}
              renderSaved={() => null}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /Since your last read/ }).click();
      await expect.element(page.getByText("Raw English first goal seed")).not.toBeInTheDocument();
      await expect.element(page.getByText("Raw English daily brief seed")).not.toBeInTheDocument();
      expect(openSource).not.toHaveBeenCalled();
    }
  });

  it("closes Round 3 UI findings: explicit seenAt & non-duplicate receipts across workspace updates, deferred goal downgrade guard, legacy synthetic card cleanup, read-only Quick Search reveal, closed file no-reopen, and All files permission gate", async () => {
    await page.viewport(960, 900);

    // P1 #2: markChatSeen always includes explicit seenAt, and does NOT duplicate after workspace update + resolve + refocus
    {
      const seenChanges: Array<Extract<PavraWorkspaceChange, { readonly action: "markChatSeen" }>> =
        [];
      const firstSeenGate = Promise.withResolvers<void>();
      const ws1 = makeWorkspace({ revision: 1, mainUnreadCount: 2 });
      const { registry, pushWorkspace } = createHarness({
        initialWorkspace: ws1,
        workspaceHandler: async (change) => {
          if (change.action === "markChatSeen") {
            seenChanges.push(change);
            if (seenChanges.length === 1) {
              await firstSeenGate.promise;
            }
          }
          return makeWorkspace({ revision: 3, mainUnreadCount: 0 });
        },
      });
      const focusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
      try {
        await using _screen = await render(
          <RegistryContext value={registry}>
            <ToastProvider>
              <AssistantWorkspace
                threadRef={{ environmentId: ENV_ID, threadId: MAIN_THREAD }}
                tasksSupported={false}
                journalSupported={false}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                onOpenThread={() => {}}
                onDraft={() => true}
                onRevealMessage={() => false}
                onSettings={() => {}}
              >
                <AssistantChatBody>
                  <div>Chat Receipt Test</div>
                </AssistantChatBody>
              </AssistantWorkspace>
            </ToastProvider>
          </RegistryContext>,
        );
        await vi.waitFor(() => {
          expect(seenChanges).toHaveLength(1);
        });
        expect(typeof seenChanges[0]?.seenAt).toBe("string");
        // Publish unrelated workspace update while markChatSeen is still in flight
        pushWorkspace(makeWorkspace({ revision: 2, mainUnreadCount: 2 }));
        await Promise.resolve();
        // Resolve the in-flight markChatSeen, then blur & refocus
        firstSeenGate.resolve();
        await Promise.resolve();
        await Promise.resolve();
        focusSpy.mockReturnValue(false);
        window.dispatchEvent(new Event("blur"));
        focusSpy.mockReturnValue(true);
        window.dispatchEvent(new Event("focus"));
        await Promise.resolve();
        await Promise.resolve();
        expect(seenChanges).toHaveLength(1);
      } finally {
        focusSpy.mockRestore();
      }
    }

    // P2 #3b: Deferred goal editor from Ideas respects live capability downgrade to pavraMuse:false
    {
      const journalChanges: PavraJournalChange[] = [];
      const workspaceChanges: PavraWorkspaceChange[] = [];
      const ideaId = "e".repeat(64);
      const ws = makeWorkspace({ revision: 1 });
      const ideasJournal: PavraJournal = {
        threadId: MAIN_THREAD,
        revision: "j-deg-1",
        preferences: {
          autoNotes: true,
          autoBriefs: true,
          importantReminders: true,
          quietFrom: 1320,
          quietUntil: 480,
        },
        notes: [],
        shared: [],
        feed: [],
        ideas: [
          {
            id: ideaId,
            title: "Plan marathon training",
            detail: "Build a 12-week schedule",
            reason: "conversation",
            source: { kind: "message", threadId: MAIN_THREAD, messageId: "m-run" },
            updatedAt: ISO,
          },
        ],
        reminders: [],
        topics: [],
        briefing: { read: [], feedback: [], focus: "" },
      };
      const { registry, setMuseSupported } = createHarness({
        liveServerConfig: true,
        initialWorkspace: ws,
        initialJournal: ideasJournal,
        workspaceHandler: (change) => {
          workspaceChanges.push(change);
          return makeWorkspace({ revision: 2 });
        },
        journalHandler: (change) => {
          journalChanges.push(change);
          return ideasJournal;
        },
      });
      const focusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
      try {
        await using _screen = await render(
          <RegistryContext value={registry}>
            <ToastProvider>
              <AssistantWorkspace
                threadRef={{ environmentId: ENV_ID, threadId: MAIN_THREAD }}
                tasksSupported={false}
                journalSupported
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                onOpenThread={() => {}}
                onDraft={() => true}
                onRevealMessage={() => false}
                onSettings={() => {}}
              >
                <AssistantChatBody>
                  <div>Downgrade Chat Body</div>
                </AssistantChatBody>
              </AssistantWorkspace>
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("button", { name: "Ideas" }).click();
        await expect.element(page.getByText("Plan marathon training")).toBeVisible();
        await page.getByRole("button", { name: "Track as goal" }).click();
        await expect.element(page.getByRole("dialog", { name: "Create a goal" })).toBeVisible();
        // Downgrade host Muse capability while goal editor is open
        setMuseSupported(false);
        await page.getByRole("button", { name: "Save" }).click();
        await vi.waitFor(() => {
          expect(workspaceChanges.some((c) => c.action === "goal")).toBe(true);
        });
        await Promise.resolve();
        expect(journalChanges.filter((c) => c.action === "activateIdea")).toHaveLength(0);
      } finally {
        focusSpy.mockRestore();
      }
    }

    // P2 #22: Legacy journal card (no briefing) hides Save & View source for synthetic onboarding items
    {
      const openSource = vi.fn();
      const legacyJournal: PavraJournal = {
        threadId: MAIN_THREAD,
        revision: "j-leg-1",
        preferences: {
          autoNotes: true,
          autoBriefs: true,
          importantReminders: true,
          quietFrom: 1320,
          quietUntil: 480,
        },
        notes: [],
        shared: [],
        feed: [
          {
            id: "a".repeat(64),
            title: "Raw English daily brief",
            detail: "Raw English detail",
            reason: "conversation",
            origin: "onboarding",
            source: {
              kind: "message",
              threadId: MAIN_THREAD,
              messageId: "pavra-starter:daily-brief",
            },
            updatedAt: ISO,
          },
        ],
        ideas: [],
        reminders: [],
        topics: [],
      };
      const { registry } = createHarness({ initialJournal: legacyJournal });
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantJournalFeedPage
              session={makeSession({ openSource })}
              tab="feed"
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              tasks={[]}
              renderSaved={() => null}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await expect
        .element(page.getByRole("button", { name: "View source" }))
        .not.toBeInTheDocument();
      await expect.element(page.getByRole("button", { name: "Save" })).not.toBeInTheDocument();
      expect(openSource).not.toHaveBeenCalled();
    }

    // P2 Quick Search read-only file + P3-3 closed file does not reopen across tab switches + P3-4 All files permission gate
    {
      let deepReadCount = 0;
      const { registry } = createHarness({
        initialWorkspace: makeWorkspace({ revision: 1 }),
        memoryHandler: (input) => {
          if (input.action === "listLibraryFiles") {
            return {
              kind: "libraryFiles",
              dir: input.subpath ?? "",
              entries: [
                {
                  path: "MEMORY.md",
                  name: "MEMORY.md",
                  kind: "file",
                  sizeBytes: 42,
                  updatedAt: ISO,
                  readOnly: true,
                },
                {
                  path: "notes/deep.md",
                  name: "deep.md",
                  kind: "file",
                  sizeBytes: 24,
                  updatedAt: ISO,
                },
              ],
              total: 2,
              truncated: false,
            };
          }
          if (input.action === "readLibraryFile") {
            if (input.path === "notes/deep.md") deepReadCount += 1;
            return {
              kind: "libraryFileContent",
              path: input.path,
              content: input.path === "MEMORY.md" ? "# Read Only Memory" : "Deep note body",
              revision: "3".repeat(64),
              sizeBytes: 24,
              updatedAt: ISO,
              truncated: false,
            };
          }
          return { kind: "libraryFiles", dir: "", entries: [], total: 0, truncated: false };
        },
      });
      // Read-only MEMORY.md reveal hides Edit button
      {
        await using _roScreen = await render(
          <RegistryContext value={registry}>
            <ToastProvider>
              <AssistantLibraryBrowser
                session={makeSession()}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                revealTarget={{ path: "MEMORY.md", kind: "file", readOnly: true, token: 1 }}
              />
            </ToastProvider>
          </RegistryContext>,
        );
        await expect.element(page.getByText("# Read Only Memory")).toBeVisible();
        await expect.element(page.getByRole("button", { name: "Edit" })).not.toBeInTheDocument();
      }
      // Full workspace: Quick Search -> notes/deep.md -> Close -> Media -> All files does NOT re-read/reopen
      const focusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
      try {
        await using _wsScreen = await render(
          <RegistryContext value={registry}>
            <ToastProvider>
              <AssistantWorkspace
                threadRef={{ environmentId: ENV_ID, threadId: MAIN_THREAD }}
                tasksSupported={false}
                journalSupported={false}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                onOpenThread={() => {}}
                onDraft={() => true}
                onRevealMessage={() => false}
                onSettings={() => {}}
              >
                <AssistantChatBody>
                  <div>Library Reveal Chat</div>
                </AssistantChatBody>
              </AssistantWorkspace>
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("button", { name: "More" }).click();
        await page.getByRole("menuitem", { name: "Search Pavra" }).click();
        await page.getByRole("searchbox", { name: "Search Pavra" }).fill("deep");
        await page.getByRole("button", { name: "notes/deep.md" }).click();
        await expect.element(page.getByText("Deep note body")).toBeVisible();
        expect(deepReadCount).toBe(1);
        await page.getByRole("button", { name: "Close" }).first().click();
        await page.getByRole("button", { name: "Media" }).click();
        await page.getByRole("button", { name: "All files" }).click();
        await Promise.resolve();
        await Promise.resolve();
        expect(deepReadCount).toBe(1);
      } finally {
        focusSpy.mockRestore();
      }

      // P3-4: All files tab hidden when pavraMemoryCommand permission is false
      const { registry: noPermRegistry } = createHarness({
        initialWorkspace: makeWorkspace({ revision: 1 }),
        allowMemoryCommand: false,
      });
      const noPermFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
      try {
        await using _noPermScreen = await render(
          <RegistryContext value={noPermRegistry}>
            <ToastProvider>
              <AssistantWorkspace
                threadRef={{ environmentId: ENV_ID, threadId: MAIN_THREAD }}
                tasksSupported={false}
                journalSupported={false}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                onOpenThread={() => {}}
                onDraft={() => true}
                onRevealMessage={() => false}
                onSettings={() => {}}
              >
                <AssistantChatBody>
                  <div>No Perm Chat</div>
                </AssistantChatBody>
              </AssistantWorkspace>
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("button", { name: "Library" }).click();
        await expect
          .element(page.getByRole("button", { name: "All files" }))
          .not.toBeInTheDocument();
      } finally {
        noPermFocusSpy.mockRestore();
      }
    }
  });

  it("Round 4 UI/UX regressions: truncated Identity read-only, Identity capability loss, mid-flight activateIdea downgrade, Status tab fallback, synthetic card non-button, and explicit visitFeed", async () => {
    await page.viewport(960, 900);

    // 1. P1 (truncated oversized SOUL.md is read-only & hides Save) + P2 (late read after capability loss never opens editor, open editor closes on memory downgrade)
    {
      let savedCount = 0;
      let releaseLateRead: (() => void) | undefined;
      const lateReadPromise = new Promise<void>((resolve) => {
        releaseLateRead = resolve;
      });
      const { registry, setMuseSupported } = createHarness({
        initialWorkspace: makeWorkspace({ revision: 1 }),
        liveServerConfig: true,
        memoryHandler: async (input): Promise<PavraMemoryCommandResult> => {
          if (input.action === "listIdentityFiles") {
            return {
              kind: "identityFiles",
              files: [
                {
                  fileName: "SOUL.md",
                  exists: true,
                  lineCount: 400,
                  charCount: 18_101,
                  updatedAt: ISO,
                },
                {
                  fileName: "MEMORY.md",
                  exists: true,
                  lineCount: 10,
                  charCount: 120,
                  updatedAt: ISO,
                },
              ],
            };
          }
          if (input.action === "readIdentityFile" && input.fileName === "SOUL.md") {
            return {
              kind: "identityFile",
              file: {
                fileName: "SOUL.md",
                exists: true,
                content: "# Truncated Soul",
                revision: "a".repeat(64),
                lineCount: 400,
                charCount: 18_101,
                updatedAt: ISO,
                truncated: true,
              },
            };
          }
          if (input.action === "readIdentityFile" && input.fileName === "MEMORY.md") {
            await lateReadPromise;
            return {
              kind: "identityFile",
              file: {
                fileName: "MEMORY.md",
                exists: true,
                content: "# Late Memory",
                revision: "b".repeat(64),
                lineCount: 10,
                charCount: 120,
                updatedAt: ISO,
              },
            };
          }
          if (input.action === "saveIdentityFile") {
            savedCount += 1;
          }
          return { kind: "identityFiles", files: [] };
        },
      });

      const screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantIdentityView
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              displayName="Pavra"
              sideChatTitle={null}
              identityLabel="Identity"
              onEditIdentity={() => {}}
              onCloseDialog={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      try {
        await page.getByRole("button", { name: /SOUL/ }).click();
        await expect
          .element(page.getByText("This file exceeds the safe edit limit and is opened read-only."))
          .toBeVisible();
        await expect.element(page.getByRole("button", { name: "Save" })).not.toBeInTheDocument();
        const soulTextbox = page.getByRole("textbox", { name: "SOUL.md" });
        await expect.element(soulTextbox).toHaveAttribute("readonly");

        // Downgrading memorySupported immediately closes open editor dialog
        await screen.rerender(
          <RegistryContext value={registry}>
            <ToastProvider>
              <AssistantIdentityView
                session={makeSession({ museSupported: true, memorySupported: false })}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                displayName="Pavra"
                sideChatTitle={null}
                identityLabel="Identity"
                onEditIdentity={() => {}}
                onCloseDialog={() => {}}
              />
            </ToastProvider>
          </RegistryContext>,
        );
        await expect
          .element(page.getByRole("textbox", { name: "SOUL.md" }))
          .not.toBeInTheDocument();

        // Re-enable, start slow read of MEMORY.md, then downgrade pavraMuse before read resolves
        await screen.rerender(
          <RegistryContext value={registry}>
            <ToastProvider>
              <AssistantIdentityView
                session={makeSession({ museSupported: true, memorySupported: true })}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                displayName="Pavra"
                sideChatTitle={null}
                identityLabel="Identity"
                onEditIdentity={() => {}}
                onCloseDialog={() => {}}
              />
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("button", { name: /MEMORY/ }).click();
        setMuseSupported(false);
        await screen.rerender(
          <RegistryContext value={registry}>
            <ToastProvider>
              <AssistantIdentityView
                session={makeSession({ museSupported: false, memorySupported: true })}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                displayName="Pavra"
                sideChatTitle={null}
                identityLabel="Identity"
                onEditIdentity={() => {}}
                onCloseDialog={() => {}}
              />
            </ToastProvider>
          </RegistryContext>,
        );
        releaseLateRead?.();
        await Promise.resolve();
        await Promise.resolve();
        await expect
          .element(page.getByRole("textbox", { name: "MEMORY.md" }))
          .not.toBeInTheDocument();
        expect(savedCount).toBe(0);
      } finally {
        await screen[Symbol.asyncDispose]();
      }
    }

    // 2. P3 Status downgrade: removing selected Identity tab selects Activity with tabIndex=0
    {
      const { registry } = createHarness({ initialWorkspace: makeWorkspace({ revision: 1 }) });
      const screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantActivityDialog
              session={makeSession({ museSupported: true, memorySupported: true })}
              tasksSupported={false}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              onClose={() => {}}
              editIdentity={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      try {
        const identityTab = page.getByRole("tab", { name: "Identity" });
        await identityTab.click();
        await expect.element(identityTab).toHaveAttribute("aria-selected", "true");

        await screen.rerender(
          <RegistryContext value={registry}>
            <ToastProvider>
              <AssistantActivityDialog
                session={makeSession({ museSupported: false, memorySupported: true })}
                tasksSupported={false}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                onClose={() => {}}
                editIdentity={() => {}}
              />
            </ToastProvider>
          </RegistryContext>,
        );
        const activityTab = page.getByRole("tab", { name: "Activity" });
        await expect.element(activityTab).toHaveAttribute("aria-selected", "true");
        await expect.element(activityTab).toHaveAttribute("tabindex", "0");
      } finally {
        await screen[Symbol.asyncDispose]();
      }
    }

    // 3. P3 Synthetic briefing card renders non-button container (no clickable source button) + P2 activateIdea mid-flight failure toast suppressed after downgrade + explicit visitFeed only on Feed open
    {
      const journalChanges: PavraJournalChange[] = [];
      let rejectActivation: (() => void) | undefined;
      const activationGate = new Promise<void>((_, reject) => {
        rejectActivation = () => reject(new Error("activation failed"));
      });
      const starterJournal: PavraJournal = {
        threadId: MAIN_THREAD,
        revision: "j-rev-r4",
        preferences: {
          autoNotes: true,
          autoBriefs: true,
          importantReminders: true,
          quietFrom: 0,
          quietUntil: 0,
        },
        notes: [],
        shared: [],
        topics: [],
        feed: [
          {
            id: "starter-feed-1",
            title: "Shape your daily Feed instructions",
            detail: "Tell Pavra your topics.",
            reason: "topic",
            origin: "onboarding",
            source: {
              kind: "message",
              threadId: MAIN_THREAD,
              messageId: "pavra-starter:daily-brief",
            },
            updatedAt: ISO,
          },
        ],
        ideas: [
          {
            id: "idea-r4",
            title: "Build a garden sensor",
            detail: "Track moisture daily.",
            reason: "topic",
            source: { kind: "message", threadId: MAIN_THREAD, messageId: "m-real-idea" },
            updatedAt: ISO,
          },
        ],
        reminders: [],
        briefing: {
          focus: "",
          read: [],
          feedback: [],
        },
      };
      const { registry, setMuseSupported } = createHarness({
        initialWorkspace: makeWorkspace({ revision: 1 }),
        initialJournal: starterJournal,
        liveServerConfig: true,
        journalHandler: async (change) => {
          journalChanges.push(change);
          if (change.action === "activateIdea") {
            await activationGate;
          }
          return starterJournal;
        },
      });
      const focusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
      const toastSpy = vi.spyOn(toastManager, "add");
      try {
        await using _wsScreen = await render(
          <RegistryContext value={registry}>
            <ToastProvider>
              <AssistantWorkspace
                threadRef={{ environmentId: ENV_ID, threadId: MAIN_THREAD }}
                tasksSupported={false}
                journalSupported
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                onOpenThread={() => {}}
                onDraft={() => true}
                onRevealMessage={() => false}
                onSettings={() => {}}
              >
                <AssistantChatBody>
                  <div>Main Chat Body</div>
                </AssistantChatBody>
              </AssistantWorkspace>
            </ToastProvider>
          </RegistryContext>,
        );
        // Opening Chat must NOT send visitFeed
        expect(journalChanges.some((c) => c.action === "visitFeed")).toBe(false);

        // Switching to Feed sends explicit visitFeed ONCE (with valid 64-hex revision!) and renders synthetic starter without clickable source button
        await page.getByRole("button", { name: "Activity feed" }).click();
        await expect
          .element(page.getByText("Shape your daily Feed instructions").last())
          .toBeVisible();
        expect(journalChanges.filter((c) => c.action === "visitFeed").length).toBe(1);
        const starterCard = document.querySelector("#brief-item-starter-feed-1");
        expect(starterCard).not.toBeNull();
        const cardTitleButtons = Array.from(starterCard?.querySelectorAll("button") ?? []).filter(
          (btn) => btn.textContent?.includes("Shape your daily Feed instructions"),
        );
        expect(cardTitleButtons).toHaveLength(0);

        // Start chat on an Idea -> activateIdea starts -> downgrade pavraMuse -> reject activation -> ZERO error toasts emitted
        toastSpy.mockClear();
        await page.getByRole("button", { name: "Ideas" }).click();
        await expect.element(page.getByText("Build a garden sensor")).toBeVisible();
        await page.getByRole("button", { name: "Start chat" }).first().click();
        await expect.poll(() => journalChanges.some((c) => c.action === "activateIdea")).toBe(true);
        setMuseSupported(false);
        rejectActivation?.();
        await activationGate.catch(() => {});
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(toastSpy.mock.calls.filter(([payload]) => payload?.type === "error")).toHaveLength(
          0,
        );

        // Positive control: with pavraMuse still enabled, rejecting activateIdea DOES record an error toast
        setMuseSupported(true);
        const controlGate = Promise.reject(new Error("ordinary activation error"));
        void controlGate.catch(() => {});
        rejectActivation = undefined;
        await page.getByRole("button", { name: "Ideas" }).click();
        await expect.element(page.getByText("Build a garden sensor")).toBeVisible();
        await page.getByRole("button", { name: "Start chat" }).first().click();
        await expect
          .poll(
            () =>
              toastSpy.mock.calls.filter(
                ([payload]) =>
                  payload?.type === "error" &&
                  payload?.title ===
                    "Could not save. Check for changes on another device and try again.",
              ).length,
          )
          .toBe(1);
      } finally {
        toastSpy.mockRestore();
        focusSpy.mockRestore();
      }
    }
  });

  it("closes Round 5 UI review findings (legacy v2.16.0 Feed controls, queued Muse memory downgrade, truncated Identity conflict draft preservation, and focus-return visitFeed)", async () => {
    // 1. P2-1: Legacy v2.16.0 host (pavraMuse=false, pavraJournal=true, pavraProactive=true, pavraMemory=true)
    // must still allow setFeedBrief and regenerateFeed!
    {
      const journalChanges: PavraJournalChange[] = [];
      const legacyJournal: PavraJournal = {
        threadId: MAIN_THREAD,
        revision: "j-rev-legacy",
        preferences: {
          autoNotes: true,
          autoBriefs: true,
          importantReminders: true,
          quietFrom: 0,
          quietUntil: 0,
        },
        notes: [],
        shared: [],
        topics: [],
        feed: [],
        ideas: [],
        reminders: [],
        briefing: { focus: "", read: [], feedback: [] },
        feedBrief: {
          text: "Old instructions",
          updatedAt: ISO,
          lastGeneratedAt: null,
          generating: false,
        },
      };
      const { registry, setMuseSupported } = createHarness({
        initialWorkspace: makeWorkspace({ revision: 1 }),
        initialJournal: legacyJournal,
        liveServerConfig: true,
        journalHandler: (change) => {
          journalChanges.push(change);
          return legacyJournal;
        },
      });
      setMuseSupported(false);
      let runJournalCmd:
        | ((arg: {
            readonly environmentId: EnvironmentId;
            readonly input: {
              readonly threadId: ThreadId;
              readonly revision: string;
              readonly change: PavraJournalChange;
            };
          }) => Promise<{ readonly _tag: string }>)
        | null = null;
      function JournalProbe({
        onReady,
      }: {
        readonly onReady: (fn: NonNullable<typeof runJournalCmd>) => void;
      }) {
        const run = useAtomCommand(projectEnvironment.pavraUpdateJournal);
        useEffect(() => {
          onReady((arg) => run(arg));
        }, [onReady, run]);
        return null;
      }
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <JournalProbe
              onReady={(fn) => {
                runJournalCmd = fn;
              }}
            />
            <AssistantWorkspace
              threadRef={{ environmentId: ENV_ID, threadId: MAIN_THREAD }}
              tasksSupported={false}
              journalSupported
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              onOpenThread={() => {}}
              onDraft={() => true}
              onRevealMessage={() => false}
              onSettings={() => {}}
            >
              <AssistantChatBody>
                <div>Legacy Chat Body</div>
              </AssistantChatBody>
            </AssistantWorkspace>
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: "Activity feed" }).click();
      await page.getByRole("button", { name: "Generate fresh brief" }).click();
      await expect.poll(() => journalChanges.some((c) => c.action === "regenerateFeed")).toBe(true);
      const briefOutcome = await runJournalCmd!({
        environmentId: ENV_ID,
        input: {
          threadId: MAIN_THREAD,
          revision: legacyJournal.revision,
          change: { action: "setFeedBrief", text: "Updated legacy instructions" },
        },
      });
      expect(briefOutcome._tag).toBe("Success");
      expect(journalChanges.some((c) => c.action === "setFeedBrief")).toBe(true);
      await expect
        .element(
          page.getByText("Could not save. Check for changes on another device and try again."),
        )
        .not.toBeInTheDocument();
    }

    // 2. P2-2: Queued searchChats and exportSpaceHtml must be rejected when pavraMuse drops to false
    {
      const receivedMemoryActions: string[] = [];
      let releaseFirst: (() => void) | undefined;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const { registry, setMuseSupported } = createHarness({
        initialWorkspace: makeWorkspace({ revision: 1 }),
        liveServerConfig: true,
        memoryHandler: async (input) => {
          receivedMemoryActions.push(input.action);
          if (input.action === "listIdentityFiles") {
            await firstGate;
            return { kind: "identityFiles", files: [] };
          }
          if (input.action === "searchChats") {
            return {
              kind: "chatSearch",
              query: input.query,
              hits: [],
              hasMore: false,
              nextCursor: null,
            };
          }
          if (input.action === "exportSpaceHtml") {
            return {
              kind: "spaceHtml",
              spaceId: input.spaceId,
              filename: "space.html",
              html: "<html></html>",
            };
          }
          return { kind: "identityFiles", files: [] };
        },
      });
      let runMemoryCmd:
        | ((arg: {
            readonly environmentId: EnvironmentId;
            readonly input: PavraMemoryCommandInput;
          }) => Promise<{ readonly _tag: string }>)
        | null = null;
      function MemoryProbe({
        onReady,
      }: {
        readonly onReady: (fn: NonNullable<typeof runMemoryCmd>) => void;
      }) {
        const run = useAtomCommand(projectEnvironment.pavraMemoryCommand);
        useEffect(() => {
          onReady((arg) => run(arg));
        }, [onReady, run]);
        return null;
      }
      await using _probeScreen = await render(
        <RegistryContext value={registry}>
          <MemoryProbe
            onReady={(fn) => {
              runMemoryCmd = fn;
            }}
          />
        </RegistryContext>,
      );
      const listPromise = runMemoryCmd!({
        environmentId: ENV_ID,
        input: { action: "listIdentityFiles", threadId: MAIN_THREAD },
      });
      await expect.poll(() => receivedMemoryActions.includes("listIdentityFiles")).toBe(true);
      const searchPromise = runMemoryCmd!({
        environmentId: ENV_ID,
        input: { action: "searchChats", threadId: MAIN_THREAD, query: "hello" },
      });
      const exportPromise = runMemoryCmd!({
        environmentId: ENV_ID,
        input: {
          action: "exportSpaceHtml",
          threadId: MAIN_THREAD,
          spaceId: "11111111-1111-4111-8111-111111111111",
        },
      });
      setMuseSupported(false);
      releaseFirst?.();
      const listOutcome = await listPromise;
      const searchOutcome = await searchPromise;
      const exportOutcome = await exportPromise;
      expect(listOutcome._tag).toBe("Success");
      expect(searchOutcome._tag).toBe("Failure");
      expect(exportOutcome._tag).toBe("Failure");
      expect(receivedMemoryActions).toEqual(["listIdentityFiles"]);
    }

    // 3. P2-3: Truncated Identity conflict preserves the user's unsaved draft in a read-only selectable
    // textarea, shows both conflict + truncated warnings, and hides Save
    {
      const { registry } = createHarness({
        initialWorkspace: makeWorkspace({ revision: 1 }),
        liveServerConfig: true,
        memoryHandler: (input) => {
          if (input.action === "listIdentityFiles") {
            return {
              kind: "identityFiles",
              files: [
                { fileName: "SOUL.md", exists: true, lineCount: 3, charCount: 40, updatedAt: ISO },
              ],
            };
          }
          if (input.action === "readIdentityFile" && input.fileName === "SOUL.md") {
            return {
              kind: "identityFile",
              file: {
                fileName: "SOUL.md",
                exists: true,
                content: "# Original Soul",
                revision: "a".repeat(64),
                lineCount: 1,
                charCount: 15,
                updatedAt: ISO,
              },
            };
          }
          if (input.action === "saveIdentityFile") {
            return {
              kind: "identityFileSaved",
              conflict: true,
              file: {
                fileName: "SOUL.md",
                exists: true,
                content: "# Server Oversized Prefix",
                revision: "b".repeat(64),
                lineCount: 400,
                charCount: 16_000,
                updatedAt: ISO,
                truncated: true,
              },
            };
          }
          return { kind: "identityFiles", files: [] };
        },
      });
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantIdentityView
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              displayName="Pavra"
              sideChatTitle={null}
              identityLabel="Identity"
              onEditIdentity={() => {}}
              onCloseDialog={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /SOUL/ }).click();
      const textbox = page.getByRole("textbox", { name: "SOUL.md" });
      await textbox.fill("# My Precious Unsaved Draft");
      await page.getByRole("button", { name: "Save" }).click();
      // Conflict alert + truncated read-only notice BOTH visible; unsaved draft preserved; Save hidden; textarea readOnly (selectable, not disabled!)
      await expect.element(page.getByRole("alert")).toBeVisible();
      await expect
        .element(
          page
            .getByRole("dialog")
            .getByText("This file exceeds the safe edit limit and is opened read-only."),
        )
        .toBeVisible();
      await expect.element(textbox).toHaveValue("# My Precious Unsaved Draft");
      await expect.element(textbox).toHaveAttribute("readonly");
      await expect.element(textbox).not.toBeDisabled();
      await expect.element(page.getByRole("button", { name: "Save" })).not.toBeInTheDocument();
      // Clicking Reload explicitly loads the server truncated prefix
      await page.getByRole("button", { name: "Reload" }).click();
      await expect.element(textbox).toHaveValue("# Server Oversized Prefix");
    }

    // 4. P3-1: Entering Feed while unfocused delivers 0 visitFeed; regaining focus delivers 1 visitFeed;
    // subsequent blur/refocus while still on Feed does not duplicate.
    {
      const journalChanges: PavraJournalChange[] = [];
      let isFocused = false;
      const focusSpy = vi.spyOn(document, "hasFocus").mockImplementation(() => isFocused);
      const { registry } = createHarness({
        initialWorkspace: makeWorkspace({ revision: 1 }),
        liveServerConfig: true,
        journalHandler: (change) => {
          journalChanges.push(change);
          return {
            threadId: MAIN_THREAD,
            revision: "j-rev-focus",
            preferences: {
              autoNotes: true,
              autoBriefs: true,
              importantReminders: true,
              quietFrom: 0,
              quietUntil: 0,
            },
            notes: [],
            shared: [],
            topics: [],
            feed: [],
            ideas: [],
            reminders: [],
          };
        },
      });
      try {
        await using _screen = await render(
          <RegistryContext value={registry}>
            <ToastProvider>
              <AssistantWorkspace
                threadRef={{ environmentId: ENV_ID, threadId: MAIN_THREAD }}
                tasksSupported={false}
                journalSupported
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                onOpenThread={() => {}}
                onDraft={() => true}
                onRevealMessage={() => false}
                onSettings={() => {}}
              >
                <AssistantChatBody>
                  <div>Focus Chat Body</div>
                </AssistantChatBody>
              </AssistantWorkspace>
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("button", { name: "Activity feed" }).click();
        await Promise.resolve();
        expect(journalChanges.filter((c) => c.action === "visitFeed")).toHaveLength(0);

        isFocused = true;
        window.dispatchEvent(new Event("focus"));
        await expect
          .poll(() => journalChanges.filter((c) => c.action === "visitFeed").length)
          .toBe(1);

        // Blur and refocus while still on Feed must NOT send a duplicate visitFeed
        isFocused = false;
        window.dispatchEvent(new Event("blur"));
        isFocused = true;
        window.dispatchEvent(new Event("focus"));
        await Promise.resolve();
        expect(journalChanges.filter((c) => c.action === "visitFeed")).toHaveLength(1);
      } finally {
        focusSpy.mockRestore();
      }
    }

    // 5. Round 6/7 P2-3 + P3-3: Binary Library files stay manageable (Rename/Delete visible),
    // open read-only with NO Edit button, and show binary-preview-unavailable instead of "(Empty file)"
    {
      let writeCount = 0;
      const { registry } = createHarness({
        initialWorkspace: makeWorkspace({ revision: 1 }),
        liveServerConfig: true,
        memoryHandler: (input) => {
          if (input.action === "listLibraryFiles") {
            return {
              kind: "libraryFiles",
              dir: "",
              entries: [
                {
                  path: "photo.png",
                  name: "photo.png",
                  kind: "file",
                  sizeBytes: 69,
                  updatedAt: ISO,
                  extension: "png",
                },
              ],
              total: 1,
              truncated: false,
            };
          }
          if (input.action === "readLibraryFile") {
            return {
              kind: "libraryFileContent",
              path: input.path,
              content: "",
              revision: "c".repeat(64),
              sizeBytes: 69,
              updatedAt: ISO,
              truncated: false,
              readOnly: true,
            };
          }
          if (input.action === "writeLibraryFile") {
            writeCount += 1;
          }
          return { kind: "libraryFiles", dir: "", entries: [], total: 0, truncated: false };
        },
      });
      await using _binScreen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantLibraryBrowser
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await expect.element(page.getByRole("button", { name: /Rename · photo\.png/ })).toBeVisible();
      await expect.element(page.getByRole("button", { name: /Delete · photo\.png/ })).toBeVisible();
      await page.getByRole("button", { name: /^photo\.png/ }).click();
      await expect
        .element(page.getByText("Binary file: text preview is unavailable."))
        .toBeVisible();
      await expect.element(page.getByText("(Empty file)")).not.toBeInTheDocument();
      await expect.element(page.getByRole("button", { name: "Close" }).first()).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Edit" })).not.toBeInTheDocument();
      expect(writeCount).toBe(0);
    }

    // 6. Round 9 P1-1, P1-2, P2-5: Redacted Identity file opens read-only (no Save),
    // and oversized/lossy Advanced Memory opens read-only and disables Accept proposed!
    {
      let saveIdentityCalls = 0;
      let saveMemoryCalls = 0;
      const { registry } = createHarness({
        initialWorkspace: makeWorkspace({ revision: 1 }),
        liveServerConfig: true,
        initialMemory: {
          bindingId: "11111111-1111-4111-8111-111111111111",
          threadId: MAIN_THREAD,
          scope: "main",
          paused: false,
          revision: "d".repeat(64),
          content: "- Filtered preview line",
          contentTruncated: true,
          contentReadOnly: true,
          activeVersionId: null,
          versions: [],
          claims: [],
          conflicts: [
            {
              conflictId: "33333333-3333-4333-8333-333333333333",
              reason: "contradiction",
              createdAt: ISO,
              baseRevision: "d".repeat(64),
              summary: "Proposed update",
              currentText: "Old fact",
              candidateText: "New proposed fact",
              sourceFingerprint: "e".repeat(64),
              evidenceHandles: [],
              observedAt: ISO,
            },
          ],
          dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
          retrieval: {
            embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
            rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
            activeMode: "lexical",
            degradedToLexical: false,
          },
          exclusionCount: 0,
        },
        memoryHandler: (input) => {
          if (input.action === "listIdentityFiles") {
            return {
              kind: "identityFiles",
              files: [
                {
                  fileName: "SOUL.md",
                  exists: true,
                  updatedAt: ISO,
                  lineCount: 2,
                  charCount: 40,
                },
              ],
            };
          }
          if (input.action === "readIdentityFile") {
            return {
              kind: "identityFile",
              file: {
                fileName: "SOUL.md",
                exists: true,
                content: "# Soul\nToken: [REDACTED]",
                revision: "f".repeat(64),
                updatedAt: ISO,
                lineCount: 2,
                charCount: 24,
                readOnly: true,
              },
            };
          }
          if (input.action === "saveIdentityFile") {
            saveIdentityCalls += 1;
          }
          if (input.action === "saveMemory") {
            saveMemoryCalls += 1;
          }
          return { kind: "identityFiles", files: [] };
        },
      });
      await using idScreen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantIdentityView
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              displayName="Pavra"
              sideChatTitle={null}
              identityLabel="Edit identity"
              onEditIdentity={() => {}}
              onCloseDialog={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /SOUL/ }).first().click();
      await expect
        .element(
          page.getByText("This file contains hidden or redacted content and is opened read-only."),
        )
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Save" })).not.toBeInTheDocument();
      await idScreen.unmount();

      await using _memScreen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantMemoryPanel
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await expect.element(page.getByRole("button", { name: /Accept proposed/i })).toBeDisabled();
      await page.getByRole("button", { name: /Advanced/i }).click();
      await page.getByRole("button", { name: /Edit memory notes/i }).click();
      await expect
        .element(
          page
            .getByRole("dialog")
            .getByText("This file exceeds the safe edit limit and is opened read-only."),
        )
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Save" })).not.toBeInTheDocument();
      expect(saveIdentityCalls).toBe(0);
      expect(saveMemoryCalls).toBe(0);
    }

    // Round 13 P2-7: Advanced Memory read-only conflict hides Save and omits contradictory
    // "changed elsewhere / reload before saving" guidance while offering Reload latest.
    {
      const baseRev = "a".repeat(64);
      const { registry } = createHarness({
        initialMemory: {
          bindingId: "11111111-1111-4111-8111-111111111111",
          threadId: MAIN_THREAD,
          scope: "main",
          paused: false,
          revision: baseRev,
          content: "3) Expiry fact\n- Active fact",
          activeVersionId: null,
          versions: [],
          claims: [],
          conflicts: [],
          dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
          retrieval: {
            embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
            rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
            activeMode: "lexical",
            degradedToLexical: false,
          },
          exclusionCount: 0,
        },
        memoryHandler: (input) => {
          if (input.action === "saveMemory") {
            return {
              kind: "save",
              conflict: true,
              snapshot: {
                bindingId: "11111111-1111-4111-8111-111111111111",
                threadId: MAIN_THREAD,
                scope: "main",
                paused: false,
                revision: baseRev,
                content: "- Active fact",
                contentReadOnly: true,
                activeVersionId: null,
                versions: [],
                claims: [],
                conflicts: [],
                dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
                retrieval: {
                  embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
                  rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
                  activeMode: "lexical",
                  degradedToLexical: false,
                },
                exclusionCount: 0,
              },
            };
          }
          return { kind: "identityFiles", files: [] };
        },
      });
      await using _roScreen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantMemoryPanel
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /Advanced/i }).click();
      await page.getByRole("button", { name: /Edit memory notes/i }).click();
      await page.getByRole("textbox").fill("My preserved unsaved draft");
      await page.getByRole("button", { name: "Save" }).click();
      await expect
        .element(
          page.getByText("This file contains hidden or redacted content and is opened read-only."),
        )
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Reload latest" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Save" })).not.toBeInTheDocument();
      await expect.element(page.getByText(/changed elsewhere/i)).not.toBeInTheDocument();
      await expect.element(page.getByRole("textbox")).toHaveValue("My preserved unsaved draft");
    }

    // Round 14 P2-6: Identity editor read-only conflict hides contradictory "changed elsewhere"
    // guidance while keeping Save hidden, preserving draft, and offering Reload.
    {
      const baseRev = "b".repeat(64);
      const { registry } = createHarness({
        memoryHandler: (input) => {
          if (input.action === "listIdentityFiles") {
            return {
              kind: "identityFiles",
              files: [
                {
                  fileName: "MEMORY.md",
                  exists: true,
                  updatedAt: ISO,
                  lineCount: 2,
                  charCount: 30,
                },
              ],
            };
          }
          if (input.action === "readIdentityFile") {
            return {
              kind: "identityFile",
              file: {
                fileName: "MEMORY.md",
                exists: true,
                content: "- Active fact",
                revision: baseRev,
                updatedAt: ISO,
                lineCount: 1,
                charCount: 13,
              },
            };
          }
          if (input.action === "saveIdentityFile") {
            return {
              kind: "identityFileSaved",
              conflict: true,
              file: {
                fileName: "MEMORY.md",
                exists: true,
                content: "- Active fact",
                revision: baseRev,
                updatedAt: ISO,
                lineCount: 1,
                charCount: 13,
                readOnly: true,
              },
            };
          }
          return { kind: "identityFiles", files: [] };
        },
      });
      await using _idRoConflict = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantIdentityView
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              displayName="Pavra"
              sideChatTitle={null}
              identityLabel="Edit identity"
              onEditIdentity={() => {}}
              onCloseDialog={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page
        .getByRole("button", { name: /MEMORY/ })
        .first()
        .click();
      await page.getByRole("textbox").fill("Unsaved Identity draft");
      await page.getByRole("button", { name: "Save" }).click();
      await expect
        .element(
          page.getByText("This file contains hidden or redacted content and is opened read-only."),
        )
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Reload" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Save" })).not.toBeInTheDocument();
      await expect.element(page.getByText(/changed elsewhere/i)).not.toBeInTheDocument();
      await expect.element(page.getByRole("textbox")).toHaveValue("Unsaved Identity draft");
    }

    // Round 15 P2-4: History Restore uses activeVersionId (not idx > 0) and disables History
    // Restore, Preview Restore, and Conflict Accept proposed with read-only guidance.
    {
      const v1 = "00000000-0000-4000-8000-000000000001";
      const v2 = "00000000-0000-4000-8000-000000000002";
      const c1 = "00000000-0000-4000-8000-0000000000c1";
      const externalSnap: PavraMemorySnapshot = {
        bindingId: "11111111-1111-4111-8111-111111111111",
        threadId: MAIN_THREAD,
        scope: "main",
        paused: false,
        revision: "3".repeat(64),
        content: "- Externally edited clean note",
        activeVersionId: null,
        versions: [
          {
            versionId: v2,
            revision: "2".repeat(64),
            createdAt: ISO,
            actor: "user",
            summary: "Newest saved version",
            lineCount: 1,
            charCount: 24,
          },
          {
            versionId: v1,
            revision: "1".repeat(64),
            createdAt: ISO,
            actor: "import",
            summary: "Older version",
            lineCount: 1,
            charCount: 16,
          },
        ],
        claims: [],
        conflicts: [
          {
            conflictId: c1,
            reason: "contradiction",
            createdAt: ISO,
            baseRevision: "3".repeat(64),
            currentText: "- Current preference",
            candidateText: "- Proposed preference",
            summary: "Preference update",
            observedAt: ISO,
            evidenceHandles: [{ sourceKind: "memory", observedAt: ISO }],
            sourceFingerprint: "f".repeat(64),
          },
        ],
        dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
        retrieval: {
          embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
          rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
          activeMode: "lexical",
          degradedToLexical: false,
        },
        exclusionCount: 0,
      };
      const readOnlySnap: PavraMemorySnapshot = {
        ...externalSnap,
        contentReadOnly: true,
      };
      const { registry } = createHarness({
        initialMemory: externalSnap,
        memoryHandler: (input) => {
          if (input.action === "readVersion") {
            return {
              kind: "version",
              version: {
                versionId: input.versionId,
                revision: input.versionId === v2 ? "2".repeat(64) : "1".repeat(64),
                createdAt: ISO,
                actor: "user",
                summary: "Newest saved version",
                lineCount: 1,
                charCount: 24,
                content: "- Saved content v2",
              },
            };
          }
          return { kind: "state", snapshot: externalSnap };
        },
      });
      await using _memPanelClean = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantMemoryPanel
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /Advanced/i }).click();
      await page.getByRole("button", { name: /Version history/i }).click();
      // Both newest (idx=0) AND older version expose enabled Restore when activeVersionId is null
      const cleanRestores = Array.from(document.querySelectorAll("button")).filter((btn) =>
        btn.textContent?.includes("Restore"),
      );
      expect(cleanRestores.length).toBe(2);
      expect(cleanRestores.every((btn) => !btn.disabled)).toBe(true);

      const { registry: roRegistry } = createHarness({
        initialMemory: readOnlySnap,
        memoryHandler: (input) => {
          if (input.action === "readVersion") {
            return {
              kind: "version",
              version: {
                versionId: input.versionId,
                revision: input.versionId === v2 ? "2".repeat(64) : "1".repeat(64),
                createdAt: ISO,
                actor: "user",
                summary: "Newest saved version",
                lineCount: 1,
                charCount: 24,
                content: "- Saved content v2",
              },
            };
          }
          return { kind: "state", snapshot: readOnlySnap };
        },
      });
      await using _memPanelRo = await render(
        <RegistryContext value={roRegistry}>
          <ToastProvider>
            <AssistantMemoryPanel
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );
      // Accept proposed is disabled and read-only guidance is shown
      const acceptBtn = page.getByRole("button", { name: "Accept proposed" }).last();
      await expect.element(acceptBtn).toBeDisabled();
      await expect
        .element(
          page
            .getByText("This file contains hidden or redacted content and is opened read-only.")
            .first(),
        )
        .toBeVisible();
      await page
        .getByRole("button", { name: /Advanced/i })
        .last()
        .click();
      await page
        .getByRole("button", { name: /Version history/i })
        .last()
        .click();
      const roPreviewBtn = page.getByRole("button", { name: "Preview" }).last();
      await roPreviewBtn.click();
      const dialogRestore = page.getByRole("dialog").getByRole("button", { name: "Restore" });
      await expect.element(dialogRestore).toBeDisabled();
    }

    // Round 16 P2-1 & P2-2: Explain closes immediately when claimDetail returns claim:null (or
    // snapshot drops claim), and Restore confirmation captures baseRevision & disables confirm on concurrent revision change.
    {
      const claimId = "00000000-0000-4000-8000-0000000000aa";
      const v1 = "00000000-0000-4000-8000-000000000001";
      const v2 = "00000000-0000-4000-8000-000000000002";
      const revA = "a".repeat(64);
      const revB = "b".repeat(64);
      const rollbackCalls: Array<{ readonly versionId: string; readonly baseRevision: string }> =
        [];
      const snapA: PavraMemorySnapshot = {
        bindingId: "11111111-1111-4111-8111-111111111111",
        threadId: MAIN_THREAD,
        scope: "main",
        paused: false,
        revision: revA,
        content: "- Prefer sencha tea",
        activeVersionId: v2,
        versions: [
          {
            versionId: v2,
            revision: revA,
            createdAt: ISO,
            actor: "user",
            summary: "Current version",
            lineCount: 1,
            charCount: 19,
          },
          {
            versionId: v1,
            revision: "1".repeat(64),
            createdAt: ISO,
            actor: "import",
            summary: "Older version",
            lineCount: 1,
            charCount: 16,
          },
        ],
        claims: [
          {
            claimId,
            kind: "preference",
            salience: "high",
            confidence: 0.9,
            speaker: "user",
            text: "Prefer sencha tea",
            quote: "Removed private quote should never linger",
            evidenceHandles: [{ sourceKind: "memory", observedAt: ISO }],
            status: "active",
            createdAt: ISO,
            updatedAt: ISO,
          },
        ],
        conflicts: [],
        dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
        retrieval: {
          embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
          rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
          activeMode: "lexical",
          degradedToLexical: false,
        },
        exclusionCount: 0,
      };
      const { registry, pushMemory } = createHarness({
        initialMemory: snapA,
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "explainClaim") {
            return { kind: "claimDetail", claim: null, relatedConflicts: [] };
          }
          if (input.action === "rollback") {
            rollbackCalls.push({ versionId: input.versionId, baseRevision: input.baseRevision });
            return { kind: "rollback", conflict: false, restoredVersionId: v1, snapshot: snapA };
          }
          return { kind: "state", snapshot: snapA };
        },
      });
      await using _r16Screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantMemoryPanel
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: "Why remembered" }).click();
      await expect
        .element(page.getByText("Removed private quote should never linger"))
        .not.toBeInTheDocument();

      // Open Restore confirmation at revision A, then push clean revision B -> Confirm disables & shows conflict warning
      await page.getByRole("button", { name: /Advanced/i }).click();
      await page.getByRole("button", { name: /Version history/i }).click();
      await page.getByRole("button", { name: "Restore" }).first().click();
      const confirmBtn = page.getByRole("dialog").getByRole("button", { name: "Restore" });
      await expect.element(confirmBtn).toBeEnabled();
      pushMemory({ ...snapA, revision: revB, claims: [] });
      await expect.element(confirmBtn).toBeDisabled();
      await expect.element(page.getByRole("dialog").getByRole("status")).toBeVisible();
      expect(rollbackCalls).toHaveLength(0);
    }

    // Round 17 UI/UX P2-1 & New P2 & New P3: Explain drops removed predecessor & never reopens on
    // disconnect; scrubbed version preview closes when version revision changes.
    {
      const activeId = "00000000-0000-4000-8000-0000000000bb";
      const predId = "00000000-0000-4000-8000-0000000000bc";
      const v1 = "00000000-0000-4000-8000-000000000011";
      const v2 = "00000000-0000-4000-8000-000000000012";
      const rev1 = "1".repeat(64);
      const rev2 = "2".repeat(64);
      const revScrubbed = "9".repeat(64);
      const activeClaim = {
        claimId: activeId,
        kind: "preference" as const,
        salience: "high" as const,
        confidence: 0.9 as const,
        speaker: "user" as const,
        text: "Prefer matcha tea",
        supersedesClaimId: predId,
        evidenceHandles: [{ sourceKind: "memory" as const, observedAt: ISO }],
        status: "active" as const,
        createdAt: ISO,
        updatedAt: ISO,
      };
      const predClaim = {
        claimId: predId,
        kind: "preference" as const,
        salience: "medium" as const,
        confidence: 0.7 as const,
        speaker: "user" as const,
        text: "Old forgotten predecessor claim",
        evidenceHandles: [{ sourceKind: "memory" as const, observedAt: ISO }],
        status: "superseded" as const,
        createdAt: ISO,
        updatedAt: ISO,
      };
      const r17Snap: PavraMemorySnapshot = {
        bindingId: "11111111-1111-4111-8111-111111111111",
        threadId: MAIN_THREAD,
        scope: "main",
        paused: false,
        revision: rev2,
        content: "- Prefer matcha tea",
        activeVersionId: v2,
        versions: [
          {
            versionId: v2,
            revision: rev2,
            createdAt: ISO,
            actor: "user",
            summary: "Current version",
            lineCount: 1,
            charCount: 19,
          },
          {
            versionId: v1,
            revision: rev1,
            createdAt: ISO,
            actor: "import",
            summary: "Historical version",
            lineCount: 1,
            charCount: 28,
          },
        ],
        claims: [activeClaim, predClaim],
        conflicts: [],
        dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
        retrieval: {
          embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
          rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
          activeMode: "lexical",
          degradedToLexical: false,
        },
        exclusionCount: 0,
      };
      const { registry, pushMemory, setTransportConnected } = createHarness({
        initialMemory: r17Snap,
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "explainClaim") {
            return {
              kind: "claimDetail",
              claim: activeClaim,
              predecessorChain: [predClaim],
              relatedConflicts: [],
            };
          }
          if (input.action === "readVersion") {
            return {
              kind: "version",
              version: {
                versionId: v1,
                revision: rev1,
                createdAt: ISO,
                actor: "import",
                summary: "Historical version",
                lineCount: 1,
                charCount: 28,
                content: "- Secret historical line to scrub",
              },
            };
          }
          if (input.action === "planForget") {
            return {
              kind: "forgetPlan",
              plan: {
                planId: "00000000-0000-4000-8000-0000000000f1",
                query: "oolong",
                createdAt: ISO,
                expiresAt: ISO,
                targets: [
                  {
                    targetId: "t-1",
                    locationKind: "memory_line" as const,
                    label: "MEMORY.md",
                    excerpt: "Sensitive forgotten preview excerpt",
                    contentHash: "a".repeat(64),
                  },
                ],
              },
            };
          }
          return { kind: "state", snapshot: r17Snap };
        },
      });
      await using _r17Screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantMemoryPanel
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );
      // 1. Predecessor disappears immediately once removed from snapshot.claims
      await page.getByRole("button", { name: "Why remembered" }).click();
      await expect.element(page.getByText("Old forgotten predecessor claim")).toBeVisible();
      pushMemory({ ...r17Snap, claims: [activeClaim] });
      await expect
        .element(page.getByText("Old forgotten predecessor claim"))
        .not.toBeInTheDocument();
      // Removing the explained claim closes the dialog
      pushMemory({ ...r17Snap, claims: [] });
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

      // 2. Round 18 UI P2-3: Forget preview dismisses immediately when exclusionCount increments
      pushMemory(r17Snap);
      await page.getByRole("button", { name: "Forget" }).first().click();
      await expect.element(page.getByText("Sensitive forgotten preview excerpt")).toBeVisible();
      pushMemory({ ...r17Snap, exclusionCount: 1 });
      await expect
        .element(page.getByText("Sensitive forgotten preview excerpt"))
        .not.toBeInTheDocument();

      // 3. Round 18 UI P2-2: Historical-only Forget scrubbing target version disables Restore confirm
      pushMemory(r17Snap);
      await page.getByRole("button", { name: /Advanced/i }).click();
      await page.getByRole("button", { name: /Version history/i }).click();
      await page.getByRole("button", { name: "Preview" }).last().click();
      await expect.element(page.getByText("- Secret historical line to scrub")).toBeVisible();
      // Open Restore confirmation while v1 has rev1
      await page.getByRole("dialog").getByRole("button", { name: "Restore" }).click();
      const confirmRestoreBtn = page
        .getByRole("dialog")
        .last()
        .getByRole("button", { name: "Restore" });
      await expect.element(confirmRestoreBtn).toBeEnabled();
      // Historical-only Forget scrubs v1 (changes v1.revision & exclusionCount, leaves current revision untouched!)
      pushMemory({
        ...r17Snap,
        exclusionCount: 1,
        versions: [r17Snap.versions[0]!, { ...r17Snap.versions[1]!, revision: revScrubbed }],
      });
      await expect
        .element(page.getByText("- Secret historical line to scrub"))
        .not.toBeInTheDocument();
      await expect.element(confirmRestoreBtn).toBeDisabled();
      await page.getByRole("dialog").last().getByRole("button", { name: "Cancel" }).click();

      // 4. Round 18 UI P2-1: Transport disconnect clears cached snapshot, dismisses Explain, and disables Restore
      pushMemory(r17Snap);
      await page.getByRole("button", { name: "Why remembered" }).click();
      await expect.element(page.getByText("Old forgotten predecessor claim")).toBeVisible();
      setTransportConnected(false);
      await expect
        .element(page.getByText("Old forgotten predecessor claim"))
        .not.toBeInTheDocument();
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      setTransportConnected(true);
    }

    // Round 19 UI P2-1 & P3: Late RPC responses after disconnect/reconnect never reopen overlays,
    // raw MEMORY.md editor closes on disconnect, and Chinese Forget target labels are localized!
    {
      const revCur = "c".repeat(64);
      const revOld = "d".repeat(64);
      const claimLate = {
        claimId: "77777777-7777-4777-8777-777777777777",
        kind: "fact" as const,
        salience: "high" as const,
        confidence: 0.9 as const,
        speaker: "user" as const,
        text: "Late RPC claim test",
        evidenceHandles: [{ sourceKind: "memory" as const, observedAt: ISO }],
        status: "active" as const,
        createdAt: ISO,
        updatedAt: ISO,
      };
      const lateSnap: PavraMemorySnapshot = {
        bindingId: "11111111-1111-4111-8111-111111111111",
        threadId: MAIN_THREAD,
        scope: "main",
        paused: false,
        revision: revCur,
        content: "- Private raw line",
        activeVersionId: "v-cur",
        versions: [
          {
            versionId: "v-cur",
            revision: revCur,
            createdAt: ISO,
            actor: "user",
            summary: "Current",
            lineCount: 1,
            charCount: 18,
          },
          {
            versionId: "v-old",
            revision: revOld,
            createdAt: ISO,
            actor: "user",
            summary: "Old version",
            lineCount: 1,
            charCount: 16,
          },
        ],
        claims: [claimLate],
        conflicts: [],
        dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
        retrieval: {
          embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
          rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
          activeMode: "lexical",
          degradedToLexical: false,
        },
        exclusionCount: 0,
      };

      // 0. Real Chinese Forget preview renders localized labels ("动态简报" / "推荐灵感"), not English
      {
        const { registry: zhReg } = createHarness({
          initialMemory: lateSnap,
          liveMemory: true,
          memoryHandler: (input) => {
            if (input.action === "planForget") {
              return {
                kind: "forgetPlan",
                plan: {
                  planId: "00000000-0000-4000-8000-0000000000f8",
                  createdAt: ISO,
                  expiresAt: ISO,
                  targets: [
                    {
                      targetId: "t-zh-1",
                      locationKind: "private_note",
                      label: "Feed brief",
                      excerpt: "中文简报摘要",
                      contentHash: "a".repeat(64),
                    },
                    {
                      targetId: "t-zh-2",
                      locationKind: "private_note",
                      label: "Suggested idea",
                      excerpt: "中文灵感摘要",
                      contentHash: "b".repeat(64),
                    },
                    {
                      targetId: "t-zh-3",
                      locationKind: "private_note",
                      label: "Chat recall exclusion",
                      excerpt: "Exclude chat message from memory recall",
                      contentHash: "c".repeat(64),
                    },
                  ],
                },
              };
            }
            return { kind: "state", snapshot: lateSnap };
          },
        });
        await using _zhScreen = await render(
          <RegistryContext value={zhReg}>
            <ToastProvider>
              <AssistantMemoryPanel
                session={makeSession()}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                initialExpanded
              />
            </ToastProvider>
          </RegistryContext>,
          { locale: "zh" },
        );
        await page.getByRole("button", { name: "遗忘" }).first().click();
        await expect.element(page.getByText("动态简报")).toBeVisible();
        await expect.element(page.getByText("推荐灵感")).toBeVisible();
        await expect.element(page.getByText("对话召回排除")).toBeVisible();
        await expect.element(page.getByText("在记忆召回中排除此对话消息")).toBeVisible();
        await expect.element(page.getByText("Feed brief")).not.toBeInTheDocument();
        await expect.element(page.getByText("Suggested idea")).not.toBeInTheDocument();
      }

      {
        let resolvePlanForget!: (val: PavraMemoryCommandResult) => void;
        let resolveReadVersion!: (val: PavraMemoryCommandResult) => void;
        let resolveExplainClaim!: (val: PavraMemoryCommandResult) => void;
        const { registry, pushMemory, setTransportConnected } = createHarness({
          initialMemory: lateSnap,
          liveMemory: true,
          memoryHandler: async (input) => {
            if (input.action === "planForget") {
              return await new Promise<PavraMemoryCommandResult>((resolve) => {
                resolvePlanForget = resolve;
              });
            }
            if (input.action === "readVersion") {
              return await new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveReadVersion = resolve;
              });
            }
            if (input.action === "explainClaim") {
              return await new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveExplainClaim = resolve;
              });
            }
            return { kind: "state", snapshot: lateSnap };
          },
        });
        await using _lateScreen = await render(
          <RegistryContext value={registry}>
            <ToastProvider>
              <AssistantMemoryPanel
                session={makeSession()}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                initialExpanded
              />
            </ToastProvider>
          </RegistryContext>,
        );

        // 1. Raw MEMORY.md editor closes immediately on disconnect
        await page.getByRole("button", { name: /Advanced/i }).click();
        await page.getByRole("button", { name: "Edit memory notes" }).click();
        await expect.element(page.getByRole("dialog")).toBeVisible();
        setTransportConnected(false);
        await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
        setTransportConnected(true);
        pushMemory(lateSnap);

        // 2. Delayed planForget resolving after disconnect -> fresh reconnect MUST NOT reopen Forget dialog
        await page.getByRole("button", { name: "Forget" }).first().click();
        setTransportConnected(false);
        setTransportConnected(true);
        pushMemory(lateSnap);
        resolvePlanForget({
          kind: "forgetPlan",
          plan: {
            planId: "00000000-0000-4000-8000-0000000000f9",
            createdAt: ISO,
            expiresAt: ISO,
            targets: [
              {
                targetId: "t-late",
                locationKind: "private_note",
                label: "Feed brief",
                excerpt: "Stale late forget target",
                contentHash: "e".repeat(64),
              },
            ],
          },
        });
        await expect.element(page.getByRole("button", { name: "Forget" }).first()).toBeEnabled();
        await expect.element(page.getByText("Stale late forget target")).not.toBeInTheDocument();

        // 3. Delayed readVersion resolving after disconnect -> fresh reconnect MUST NOT reopen Version Preview
        await page.getByRole("button", { name: /Version history/i }).click();
        await page.getByRole("button", { name: "Preview" }).last().click();
        setTransportConnected(false);
        setTransportConnected(true);
        pushMemory(lateSnap);
        resolveReadVersion({
          kind: "version",
          version: {
            versionId: "v-old",
            revision: revOld,
            createdAt: ISO,
            actor: "user",
            summary: "Old version",
            lineCount: 1,
            charCount: 22,
            content: "- Stale late version content",
          },
        });
        await expect.element(page.getByRole("button", { name: "Preview" }).last()).toBeEnabled();
        await expect
          .element(page.getByText("- Stale late version content"))
          .not.toBeInTheDocument();

        // 4. Delayed explainClaim resolving after disconnect -> fresh reconnect MUST NOT reopen Explain dialog
        await page.getByRole("button", { name: "Why remembered" }).click();
        setTransportConnected(false);
        setTransportConnected(true);
        pushMemory(lateSnap);
        resolveExplainClaim({
          kind: "claimDetail",
          claim: { ...claimLate, quote: "Stale late explain quote" },
          relatedConflicts: [],
          predecessorChain: [],
          supersededByClaimIds: [],
        });
        await vi.waitFor(() => {
          expect(document.body.textContent ?? "").not.toContain("Stale late explain quote");
        });
        await expect.element(page.getByText("Stale late explain quote")).not.toBeInTheDocument();
      }

      // 5. Round 20 UI P2-3: Open Forget preview dismisses on same-thread binding replacement even
      //    when exclusionCount is unchanged, and untouched raw editor closes when Forget bumps exclusionCount
      {
        const { registry: r20Reg, pushMemory: pushR20 } = createHarness({
          initialMemory: lateSnap,
          liveMemory: true,
          memoryHandler: (input) => {
            if (input.action === "planForget") {
              return {
                kind: "forgetPlan",
                plan: {
                  planId: "00000000-0000-4000-8000-0000000000fa",
                  createdAt: ISO,
                  expiresAt: ISO,
                  targets: [
                    {
                      targetId: "t-r20-1",
                      locationKind: "memory_line",
                      label: "MEMORY.md:1",
                      excerpt: "Binding-bound forget preview item",
                      contentHash: "a".repeat(64),
                    },
                  ],
                },
              };
            }
            return { kind: "state", snapshot: lateSnap };
          },
        });
        await using _r20Screen = await render(
          <RegistryContext value={r20Reg}>
            <ToastProvider>
              <AssistantMemoryPanel
                session={makeSession()}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                initialExpanded
              />
            </ToastProvider>
          </RegistryContext>,
        );
        // Same-thread binding replacement with unchanged exclusionCount (0 -> 0) dismisses Forget preview!
        await page.getByRole("button", { name: "Forget" }).first().click();
        await expect.element(page.getByText("Binding-bound forget preview item")).toBeVisible();
        const replacedBindingSnap: PavraMemorySnapshot = {
          ...lateSnap,
          bindingId: "99999999-9999-4999-8999-999999999999",
          exclusionCount: 0,
        };
        pushR20(replacedBindingSnap);
        await expect
          .element(page.getByText("Binding-bound forget preview item"))
          .not.toBeInTheDocument();

        // Untouched raw MEMORY.md editor closes immediately when remote Forget bumps exclusionCount!
        await page.getByRole("button", { name: /Advanced/i }).click();
        await page.getByRole("button", { name: "Edit memory notes" }).click();
        await expect.element(page.getByRole("dialog")).toBeVisible();
        pushR20({
          ...replacedBindingSnap,
          revision: "e".repeat(64),
          content: "",
          exclusionCount: 1,
        });
        await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      }

      // 6. Round 20 UI P2-1: Identity -> MEMORY.md editor closes immediately when transport disconnects
      {
        const { registry: idReg, setTransportConnected: setIdConnected } = createHarness({
          initialMemory: lateSnap,
          liveMemory: true,
          memoryHandler: (input) => {
            if (input.action === "listIdentityFiles") {
              return {
                kind: "identityFiles",
                files: [
                  {
                    fileName: "MEMORY.md",
                    exists: true,
                    lineCount: 1,
                    charCount: 18,
                    updatedAt: ISO,
                  },
                ],
              };
            }
            if (input.action === "readIdentityFile") {
              return {
                kind: "identityFile",
                file: {
                  fileName: "MEMORY.md",
                  exists: true,
                  content: "- Private identity memory line",
                  revision: revCur,
                  lineCount: 1,
                  charCount: 30,
                  updatedAt: ISO,
                },
              };
            }
            return { kind: "state", snapshot: lateSnap };
          },
        });
        await using _idScreen = await render(
          <RegistryContext value={idReg}>
            <ToastProvider>
              <AssistantIdentityView
                session={makeSession({ museSupported: true, memorySupported: true })}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                displayName="Pavra"
                sideChatTitle={null}
                identityLabel="Identity"
                onEditIdentity={() => {}}
                onCloseDialog={() => {}}
              />
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("button", { name: /MEMORY/ }).click();
        await expect.element(page.getByRole("textbox", { name: "MEMORY.md" })).toBeVisible();
        setIdConnected(false);
        await expect
          .element(page.getByRole("textbox", { name: "MEMORY.md" }))
          .not.toBeInTheDocument();
        setIdConnected(true);
      }

      // 7. Round 21 UI P2-1: Identity editor opened BEFORE first memory snapshot arrives still
      //    hydrates bindingId/exclusionCount on first snapshot and responds to subsequent Forget
      //    and binding replacement!
      {
        const { registry: delayedReg, pushMemory: pushDelayed } = createHarness({
          liveMemory: true,
          memoryHandler: (input) => {
            if (input.action === "listIdentityFiles") {
              return {
                kind: "identityFiles",
                files: [
                  {
                    fileName: "MEMORY.md",
                    exists: true,
                    lineCount: 1,
                    charCount: 18,
                    updatedAt: ISO,
                  },
                ],
              };
            }
            if (input.action === "readIdentityFile") {
              return {
                kind: "identityFile",
                file: {
                  fileName: "MEMORY.md",
                  exists: true,
                  content: "- Prefers espresso",
                  revision: revCur,
                  lineCount: 1,
                  charCount: 18,
                  updatedAt: ISO,
                },
              };
            }
            return { kind: "state", snapshot: lateSnap };
          },
        });
        await using _delayedIdScreen = await render(
          <RegistryContext value={delayedReg}>
            <ToastProvider>
              <AssistantIdentityView
                session={makeSession({ museSupported: true, memorySupported: true })}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                displayName="Pavra"
                sideChatTitle={null}
                identityLabel="Identity"
                onEditIdentity={() => {}}
                onCloseDialog={() => {}}
              />
            </ToastProvider>
          </RegistryContext>,
        );
        // Open MEMORY.md BEFORE any memory snapshot arrives!
        await page.getByRole("button", { name: /MEMORY/ }).click();
        await expect.element(page.getByRole("textbox", { name: "MEMORY.md" })).toBeVisible();
        // First snapshot arrives matching current revision/content -> hydrates binding & exclusionCount
        pushDelayed({
          ...lateSnap,
          content: "- Prefers espresso",
          revision: revCur,
          exclusionCount: 0,
        });
        await expect.element(page.getByRole("textbox", { name: "MEMORY.md" })).toBeVisible();
        // Edit draft, then remote Forget bumps exclusionCount -> conflict banner appears & Save disabled
        await page.getByRole("textbox", { name: "MEMORY.md" }).fill("- Edited espresso draft");
        pushDelayed({
          ...lateSnap,
          content: "",
          revision: "c".repeat(64),
          exclusionCount: 1,
        });
        await expect.element(page.getByRole("alert")).toBeVisible();
        await expect.element(page.getByRole("button", { name: "Save" })).toBeDisabled();
        // Subsequent binding replacement closes editor immediately!
        pushDelayed({
          ...lateSnap,
          bindingId: "88888888-8888-4888-8888-888888888888",
          content: "",
          revision: "c".repeat(64),
          exclusionCount: 0,
        });
        await expect
          .element(page.getByRole("textbox", { name: "MEMORY.md" }))
          .not.toBeInTheDocument();
      }

      // 8. Round 21 UI P3: Clicking "Reload latest" in raw MEMORY.md editor keeps the editor open
      //    with the fresh text even when retry() re-subscribes pavraMemoryAtom!
      {
        const freshRev = "f".repeat(64);
        const freshSnap: PavraMemorySnapshot = {
          ...lateSnap,
          revision: freshRev,
          content: "- Latest server memory line",
          exclusionCount: 0,
        };
        let snapForSub: PavraMemorySnapshot = lateSnap;
        const { registry: reloadReg, pushMemory: pushReload } = createHarness({
          initialMemory: lateSnap,
          liveMemory: true,
          memoryHandler: (input) => {
            if (input.action === "saveMemory") {
              snapForSub = freshSnap;
              return {
                kind: "save",
                conflict: true,
                snapshot: freshSnap,
                redactedCount: 0,
                excludedLinesRemoved: 0,
              };
            }
            return { kind: "state", snapshot: snapForSub };
          },
        });
        await using _reloadScreen = await render(
          <RegistryContext value={reloadReg}>
            <ToastProvider>
              <AssistantMemoryPanel
                session={makeSession()}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                initialExpanded
              />
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("button", { name: /Advanced/i }).click();
        await page.getByRole("button", { name: "Edit memory notes" }).click();
        await page.getByRole("textbox").fill("- My stale local draft");
        await page.getByRole("button", { name: "Save" }).click();
        await expect.element(page.getByRole("button", { name: "Reload latest" })).toBeVisible();
        await page.getByRole("button", { name: "Reload latest" }).click();
        pushReload(freshSnap);
        // Editor stays open with the latest server text and Save re-enabled!
        await expect.element(page.getByRole("dialog")).toBeVisible();
        await expect.element(page.getByRole("textbox")).toHaveValue("- Latest server memory line");
        await expect.element(page.getByRole("button", { name: "Save" })).toBeEnabled();
      }
    }
  });

  it("closes Round 22 UI review findings (Identity/Library Forget invalidation, newer external MEMORY reads, read-only first snapshot, and three-revision Reload latest)", async () => {
    const revCur = "a".repeat(64);
    const lateSnap: PavraMemorySnapshot = {
      bindingId: "11111111-1111-4111-8111-111111111111",
      threadId: MAIN_THREAD,
      scope: "main",
      paused: false,
      revision: revCur,
      content: "- Private raw line",
      activeVersionId: "v-cur",
      versions: [
        {
          versionId: "v-cur",
          revision: revCur,
          createdAt: ISO,
          actor: "user",
          summary: "Current",
          lineCount: 1,
          charCount: 18,
        },
      ],
      claims: [],
      conflicts: [],
      dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
      retrieval: {
        embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
        rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
        activeMode: "lexical",
        degradedToLexical: false,
      },
      exclusionCount: 0,
    };

    // 1. Delayed Identity MEMORY read after Forget, SOUL.md Forget close, and newer external MEMORY read
    {
      let resolveDelayedRead!: (value: PavraMemoryCommandResult) => void;
      let readMode: "delayed-mem" | "soul" | "newer-c" = "delayed-mem";
      const revB = "b".repeat(64);
      const revC = "c".repeat(64);
      const { registry: r22IdReg, pushMemory: pushR22Id } = createHarness({
        initialMemory: {
          ...lateSnap,
          revision: revB,
          content: "- Shared line",
          exclusionCount: 0,
        },
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listIdentityFiles") {
            return {
              kind: "identityFiles",
              files: [
                {
                  fileName: "SOUL.md",
                  exists: true,
                  lineCount: 1,
                  charCount: 13,
                  updatedAt: ISO,
                },
                {
                  fileName: "MEMORY.md",
                  exists: true,
                  lineCount: 1,
                  charCount: 13,
                  updatedAt: ISO,
                },
              ],
            };
          }
          if (input.action === "readIdentityFile") {
            if (readMode === "delayed-mem") {
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveDelayedRead = resolve;
              });
            }
            if (readMode === "soul") {
              return {
                kind: "identityFile",
                file: {
                  fileName: "SOUL.md",
                  exists: true,
                  content: "- Shared soul secret",
                  revision: revB,
                  lineCount: 1,
                  charCount: 20,
                  updatedAt: ISO,
                },
              };
            }
            return {
              kind: "identityFile",
              file: {
                fileName: "MEMORY.md",
                exists: true,
                content: "- Externally edited rev C",
                revision: revC,
                lineCount: 1,
                charCount: 25,
                updatedAt: ISO,
              },
            };
          }
          return { kind: "state", snapshot: lateSnap };
        },
      });
      await using _r22IdScreen = await render(
        <RegistryContext value={r22IdReg}>
          <ToastProvider>
            <AssistantIdentityView
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              displayName="Pavra"
              sideChatTitle={null}
              identityLabel="Identity"
              onEditIdentity={() => {}}
              onCloseDialog={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      // (a) Delayed MEMORY read after same-revision Forget (excl 0 -> 2) MUST be discarded!
      await page.getByRole("button", { name: /MEMORY/ }).click();
      pushR22Id({
        ...lateSnap,
        revision: revB,
        content: "",
        contentReadOnly: true,
        exclusionCount: 2,
      });
      resolveDelayedRead({
        kind: "identityFile",
        file: {
          fileName: "MEMORY.md",
          exists: true,
          content: "- Shared line",
          revision: revB,
          lineCount: 1,
          charCount: 13,
          updatedAt: ISO,
        },
      });
      await expect
        .element(page.getByRole("textbox", { name: "MEMORY.md" }))
        .not.toBeInTheDocument();

      // (b) Untouched SOUL.md editor closes immediately when exclusionCount increments!
      readMode = "soul";
      await page.getByRole("button", { name: /SOUL/ }).click();
      await expect.element(page.getByRole("textbox", { name: "SOUL.md" })).toBeVisible();
      pushR22Id({ ...lateSnap, revision: revB, content: "", exclusionCount: 3 });
      await expect.element(page.getByRole("textbox", { name: "SOUL.md" })).not.toBeInTheDocument();

      // (c) Valid newer external MEMORY read (rev C while subscription holds rev B, excl unchanged)
      //     opens cleanly!
      readMode = "newer-c";
      await page.getByRole("button", { name: /MEMORY/ }).click();
      await expect
        .element(page.getByRole("textbox", { name: "MEMORY.md" }))
        .toHaveValue("- Externally edited rev C");
      await page.getByRole("button", { name: "Cancel" }).click();
    }

    // 10. Round 22 UI P3: Already-read-only Identity preview stays open when matching first
    //     memory snapshot arrives!
    {
      const revRo = "d".repeat(64);
      const { registry: roReg, pushMemory: pushRo } = createHarness({
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listIdentityFiles") {
            return {
              kind: "identityFiles",
              files: [
                {
                  fileName: "MEMORY.md",
                  exists: true,
                  lineCount: 1,
                  charCount: 16,
                  updatedAt: ISO,
                },
              ],
            };
          }
          if (input.action === "readIdentityFile") {
            return {
              kind: "identityFile",
              file: {
                fileName: "MEMORY.md",
                exists: true,
                content: "- Visible filter",
                revision: revRo,
                lineCount: 1,
                charCount: 16,
                updatedAt: ISO,
                readOnly: true,
              },
            };
          }
          return { kind: "state", snapshot: lateSnap };
        },
      });
      await using _roScreen = await render(
        <RegistryContext value={roReg}>
          <ToastProvider>
            <AssistantIdentityView
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              displayName="Pavra"
              sideChatTitle={null}
              identityLabel="Identity"
              onEditIdentity={() => {}}
              onCloseDialog={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /MEMORY/ }).click();
      await expect.element(page.getByRole("textbox", { name: "MEMORY.md" })).toBeVisible();
      pushRo({
        ...lateSnap,
        revision: revRo,
        content: "- Visible filter",
        contentReadOnly: true,
        exclusionCount: 1,
      });
      await expect
        .element(page.getByRole("textbox", { name: "MEMORY.md" }))
        .toHaveValue("- Visible filter");
    }

    // 11. Round 22 UI P2-2: Library MEMORY.md preview closes on Forget and discards delayed pre-Forget reads!
    {
      let resolveDelayedLib!: (value: PavraMemoryCommandResult) => void;
      let libDelay = false;
      const revLib = "a".repeat(64);
      const { registry: libReg, pushMemory: pushLib } = createHarness({
        initialMemory: {
          ...lateSnap,
          revision: revLib,
          content: "- Lib secret",
          exclusionCount: 0,
        },
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listLibraryFiles") {
            return {
              kind: "libraryFiles",
              dir: "",
              total: 1,
              truncated: false,
              entries: [
                {
                  name: "MEMORY.md",
                  path: "MEMORY.md",
                  kind: "file",
                  sizeBytes: 12,
                  updatedAt: ISO,
                  readOnly: true,
                },
              ],
            };
          }
          if (input.action === "readLibraryFile") {
            if (libDelay) {
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveDelayedLib = resolve;
              });
            }
            return {
              kind: "libraryFileContent",
              path: "MEMORY.md",
              content: "- Lib secret",
              revision: revLib,
              sizeBytes: 12,
              updatedAt: ISO,
              truncated: false,
              readOnly: true,
            };
          }
          return { kind: "state", snapshot: lateSnap };
        },
      });
      await using _libScreen = await render(
        <RegistryContext value={libReg}>
          <ToastProvider>
            <AssistantLibraryBrowser
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /MEMORY\.md/ }).click();
      await expect.element(page.getByText("- Lib secret")).toBeVisible();
      pushLib({
        ...lateSnap,
        revision: revLib,
        content: "",
        contentReadOnly: true,
        exclusionCount: 1,
      });
      await expect.element(page.getByText("- Lib secret")).not.toBeInTheDocument();

      // Delayed pre-Forget Library read MUST NOT reopen forgotten text!
      libDelay = true;
      await page.getByRole("button", { name: /MEMORY\.md/ }).click();
      pushLib({
        ...lateSnap,
        revision: revLib,
        content: "",
        contentReadOnly: true,
        exclusionCount: 2,
      });
      resolveDelayedLib({
        kind: "libraryFileContent",
        path: "MEMORY.md",
        content: "- Lib secret",
        revision: revLib,
        sizeBytes: 12,
        updatedAt: ISO,
        truncated: false,
        readOnly: true,
      });
      await expect.element(page.getByText("- Lib secret")).not.toBeInTheDocument();
    }

    // 12. Round 22 UI P2-4: Three-revision conflict (A -> B -> C) Reload latest picks C (not B)
    //     and survives C's bumped exclusionCount on retry!
    {
      const revA = "1".repeat(64);
      const revB = "2".repeat(64);
      const revC = "3".repeat(64);
      const snapA: PavraMemorySnapshot = {
        ...lateSnap,
        revision: revA,
        content: "- Rev A",
        exclusionCount: 0,
      };
      const snapB: PavraMemorySnapshot = {
        ...lateSnap,
        revision: revB,
        content: "- Rev B",
        exclusionCount: 0,
      };
      const snapC: PavraMemorySnapshot = {
        ...lateSnap,
        revision: revC,
        content: "- Rev C",
        exclusionCount: 1,
      };
      const submittedRevs: string[] = [];
      const { registry: r3Reg, pushMemory: pushR3 } = createHarness({
        initialMemory: snapA,
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "saveMemory") {
            submittedRevs.push(input.baseRevision);
            if (input.baseRevision === revA) {
              return {
                kind: "save",
                conflict: true,
                snapshot: snapC,
                redactedCount: 0,
                excludedLinesRemoved: 0,
              };
            }
            return {
              kind: "save",
              conflict: false,
              snapshot: { ...snapC, content: input.content, revision: "4".repeat(64) },
              redactedCount: 0,
              excludedLinesRemoved: 0,
            };
          }
          return { kind: "state", snapshot: snapC };
        },
      });
      await using _r3Screen = await render(
        <RegistryContext value={r3Reg}>
          <ToastProvider>
            <AssistantMemoryPanel
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /Advanced/i }).click();
      await page.getByRole("button", { name: "Edit memory notes" }).click();
      // Receive intermediate revision B over subscription while editing A!
      pushR3(snapB);
      await page.getByRole("textbox").fill("- Local draft on A");
      await page.getByRole("button", { name: "Save" }).click();
      await expect.element(page.getByRole("button", { name: "Reload latest" })).toBeVisible();
      await page.getByRole("button", { name: "Reload latest" }).click();
      // retry delivers C (with bumped exclusionCount=1): editor stays open showing Rev C!
      pushR3(snapC);
      await expect.element(page.getByRole("dialog")).toBeVisible();
      await expect.element(page.getByRole("textbox")).toHaveValue("- Rev C");
      await page.getByRole("textbox").fill("- Final edit on C");
      await page.getByRole("button", { name: "Save" }).click();
      await vi.waitFor(() => {
        expect(submittedRevs).toEqual([revA, revC]);
      });
    }
  });

  it("closes Round 23 UI review findings (late conflict discard, pre-hydration SOUL revalidation, conflict Cancel close, in-flight Save draft preservation, same-revision expiry close, 2nd expiry Identity open, and 201-line Library MEMORY preview)", async () => {
    const revA = "1".repeat(64);
    const revB = "2".repeat(64);
    const revC = "3".repeat(64);
    const revD = "4".repeat(64);
    const baseSnap: PavraMemorySnapshot = {
      bindingId: "11111111-1111-4111-8111-111111111111",
      threadId: MAIN_THREAD,
      scope: "main",
      paused: false,
      revision: revA,
      content: "- Rev A line",
      activeVersionId: "v-a",
      versions: [
        {
          versionId: "v-a",
          revision: revA,
          createdAt: ISO,
          actor: "user",
          summary: "Rev A",
          lineCount: 1,
          charCount: 12,
        },
      ],
      claims: [],
      conflicts: [],
      dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
      retrieval: {
        embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
        rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
        activeMode: "lexical",
        degradedToLexical: false,
      },
      exclusionCount: 0,
    };

    // 1. UI #2 + #6: Late saveMemory conflict C after Forget D is discarded (Reload latest shows D),
    //    and untouched Advanced memory editor closes on same-revision expiry!
    {
      let resolveSave!: (value: PavraMemoryCommandResult) => void;
      const snapB: PavraMemorySnapshot = { ...baseSnap, revision: revB, content: "- Rev B" };
      const snapC: PavraMemorySnapshot = {
        ...baseSnap,
        revision: revC,
        content: "- Forgotten C",
        exclusionCount: 0,
      };
      const snapD: PavraMemorySnapshot = {
        ...baseSnap,
        revision: revD,
        content: "- Clean D after Forget",
        exclusionCount: 1,
      };
      const { registry, pushMemory } = createHarness({
        initialMemory: baseSnap,
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "saveMemory") {
            return new Promise<PavraMemoryCommandResult>((resolve) => {
              resolveSave = resolve;
            });
          }
          return { kind: "state", snapshot: snapD };
        },
      });
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantMemoryPanel
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /Advanced/i }).click();
      await page.getByRole("button", { name: "Edit memory notes" }).click();
      pushMemory(snapB);
      await page.getByRole("textbox").fill("- Local draft on A");
      await page.getByRole("button", { name: "Save" }).click();
      // Forget snapshot D arrives BEFORE saveMemory conflict C resolves!
      pushMemory(snapD);
      resolveSave({
        kind: "save",
        conflict: true,
        snapshot: snapC,
      });
      await expect.element(page.getByRole("button", { name: "Reload latest" })).toBeVisible();
      await page.getByRole("button", { name: "Reload latest" }).click();
      // Must show Clean D (NEVER Forgotten C)!
      await expect.element(page.getByRole("textbox")).toHaveValue("- Clean D after Forget");
      // Same-revision expiry on untouched editor closes immediately!
      pushMemory({
        ...snapD,
        content: "- Only surviving line",
        contentReadOnly: true,
      });
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    }

    // 2. UI #3 + #5 + #6 + #7: Pre-hydration SOUL revalidation, in-flight Save draft preservation
    //    on same-binding Forget, same-revision expiry close, and fresh 2nd-expiry Identity read!
    {
      let resolveFirstSoul!: (value: PavraMemoryCommandResult) => void;
      let resolveSaveSoul!: (value: PavraMemoryCommandResult) => void;
      let soulReads = 0;
      let memReadContent = "- Surviving line 1\n- Expiring line 2";
      let memReadOnly = false;
      const { registry, pushMemory } = createHarness({
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listIdentityFiles") {
            return {
              kind: "identityFiles",
              files: [
                { fileName: "SOUL.md", exists: true, lineCount: 1, charCount: 20, updatedAt: ISO },
                {
                  fileName: "MEMORY.md",
                  exists: true,
                  lineCount: 2,
                  charCount: 35,
                  updatedAt: ISO,
                },
              ],
            };
          }
          if (input.action === "readIdentityFile" && input.fileName === "SOUL.md") {
            soulReads += 1;
            if (soulReads === 1) {
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveFirstSoul = resolve;
              });
            }
            return {
              kind: "identityFile",
              file: {
                fileName: "SOUL.md",
                exists: true,
                content: "- Fresh post-Forget SOUL",
                revision: revB,
                lineCount: 1,
                charCount: 24,
                updatedAt: ISO,
              },
            };
          }
          if (input.action === "readIdentityFile" && input.fileName === "MEMORY.md") {
            return {
              kind: "identityFile",
              file: {
                fileName: "MEMORY.md",
                exists: true,
                content: memReadContent,
                revision: revA,
                lineCount: 1,
                charCount: memReadContent.length,
                updatedAt: ISO,
                ...(memReadOnly ? { readOnly: true } : {}),
              },
            };
          }
          if (input.action === "saveIdentityFile") {
            return new Promise<PavraMemoryCommandResult>((resolve) => {
              resolveSaveSoul = resolve;
            });
          }
          return { kind: "state", snapshot: baseSnap };
        },
      });
      function SnapExclProbe() {
        const progress = useAtomValue(projectEnvironment.pavraMemoryAtom(makeSession().threadRef));
        const excl =
          progress._tag === "Success" && progress.value ? progress.value.exclusionCount : -1;
        return <output data-testid="r23-snap-excl">{excl}</output>;
      }
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <SnapExclProbe />
            <AssistantIdentityView
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              displayName="Pavra"
              sideChatTitle={null}
              identityLabel="Identity"
              onEditIdentity={() => {}}
              onCloseDialog={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      // UI #3: Start SOUL read pre-hydration, deliver first snapshot with excl=1, resolve old read
      await page.getByRole("button", { name: /SOUL/ }).click();
      pushMemory({
        ...baseSnap,
        content: "- Surviving line 1\n- Expiring line 2",
        exclusionCount: 1,
      });
      await expect.element(page.getByTestId("r23-snap-excl")).toHaveTextContent("1");
      resolveFirstSoul({
        kind: "identityFile",
        file: {
          fileName: "SOUL.md",
          exists: true,
          content: "- Stale pre-Forget SOUL",
          revision: revA,
          lineCount: 1,
          charCount: 23,
          updatedAt: ISO,
        },
      });
      // Revalidated automatically -> displays fresh post-Forget SOUL!
      await expect
        .element(page.getByRole("textbox", { name: "SOUL.md" }))
        .toHaveValue("- Fresh post-Forget SOUL");

      // UI #5: Edit SOUL, start Save, receive Forget, resolve earlier Save -> draft MUST survive!
      await page.getByRole("textbox", { name: "SOUL.md" }).fill("- My preserved SOUL draft");
      await page.getByRole("button", { name: "Save" }).click();
      pushMemory({
        ...baseSnap,
        content: "- Surviving line 1\n- Expiring line 2",
        exclusionCount: 2,
      });
      resolveSaveSoul({
        kind: "identityFileSaved",
        conflict: true,
        file: {
          fileName: "SOUL.md",
          exists: true,
          content: "- Stale conflict SOUL",
          revision: revC,
          lineCount: 1,
          charCount: 21,
          updatedAt: ISO,
        },
      });
      await expect
        .element(page.getByRole("textbox", { name: "SOUL.md" }))
        .toHaveValue("- My preserved SOUL draft");
      await page.getByRole("button", { name: "Cancel" }).click();

      // UI #6: Open untouched MEMORY.md, deliver same-revision expiry -> closes immediately!
      await page.getByRole("button", { name: /MEMORY/ }).click();
      await expect.element(page.getByRole("textbox", { name: "MEMORY.md" })).toBeVisible();
      pushMemory({
        ...baseSnap,
        content: "- Surviving line 1\n- Still visible 2",
        contentReadOnly: true,
        exclusionCount: 2,
      });
      await expect
        .element(page.getByRole("textbox", { name: "MEMORY.md" }))
        .not.toBeInTheDocument();

      // UI #7: 2nd expiry on server (readOnly, 1 line vs snapshot's 2 lines) opens cleanly!
      memReadContent = "- Surviving line 1";
      memReadOnly = true;
      await page.getByRole("button", { name: /MEMORY/ }).click();
      await expect
        .element(page.getByRole("textbox", { name: "MEMORY.md" }))
        .toHaveValue("- Surviving line 1");
    }

    // 3. UI #4 + #5 + #8: Library Cancel after Forget closes preview, delayed Save keeps draft,
    //    and 201-line MEMORY.md (readOnly: true, truncated: false) opens cleanly!
    {
      let resolveLibSave!: (value: PavraMemoryCommandResult) => void;
      const lines201 = Array.from({ length: 201 }, (_, i) => `- L${i + 1}`).join("\n");
      const lines200 = Array.from({ length: 200 }, (_, i) => `- L${i + 1}`).join("\n");
      const { registry, pushMemory } = createHarness({
        initialMemory: {
          ...baseSnap,
          revision: revA,
          content: lines200,
          contentTruncated: true,
          contentReadOnly: true,
          exclusionCount: 0,
        },
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listLibraryFiles") {
            return {
              kind: "libraryFiles",
              dir: "",
              total: 2,
              truncated: false,
              entries: [
                {
                  name: "note.md",
                  path: "note.md",
                  kind: "file",
                  sizeBytes: 18,
                  updatedAt: ISO,
                },
                {
                  name: "MEMORY.md",
                  path: "MEMORY.md",
                  kind: "file",
                  sizeBytes: lines201.length,
                  updatedAt: ISO,
                  readOnly: true,
                },
              ],
            };
          }
          if (input.action === "readLibraryFile" && input.path === "MEMORY.md") {
            return {
              kind: "libraryFileContent",
              path: "MEMORY.md",
              content: lines201,
              revision: revA,
              sizeBytes: lines201.length,
              updatedAt: ISO,
              truncated: false,
              readOnly: true,
            };
          }
          if (input.action === "readLibraryFile" && input.path === "note.md") {
            return {
              kind: "libraryFileContent",
              path: "note.md",
              content: "- Forgotten note original",
              revision: revA,
              sizeBytes: 25,
              updatedAt: ISO,
              truncated: false,
            };
          }
          if (input.action === "writeLibraryFile") {
            return new Promise<PavraMemoryCommandResult>((resolve) => {
              resolveLibSave = resolve;
            });
          }
          return { kind: "state", snapshot: baseSnap };
        },
      });
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantLibraryBrowser
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      // UI #8: Valid 201-line MEMORY.md opens cleanly in Library!
      await page.getByRole("button", { name: /MEMORY\.md/ }).click();
      await expect.element(page.getByText(/- L201/)).toBeVisible();
      await page.getByRole("button", { name: "Close" }).last().click();

      // UI #5 + #4: Edit note.md, start Save, Forget arrives, late Save resolves (draft survives!),
      // then Cancel closes invalidated preview instead of restoring forgotten original!
      await page.getByRole("button", { name: /^note\.md/ }).click();
      await page.getByRole("button", { name: "Edit" }).click();
      await page.getByRole("textbox").fill("- Preserved library note draft");
      await page.getByRole("button", { name: "Save" }).click();
      pushMemory({
        ...baseSnap,
        revision: revA,
        content: lines200,
        contentTruncated: true,
        contentReadOnly: true,
        exclusionCount: 1,
      });
      resolveLibSave({
        kind: "libraryFileSaved",
        path: "note.md",
        revision: revB,
        conflict: true,
      });
      await expect.element(page.getByRole("textbox")).toHaveValue("- Preserved library note draft");
      await page.getByRole("button", { name: "Cancel" }).click();
      await expect.element(page.getByText("- Forgotten note original")).not.toBeInTheDocument();
    }
  });

  it("closes Round 24 UI review findings (exclusion-priority Reload latest, 202-line Library expiry revalidation, pre-hydration Save draft preservation, daily memory expiry close, and pre-hydration 2nd-expiry Identity revalidation)", async () => {
    const revA = "1".repeat(64);
    const revB = "2".repeat(64);
    const revC = "3".repeat(64);
    const baseSnap: PavraMemorySnapshot = {
      bindingId: "11111111-1111-4111-8111-111111111111",
      threadId: MAIN_THREAD,
      scope: "main",
      paused: false,
      revision: revA,
      content: "- Rev A",
      activeVersionId: "v-a",
      versions: [
        {
          versionId: "v-a",
          revision: revA,
          createdAt: ISO,
          actor: "user",
          summary: "Rev A",
          lineCount: 1,
          charCount: 7,
        },
      ],
      claims: [],
      conflicts: [],
      dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
      retrieval: {
        embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
        rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
        activeMode: "lexical",
        degradedToLexical: false,
      },
      exclusionCount: 0,
    };

    // 1. UI #2: Delayed older subscription B (excl=0) MUST NOT override Save conflict C (excl=1)
    {
      const snapC: PavraMemorySnapshot = {
        ...baseSnap,
        revision: revC,
        content: "- Clean C excl1",
        exclusionCount: 1,
      };
      const snapB: PavraMemorySnapshot = {
        ...baseSnap,
        revision: revB,
        content: "- Forgotten B excl0",
        exclusionCount: 0,
      };
      const { registry, pushMemory } = createHarness({
        initialMemory: baseSnap,
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "saveMemory") {
            return { kind: "save", conflict: true, snapshot: snapC };
          }
          return { kind: "state", snapshot: snapC };
        },
      });
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantMemoryPanel
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /Advanced/i }).click();
      await page.getByRole("button", { name: "Edit memory notes" }).click();
      await page.getByRole("textbox").fill("- Draft on A");
      await page.getByRole("button", { name: "Save" }).click();
      await expect.element(page.getByRole("button", { name: "Reload latest" })).toBeVisible();
      // Delayed older subscription B (excl=0) arrives AFTER conflict C (excl=1)!
      pushMemory(snapB);
      await page.getByRole("button", { name: "Reload latest" }).click();
      await expect.element(page.getByRole("textbox")).toHaveValue("- Clean C excl1");
    }

    // 2. UI #4 + #6 (P3): Pre-hydration SOUL Save draft survives first hydration with exclusions,
    //    and pre-hydration 2nd-expiry Identity MEMORY read revalidates cleanly!
    {
      let resolveSaveSoul!: (val: PavraMemoryCommandResult) => void;
      let resolveFirstMem!: (val: PavraMemoryCommandResult) => void;
      let memReads = 0;
      const { registry, pushMemory } = createHarness({
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listIdentityFiles") {
            return {
              kind: "identityFiles",
              files: [
                { fileName: "SOUL.md", exists: true, lineCount: 1, charCount: 12, updatedAt: ISO },
                {
                  fileName: "MEMORY.md",
                  exists: true,
                  lineCount: 2,
                  charCount: 24,
                  updatedAt: ISO,
                },
              ],
            };
          }
          if (input.action === "readIdentityFile" && input.fileName === "SOUL.md") {
            return {
              kind: "identityFile",
              file: {
                fileName: "SOUL.md",
                exists: true,
                content: "- Pre-hyd SOUL",
                revision: revA,
                lineCount: 1,
                charCount: 14,
                updatedAt: ISO,
              },
            };
          }
          if (input.action === "saveIdentityFile") {
            return new Promise<PavraMemoryCommandResult>((resolve) => {
              resolveSaveSoul = resolve;
            });
          }
          if (input.action === "readIdentityFile" && input.fileName === "MEMORY.md") {
            memReads += 1;
            if (memReads === 1) {
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveFirstMem = resolve;
              });
            }
            return {
              kind: "identityFile",
              file: {
                fileName: "MEMORY.md",
                exists: true,
                content: "- Surviving 1",
                revision: revA,
                lineCount: 1,
                charCount: 13,
                updatedAt: ISO,
                readOnly: true,
              },
            };
          }
          return { kind: "state", snapshot: baseSnap };
        },
      });
      function ExclProbe24() {
        const progress = useAtomValue(projectEnvironment.pavraMemoryAtom(makeSession().threadRef));
        const excl =
          progress._tag === "Success" && progress.value ? progress.value.exclusionCount : -1;
        return <output data-testid="r24-excl">{excl}</output>;
      }
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <ExclProbe24 />
            <AssistantIdentityView
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              displayName="Pavra"
              sideChatTitle={null}
              identityLabel="Identity"
              onEditIdentity={() => {}}
              onCloseDialog={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      // Open SOUL pre-hydration, edit, start Save, hydrate with excl=1, resolve earlier Save success!
      await page.getByRole("button", { name: /SOUL/ }).click();
      await page.getByRole("textbox", { name: "SOUL.md" }).fill("- Preserved pre-hydration draft");
      await page.getByRole("button", { name: "Save" }).click();
      pushMemory({
        ...baseSnap,
        content: "- Surviving 1\n- Expiring 2",
        contentReadOnly: true,
        exclusionCount: 1,
      });
      await expect.element(page.getByTestId("r24-excl")).toHaveTextContent("1");
      resolveSaveSoul({
        kind: "identityFileSaved",
        conflict: false,
        file: {
          fileName: "SOUL.md",
          exists: true,
          content: "- Preserved pre-hydration draft",
          revision: revB,
          lineCount: 1,
          charCount: 31,
          updatedAt: ISO,
        },
      });
      await expect
        .element(page.getByRole("textbox", { name: "SOUL.md" }))
        .toHaveValue("- Preserved pre-hydration draft");
      await page.getByRole("button", { name: "Cancel" }).click();

      // Re-render fresh pre-hydration Identity for P3: 2nd-expiry MEMORY read during hydration
      await _screen.unmount();
      const { registry: regP3, pushMemory: pushP3 } = createHarness({
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listIdentityFiles") {
            return {
              kind: "identityFiles",
              files: [
                {
                  fileName: "MEMORY.md",
                  exists: true,
                  lineCount: 2,
                  charCount: 24,
                  updatedAt: ISO,
                },
              ],
            };
          }
          if (input.action === "readIdentityFile") {
            memReads += 1;
            if (memReads === 1) {
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveFirstMem = resolve;
              });
            }
            return {
              kind: "identityFile",
              file: {
                fileName: "MEMORY.md",
                exists: true,
                content: "- Surviving 1",
                revision: revA,
                lineCount: 1,
                charCount: 13,
                updatedAt: ISO,
                readOnly: true,
              },
            };
          }
          return { kind: "state", snapshot: baseSnap };
        },
      });
      await using _p3Screen = await render(
        <RegistryContext value={regP3}>
          <ToastProvider>
            <ExclProbe24 />
            <AssistantIdentityView
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              displayName="Pavra"
              sideChatTitle={null}
              identityLabel="Identity"
              onEditIdentity={() => {}}
              onCloseDialog={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /MEMORY/ }).click();
      pushP3({
        ...baseSnap,
        content: "- Surviving 1\n- Expiring 2",
        contentReadOnly: true,
        exclusionCount: 0,
      });
      await expect.element(page.getByTestId("r24-excl")).toHaveTextContent("0");
      resolveFirstMem({
        kind: "identityFile",
        file: {
          fileName: "MEMORY.md",
          exists: true,
          content: "- Surviving 1",
          revision: revA,
          lineCount: 1,
          charCount: 13,
          updatedAt: ISO,
          readOnly: true,
        },
      });
      await expect
        .element(page.getByRole("textbox", { name: "MEMORY.md" }))
        .toHaveValue("- Surviving 1");
    }

    // 3. UI #3 + #5: 202-line Library MEMORY expiry revalidates instead of showing expired line,
    //    and daily memory/2026-12-25.md preview closes when its temporary claim expires!
    {
      let resolve202Read!: (val: PavraMemoryCommandResult) => void;
      let mem202Calls = 0;
      const lines202 = Array.from({ length: 202 }, (_, i) => `- L${i + 1}`).join("\n");
      const lines201Filtered = Array.from({ length: 201 }, (_, i) => `- L${i + 2}`).join("\n");
      const lines200Before = Array.from({ length: 200 }, (_, i) => `- L${i + 1}`).join("\n");
      const lines200After = Array.from({ length: 200 }, (_, i) => `- L${i + 2}`).join("\n");
      const tempClaim = {
        claimId: "99999999-9999-4999-8999-999999999999",
        kind: "fact" as const,
        salience: "medium" as const,
        confidence: 0.9 as const,
        speaker: "user" as const,
        text: "Temporary hotel stay",
        evidenceHandles: [{ sourceKind: "memory" as const, observedAt: ISO }],
        status: "active" as const,
        validUntil: ISO,
        createdAt: ISO,
        updatedAt: ISO,
      };
      const { registry, pushMemory } = createHarness({
        initialMemory: {
          ...baseSnap,
          revision: revA,
          content: lines200Before,
          contentTruncated: true,
          contentReadOnly: true,
          claims: [tempClaim],
          exclusionCount: 0,
        },
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listLibraryFiles") {
            return {
              kind: "libraryFiles",
              dir: "",
              total: 2,
              truncated: false,
              entries: [
                {
                  name: "MEMORY.md",
                  path: "MEMORY.md",
                  kind: "file",
                  sizeBytes: lines202.length,
                  updatedAt: ISO,
                  readOnly: true,
                },
                {
                  name: "2026-12-25.md",
                  path: "memory/2026-12-25.md",
                  kind: "file",
                  sizeBytes: 42,
                  updatedAt: ISO,
                  readOnly: true,
                },
              ],
            };
          }
          if (input.action === "readLibraryFile" && input.path === "MEMORY.md") {
            mem202Calls += 1;
            if (mem202Calls === 1) {
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolve202Read = resolve;
              });
            }
            return {
              kind: "libraryFileContent",
              path: "MEMORY.md",
              content: lines201Filtered,
              revision: revA,
              sizeBytes: lines201Filtered.length,
              updatedAt: ISO,
              truncated: false,
              readOnly: true,
            };
          }
          if (input.action === "readLibraryFile" && input.path === "memory/2026-12-25.md") {
            return {
              kind: "libraryFileContent",
              path: "memory/2026-12-25.md",
              content: "- [10:00:00] (fact) Temporary hotel stay",
              revision: revB,
              sizeBytes: 40,
              updatedAt: ISO,
              truncated: false,
              readOnly: true,
            };
          }
          return { kind: "state", snapshot: baseSnap };
        },
      });
      function SnapContentProbe24() {
        const progress = useAtomValue(projectEnvironment.pavraMemoryAtom(makeSession().threadRef));
        const head =
          progress._tag === "Success" && progress.value
            ? (progress.value.content.split("\n")[0] ?? "empty")
            : "none";
        return <output data-testid="r24-head">{head}</output>;
      }
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <SnapContentProbe24 />
            <AssistantLibraryBrowser
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      // UI #3: Start 202-line MEMORY read, deliver expired 200-line snapshot, resolve stale 202 read
      await page.getByRole("button", { name: /^MEMORY\.md/ }).click();
      pushMemory({
        ...baseSnap,
        revision: revA,
        content: lines200After,
        contentTruncated: true,
        contentReadOnly: true,
        claims: [tempClaim],
        exclusionCount: 0,
      });
      await expect.element(page.getByTestId("r24-head")).toHaveTextContent("- L2");
      resolve202Read({
        kind: "libraryFileContent",
        path: "MEMORY.md",
        content: lines202,
        revision: revA,
        sizeBytes: lines202.length,
        updatedAt: ISO,
        truncated: false,
        readOnly: true,
      });
      // Revalidated cleanly -> shows fresh 201-line filtered content (L202 present, L1 absent)!
      await expect.element(page.getByText(/- L202/)).toBeVisible();
      expect(document.body.textContent ?? "").not.toMatch(/(?:^|\n)- L1(?:\n|$)/);
      await page.getByRole("button", { name: "Close" }).last().click();

      // UI #5: Open daily memory/2026-12-25.md, expire tempClaim -> preview closes immediately!
      await page.getByRole("button", { name: /^2026-12-25\.md/ }).click();
      await expect.element(page.getByText(/Temporary hotel stay/)).toBeVisible();
      pushMemory({
        ...baseSnap,
        revision: revA,
        content: lines200After,
        contentTruncated: true,
        contentReadOnly: true,
        claims: [{ ...tempClaim, status: "expired" }],
        exclusionCount: 0,
      });
      await expect.element(page.getByText(/Temporary hotel stay/)).not.toBeInTheDocument();
    }
  });

  it("closes Round 25 UI review findings (intermediate excl B=1/C=2 Reload latest, concurrent revision A->B expiry revalidation, pre-hydration Identity MEMORY Save conflict, and custom Library file claim-ref expiry)", async () => {
    const revA = "1".repeat(64);
    const revB = "2".repeat(64);
    const revC = "3".repeat(64);
    const claimUuid = "88888888-8888-4888-8888-888888888888";
    const tempClaim = {
      claimId: claimUuid,
      kind: "fact" as const,
      salience: "medium" as const,
      confidence: 0.9 as const,
      speaker: "user" as const,
      text: "Temporary hotel stay",
      evidenceHandles: [{ sourceKind: "memory" as const, observedAt: ISO }],
      status: "active" as const,
      validUntil: ISO,
      createdAt: ISO,
      updatedAt: ISO,
    };
    const baseSnap: PavraMemorySnapshot = {
      bindingId: "11111111-1111-4111-8111-111111111111",
      threadId: MAIN_THREAD,
      scope: "main",
      paused: false,
      revision: revA,
      content: "- Rev A",
      activeVersionId: "v-a",
      versions: [
        {
          versionId: "v-a",
          revision: revA,
          createdAt: ISO,
          actor: "user",
          summary: "Rev A",
          lineCount: 1,
          charCount: 7,
        },
      ],
      claims: [],
      conflicts: [],
      dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
      retrieval: {
        embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
        rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
        activeMode: "lexical",
        degradedToLexical: false,
      },
      exclusionCount: 0,
    };

    // 1. UI-R25 #2: Edit A (excl=0) -> Save conflict C (excl=2) -> delayed subscription B (excl=1)
    //    -> Reload latest MUST load clean C, NEVER stale forgotten B!
    {
      const snapC: PavraMemorySnapshot = {
        ...baseSnap,
        revision: revC,
        content: "- Clean C excl2",
        exclusionCount: 2,
      };
      const snapB: PavraMemorySnapshot = {
        ...baseSnap,
        revision: revB,
        content: "- Forgotten B excl1",
        exclusionCount: 1,
      };
      const { registry, pushMemory } = createHarness({
        initialMemory: baseSnap,
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "saveMemory") {
            return { kind: "save", conflict: true, snapshot: snapC };
          }
          return { kind: "state", snapshot: snapC };
        },
      });
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantMemoryPanel
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /Advanced/i }).click();
      await page.getByRole("button", { name: "Edit memory notes" }).click();
      await page.getByRole("textbox").fill("- Draft on A");
      await page.getByRole("button", { name: "Save" }).click();
      await expect.element(page.getByRole("button", { name: "Reload latest" })).toBeVisible();
      pushMemory(snapB);
      await page.getByRole("button", { name: "Reload latest" }).click();
      await expect.element(page.getByRole("textbox")).toHaveValue("- Clean C excl2");
    }

    // 2. UI-R25 #3 (Identity) + #4: Concurrent revision A->B with expiry revalidates instead of
    //    showing expired A, AND pre-hydration Identity MEMORY Save conflict at rev B surfaces alert!
    {
      let resolveFirstMemRead!: (val: PavraMemoryCommandResult) => void;
      let memReadCount = 0;
      const { registry, pushMemory } = createHarness({
        initialMemory: {
          ...baseSnap,
          revision: revA,
          content: "- Keep line\n- Temporary hotel stay",
          claims: [tempClaim],
          exclusionCount: 0,
        },
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listIdentityFiles") {
            return {
              kind: "identityFiles",
              files: [
                {
                  fileName: "MEMORY.md",
                  exists: true,
                  lineCount: 2,
                  charCount: 34,
                  updatedAt: ISO,
                },
              ],
            };
          }
          if (input.action === "readIdentityFile") {
            memReadCount += 1;
            if (memReadCount === 1) {
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveFirstMemRead = resolve;
              });
            }
            return {
              kind: "identityFile",
              file: {
                fileName: "MEMORY.md",
                exists: true,
                content: "- Keep line\n- Fresh rev B",
                revision: revB,
                lineCount: 2,
                charCount: 25,
                updatedAt: ISO,
                readOnly: true,
              },
            };
          }
          return { kind: "state", snapshot: baseSnap };
        },
      });
      function RevProbe25() {
        const progress = useAtomValue(projectEnvironment.pavraMemoryAtom(makeSession().threadRef));
        const rev =
          progress._tag === "Success" && progress.value ? progress.value.revision : "none";
        return <output data-testid="r25-rev">{rev.slice(0, 4)}</output>;
      }
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <RevProbe25 />
            <AssistantIdentityView
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              displayName="Pavra"
              sideChatTitle={null}
              identityLabel="Identity"
              onEditIdentity={() => {}}
              onCloseDialog={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /MEMORY/ }).click();
      pushMemory({
        ...baseSnap,
        revision: revB,
        content: "- Keep line\n- Fresh rev B",
        contentReadOnly: true,
        claims: [{ ...tempClaim, status: "expired" }],
        exclusionCount: 0,
      });
      await expect.element(page.getByTestId("r25-rev")).toHaveTextContent("2222");
      resolveFirstMemRead({
        kind: "identityFile",
        file: {
          fileName: "MEMORY.md",
          exists: true,
          content: "- Keep line\n- Temporary hotel stay",
          revision: revA,
          lineCount: 2,
          charCount: 34,
          updatedAt: ISO,
        },
      });
      await expect
        .element(page.getByRole("textbox", { name: "MEMORY.md" }))
        .toHaveValue("- Keep line\n- Fresh rev B");

      // #4: Pre-hydration Identity MEMORY edit -> Save -> hydrate rev A excl=1 -> Save conflict rev B
      await _screen.unmount();
      let resolveSaveMem!: (val: PavraMemoryCommandResult) => void;
      const { registry: reg4, pushMemory: push4 } = createHarness({
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listIdentityFiles") {
            return {
              kind: "identityFiles",
              files: [
                {
                  fileName: "MEMORY.md",
                  exists: true,
                  lineCount: 1,
                  charCount: 7,
                  updatedAt: ISO,
                },
              ],
            };
          }
          if (input.action === "readIdentityFile") {
            return {
              kind: "identityFile",
              file: {
                fileName: "MEMORY.md",
                exists: true,
                content: "- Rev A",
                revision: revA,
                lineCount: 1,
                charCount: 7,
                updatedAt: ISO,
              },
            };
          }
          if (input.action === "saveIdentityFile") {
            return new Promise<PavraMemoryCommandResult>((resolve) => {
              resolveSaveMem = resolve;
            });
          }
          return { kind: "state", snapshot: baseSnap };
        },
      });
      function ExclProbe25() {
        const progress = useAtomValue(projectEnvironment.pavraMemoryAtom(makeSession().threadRef));
        const excl =
          progress._tag === "Success" && progress.value ? progress.value.exclusionCount : -1;
        return <output data-testid="r25-excl">{excl}</output>;
      }
      await using _screen4 = await render(
        <RegistryContext value={reg4}>
          <ToastProvider>
            <ExclProbe25 />
            <AssistantIdentityView
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              displayName="Pavra"
              sideChatTitle={null}
              identityLabel="Identity"
              onEditIdentity={() => {}}
              onCloseDialog={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /MEMORY/ }).click();
      await page.getByRole("textbox", { name: "MEMORY.md" }).fill("- User edited draft");
      await page.getByRole("button", { name: "Save" }).click();
      push4({ ...baseSnap, revision: revA, content: "- Rev A", exclusionCount: 1 });
      await expect.element(page.getByTestId("r25-excl")).toHaveTextContent("1");
      resolveSaveMem({
        kind: "identityFileSaved",
        conflict: true,
        file: {
          fileName: "MEMORY.md",
          exists: true,
          content: "- Server rev B",
          revision: revB,
          lineCount: 1,
          charCount: 14,
          updatedAt: ISO,
        },
      });
      push4({ ...baseSnap, revision: revB, content: "- Server rev B", exclusionCount: 1 });
      await expect.element(page.getByRole("alert")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Reload" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Save" })).toBeDisabled();
      await expect
        .element(page.getByRole("textbox", { name: "MEMORY.md" }))
        .toHaveValue("- User edited draft");
    }

    // 3. UI-R25 #3 (Library) + #6: Concurrent rev A->B expiry revalidates Library MEMORY.md, AND
    //    custom Library file `notes/travel.md` containing `<!-- claim:<uuid> -->` closes on expiry!
    {
      let resolveLibMemRead!: (val: PavraMemoryCommandResult) => void;
      let libMemCalls = 0;
      const { registry, pushMemory } = createHarness({
        initialMemory: {
          ...baseSnap,
          revision: revA,
          content: "- Keep line\n- Temporary hotel stay",
          claims: [tempClaim],
          exclusionCount: 0,
        },
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listLibraryFiles") {
            return {
              kind: "libraryFiles",
              dir: "",
              total: 2,
              truncated: false,
              entries: [
                {
                  name: "MEMORY.md",
                  path: "MEMORY.md",
                  kind: "file",
                  sizeBytes: 34,
                  updatedAt: ISO,
                  readOnly: true,
                },
                {
                  name: "travel.md",
                  path: "notes/travel.md",
                  kind: "file",
                  sizeBytes: 64,
                  updatedAt: ISO,
                },
              ],
            };
          }
          if (input.action === "readLibraryFile" && input.path === "MEMORY.md") {
            libMemCalls += 1;
            if (libMemCalls === 1) {
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveLibMemRead = resolve;
              });
            }
            return {
              kind: "libraryFileContent",
              path: "MEMORY.md",
              content: "- Keep line\n- Fresh rev B",
              revision: revB,
              sizeBytes: 25,
              updatedAt: ISO,
              truncated: false,
              readOnly: true,
            };
          }
          if (input.action === "readLibraryFile" && input.path === "notes/travel.md") {
            return {
              kind: "libraryFileContent",
              path: "notes/travel.md",
              content: `Temporary hotel stay <!-- claim:${claimUuid} -->`,
              revision: revA,
              sizeBytes: 64,
              updatedAt: ISO,
              truncated: false,
            };
          }
          return { kind: "state", snapshot: baseSnap };
        },
      });
      function LibRevProbe25() {
        const progress = useAtomValue(projectEnvironment.pavraMemoryAtom(makeSession().threadRef));
        const rev =
          progress._tag === "Success" && progress.value ? progress.value.revision : "none";
        return <output data-testid="r25-lib-rev">{rev.slice(0, 4)}</output>;
      }
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <LibRevProbe25 />
            <AssistantLibraryBrowser
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      // Library #3: rev A read interrupted by filtered rev B + expired claim -> revalidates!
      await page.getByRole("button", { name: /^MEMORY\.md/ }).click();
      pushMemory({
        ...baseSnap,
        revision: revB,
        content: "- Keep line\n- Fresh rev B",
        contentReadOnly: true,
        claims: [{ ...tempClaim, status: "expired" }],
        exclusionCount: 0,
      });
      await expect.element(page.getByTestId("r25-lib-rev")).toHaveTextContent("2222");
      resolveLibMemRead({
        kind: "libraryFileContent",
        path: "MEMORY.md",
        content: "- Keep line\n- Temporary hotel stay",
        revision: revA,
        sizeBytes: 34,
        updatedAt: ISO,
        truncated: false,
        readOnly: true,
      });
      await expect.element(page.getByText(/- Fresh rev B/)).toBeVisible();
      await expect.element(page.getByText(/Temporary hotel stay/)).not.toBeInTheDocument();
      await page.getByRole("button", { name: "Close" }).last().click();

      // Library #6: Open custom `notes/travel.md` with explicit claim ref while active, then expire!
      pushMemory({
        ...baseSnap,
        revision: revB,
        content: "- Keep line",
        claims: [tempClaim],
        exclusionCount: 0,
      });
      await page.getByRole("button", { name: /^travel\.md/ }).click();
      await expect.element(page.getByText(/Temporary hotel stay/)).toBeVisible();
      pushMemory({
        ...baseSnap,
        revision: revB,
        content: "- Keep line",
        claims: [{ ...tempClaim, status: "expired" }],
        exclusionCount: 0,
      });
      await expect.element(page.getByText(/Temporary hotel stay/)).not.toBeInTheDocument();
    }
  });

  it("closes Round 26 UI review findings (in-flight Save conflict C(2) after sub B(1), Advanced memory editor concurrent rev A->B expiry, Identity clean writable C(2) preserved over older conflict B, and Library pasted claim-marker Save reread + draft expiry)", async () => {
    const revA = "1".repeat(64);
    const revB = "2".repeat(64);
    const revC = "3".repeat(64);
    const claimUuid = "77777777-7777-4777-8777-777777777777";
    const tempClaim = {
      claimId: claimUuid,
      kind: "fact" as const,
      salience: "medium" as const,
      confidence: 0.9 as const,
      speaker: "user" as const,
      text: "Temporary hotel stay",
      evidenceHandles: [{ sourceKind: "memory" as const, observedAt: ISO }],
      status: "active" as const,
      validUntil: ISO,
      createdAt: ISO,
      updatedAt: ISO,
    };
    const baseSnap: PavraMemorySnapshot = {
      bindingId: "11111111-1111-4111-8111-111111111111",
      threadId: MAIN_THREAD,
      scope: "main",
      paused: false,
      revision: revA,
      content: "- Rev A",
      activeVersionId: "v-a",
      versions: [
        {
          versionId: "v-a",
          revision: revA,
          createdAt: ISO,
          actor: "user",
          summary: "Rev A",
          lineCount: 1,
          charCount: 7,
        },
      ],
      claims: [],
      conflicts: [],
      dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
      retrieval: {
        embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
        rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
        activeMode: "lexical",
        degradedToLexical: false,
      },
      exclusionCount: 0,
    };

    // 1. UI-R26 #2 & #3: In-flight Save conflict C (excl=2) wins after intermediate sub B (excl=1),
    //    AND untouched Advanced -> Edit memory notes closes on concurrent rev A->B + expiry!
    {
      let resolveSave!: (val: PavraMemoryCommandResult) => void;
      const snapB: PavraMemorySnapshot = {
        ...baseSnap,
        revision: revB,
        content: "- Intermediate B excl1",
        exclusionCount: 1,
      };
      const snapC: PavraMemorySnapshot = {
        ...baseSnap,
        revision: revC,
        content: "- Clean C excl2",
        exclusionCount: 2,
      };
      const { registry, pushMemory } = createHarness({
        initialMemory: { ...baseSnap, claims: [tempClaim] },
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "saveMemory") {
            return new Promise<PavraMemoryCommandResult>((resolve) => {
              resolveSave = resolve;
            });
          }
          return { kind: "state", snapshot: snapC };
        },
      });
      function ExclProbe26() {
        const progress = useAtomValue(projectEnvironment.pavraMemoryAtom(makeSession().threadRef));
        const excl =
          progress._tag === "Success" && progress.value ? progress.value.exclusionCount : -1;
        return <output data-testid="r26-excl">{excl}</output>;
      }
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <ExclProbe26 />
            <AssistantMemoryPanel
              session={makeSession()}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /Advanced/i }).click();
      // #3: Untouched Advanced editor closes on concurrent rev A -> filtered read-only B with expired claim!
      await page.getByRole("button", { name: "Edit memory notes" }).click();
      await expect.element(page.getByRole("textbox")).toHaveValue("- Rev A");
      pushMemory({
        ...baseSnap,
        revision: revB,
        content: "- Filtered B",
        contentReadOnly: true,
        claims: [{ ...tempClaim, status: "expired" }],
        exclusionCount: 0,
      });
      await expect.element(page.getByRole("textbox")).not.toBeInTheDocument();

      // #2: Reset to A(0), edit, start Save, deliver B(1), resolve Save with conflict C(2) -> Reload shows C(2)!
      pushMemory(baseSnap);
      await page.getByRole("button", { name: "Edit memory notes" }).click();
      await page.getByRole("textbox").fill("- User draft on A");
      await page.getByRole("button", { name: "Save" }).click();
      pushMemory(snapB);
      await expect.element(page.getByTestId("r26-excl")).toHaveTextContent("1");
      resolveSave({ kind: "save", conflict: true, snapshot: snapC });
      await expect.element(page.getByRole("button", { name: "Reload latest" })).toBeVisible();
      await page.getByRole("button", { name: "Reload latest" }).click();
      await expect.element(page.getByRole("textbox")).toHaveValue("- Clean C excl2");
    }

    // 2. UI-R26 #4: Identity pre-hydration Save hydrates clean writable C (excl=2), then resolves
    //    with older conflict B -> Reload restores clean C, NEVER older B!
    {
      let resolveSaveMem!: (val: PavraMemoryCommandResult) => void;
      const { registry, pushMemory } = createHarness({
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listIdentityFiles") {
            return {
              kind: "identityFiles",
              files: [
                {
                  fileName: "MEMORY.md",
                  exists: true,
                  lineCount: 1,
                  charCount: 7,
                  updatedAt: ISO,
                },
              ],
            };
          }
          if (input.action === "readIdentityFile") {
            return {
              kind: "identityFile",
              file: {
                fileName: "MEMORY.md",
                exists: true,
                content: "- Rev A",
                revision: revA,
                lineCount: 1,
                charCount: 7,
                updatedAt: ISO,
              },
            };
          }
          if (input.action === "saveIdentityFile") {
            return new Promise<PavraMemoryCommandResult>((resolve) => {
              resolveSaveMem = resolve;
            });
          }
          return { kind: "state", snapshot: baseSnap };
        },
      });
      function IdExclProbe26() {
        const progress = useAtomValue(projectEnvironment.pavraMemoryAtom(makeSession().threadRef));
        const excl =
          progress._tag === "Success" && progress.value ? progress.value.exclusionCount : -1;
        return <output data-testid="r26-id-excl">{excl}</output>;
      }
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <IdExclProbe26 />
            <AssistantIdentityView
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              displayName="Pavra"
              sideChatTitle={null}
              identityLabel="Identity"
              onEditIdentity={() => {}}
              onCloseDialog={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /MEMORY/ }).click();
      await page.getByRole("textbox", { name: "MEMORY.md" }).fill("- Draft A");
      await page.getByRole("button", { name: "Save" }).click();
      pushMemory({
        ...baseSnap,
        revision: revC,
        content: "- Clean writable C",
        exclusionCount: 2,
      });
      await expect.element(page.getByTestId("r26-id-excl")).toHaveTextContent("2");
      resolveSaveMem({
        kind: "identityFileSaved",
        conflict: true,
        file: {
          fileName: "MEMORY.md",
          exists: true,
          content: "- Older forgotten B",
          revision: revB,
          lineCount: 1,
          charCount: 19,
          updatedAt: ISO,
        },
      });
      await page.getByRole("button", { name: "Reload" }).click();
      await expect
        .element(page.getByRole("textbox", { name: "MEMORY.md" }))
        .toHaveValue("- Clean writable C");
    }

    // 3. UI-R26 #6: Pasting an expired claim marker into an ordinary Library note & saving re-reads
    //    filtered read-only content from server, AND introducing an active claim marker during
    //    editing disables Save when that claim expires!
    {
      let savedMarker = false;
      const { registry, pushMemory } = createHarness({
        initialMemory: { ...baseSnap, claims: [tempClaim] },
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listLibraryFiles") {
            return {
              kind: "libraryFiles",
              dir: "",
              total: 1,
              truncated: false,
              entries: [
                {
                  name: "plain.md",
                  path: "notes/plain.md",
                  kind: "file",
                  sizeBytes: 24,
                  updatedAt: ISO,
                },
              ],
            };
          }
          if (input.action === "readLibraryFile" && input.path === "notes/plain.md") {
            return savedMarker
              ? {
                  kind: "libraryFileContent",
                  path: "notes/plain.md",
                  content: "- Safe kept line",
                  revision: revB,
                  sizeBytes: 16,
                  updatedAt: ISO,
                  truncated: false,
                  readOnly: true,
                }
              : {
                  kind: "libraryFileContent",
                  path: "notes/plain.md",
                  content: "- Safe kept line",
                  revision: revA,
                  sizeBytes: 16,
                  updatedAt: ISO,
                  truncated: false,
                };
          }
          if (input.action === "writeLibraryFile" && input.path === "notes/plain.md") {
            savedMarker = true;
            return {
              kind: "libraryFileSaved",
              path: "notes/plain.md",
              revision: revB,
              conflict: false,
            };
          }
          return { kind: "state", snapshot: baseSnap };
        },
      });
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantLibraryBrowser
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      // (a) Introduce active claim marker during editing, then expire -> Save becomes disabled!
      await page.getByRole("button", { name: /^plain\.md/ }).click();
      await page.getByRole("button", { name: "Edit" }).click();
      await page
        .getByRole("textbox")
        .fill(`- Safe kept line\n- Secret <!-- claim:${claimUuid} -->`);
      pushMemory({
        ...baseSnap,
        claims: [{ ...tempClaim, status: "expired" }],
      });
      await expect.element(page.getByRole("button", { name: "Save" })).toBeDisabled();
      await page.getByRole("button", { name: "Cancel" }).click();

      // (b) Reopen plain.md, paste expired marker, and Save -> re-reads filtered read-only content!
      await page.getByRole("button", { name: /^plain\.md/ }).click();
      await page.getByRole("button", { name: "Edit" }).click();
      await page
        .getByRole("textbox")
        .fill(`- Safe kept line\n- Expired pasted <!-- claim:${claimUuid} -->`);
      await page.getByRole("button", { name: "Save" }).click();
      await expect.element(page.getByText(/Safe kept line/)).toBeVisible();
      await expect.element(page.getByText(/Expired pasted/)).not.toBeInTheDocument();
      await expect.element(page.getByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    }
  });

  it("clears obsolete B(1) readOnly on writable C(2) conflicts, invalidates Library on expiredMetaCount, and revalidates delayed post-save Library rereads", async () => {
    const revA = "1".repeat(64);
    const revB = "2".repeat(64);
    const revC = "3".repeat(64);
    const revD = "4".repeat(64);
    const claimUuid = "11111111-2222-4333-8444-555555555555";
    const activeClaim = {
      claimId: claimUuid,
      kind: "fact" as const,
      salience: "medium" as const,
      confidence: 0.9 as const,
      speaker: "user" as const,
      text: "Temp trip note",
      evidenceHandles: [{ sourceKind: "memory" as const, observedAt: ISO }],
      status: "active" as const,
      createdAt: ISO,
      updatedAt: ISO,
    };
    const snapA: PavraMemorySnapshot = {
      bindingId: "11111111-1111-4111-8111-111111111111",
      threadId: MAIN_THREAD,
      scope: "main",
      paused: false,
      revision: revA,
      content: "- Alpha line",
      activeVersionId: "v-a",
      versions: [
        {
          versionId: "v-a",
          revision: revA,
          createdAt: ISO,
          actor: "user",
          summary: "Rev A",
          lineCount: 1,
          charCount: 12,
        },
      ],
      claims: [],
      conflicts: [],
      dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
      retrieval: {
        embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
        rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
        activeMode: "lexical",
        degradedToLexical: false,
      },
      exclusionCount: 0,
    };
    const snapB: PavraMemorySnapshot = {
      ...snapA,
      revision: revB,
      content: "- Beta filtered line",
      exclusionCount: 1,
      contentReadOnly: true,
    };
    const snapC: PavraMemorySnapshot = {
      ...snapA,
      revision: revC,
      content: "- Gamma clean writable line",
      exclusionCount: 2,
    };

    // 1. Memory editor: A(0) -> edit -> Save in flight -> sub B(1, readOnly) -> Save conflict C(2, writable)
    //    -> Reload latest loads C(2) as writable with Save enabled!
    {
      let resolveSave!: (res: PavraMemoryCommandResult) => void;
      const { registry, pushMemory } = createHarness({
        initialMemory: snapA,
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "saveMemory") {
            return new Promise<PavraMemoryCommandResult>((resolve) => {
              resolveSave = resolve;
            });
          }
          return { kind: "state", snapshot: snapA };
        },
      });
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantMemoryPanel
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /Advanced/i }).click();
      await page.getByRole("button", { name: "Edit memory notes" }).click();
      await page.getByRole("textbox").fill("- Alpha edited draft");
      await page.getByRole("button", { name: "Save" }).click();
      pushMemory(snapB);
      await expect.element(page.getByRole("button", { name: "Reload latest" })).toBeVisible();
      resolveSave({ kind: "save", conflict: true, snapshot: snapC });
      await expect.element(page.getByRole("button", { name: "Reload latest" })).toBeVisible();
      await page.getByRole("button", { name: "Reload latest" }).click();
      await expect.element(page.getByRole("textbox")).toHaveValue("- Gamma clean writable line");
      await expect.element(page.getByRole("button", { name: "Save" })).toBeEnabled();
    }

    // 2. Identity editor: A(0) -> edit -> Save in flight -> sub B(1, readOnly) -> sub C(2, writable)
    //    -> older Save conflict resolves -> Reload loads C(2) writable with Save enabled!
    {
      let resolveIdentitySave!: (res: PavraMemoryCommandResult) => void;
      const { registry, pushMemory } = createHarness({
        initialMemory: snapA,
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listIdentityFiles") {
            return {
              kind: "identityFiles",
              files: [
                {
                  fileName: "MEMORY.md" as const,
                  exists: true,
                  charCount: 12,
                  lineCount: 1,
                  updatedAt: ISO,
                },
              ],
            };
          }
          if (input.action === "readIdentityFile" && input.fileName === "MEMORY.md") {
            return {
              kind: "identityFile",
              file: {
                fileName: "MEMORY.md",
                content: "- Alpha line",
                revision: revA,
                exists: true,
                lineCount: 1,
                charCount: 12,
                updatedAt: ISO,
              },
            };
          }
          if (input.action === "saveIdentityFile") {
            return new Promise<PavraMemoryCommandResult>((resolve) => {
              resolveIdentitySave = resolve;
            });
          }
          return { kind: "state", snapshot: snapA };
        },
      });
      function IdExclProbe27() {
        const progress = useAtomValue(projectEnvironment.pavraMemoryAtom(makeSession().threadRef));
        const excl =
          progress._tag === "Success" && progress.value ? progress.value.exclusionCount : -1;
        return <output data-testid="r27-id-excl">{excl}</output>;
      }
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <IdExclProbe27 />
            <AssistantIdentityView
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              displayName="Pavra"
              sideChatTitle={null}
              identityLabel="Identity"
              onEditIdentity={() => {}}
              onCloseDialog={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /MEMORY/ }).click();
      await page.getByRole("textbox", { name: "MEMORY.md" }).fill("- Alpha identity draft");
      await page.getByRole("button", { name: "Save" }).click();
      pushMemory(snapB);
      await expect.element(page.getByTestId("r27-id-excl")).toHaveTextContent("1");
      await expect.element(page.getByRole("button", { name: "Reload" })).toBeVisible();
      pushMemory(snapC);
      await expect.element(page.getByTestId("r27-id-excl")).toHaveTextContent("2");
      resolveIdentitySave({
        kind: "identityFileSaved",
        conflict: true,
        file: {
          fileName: "MEMORY.md",
          content: "- Beta filtered line",
          revision: revB,
          exists: true,
          lineCount: 1,
          charCount: 20,
          updatedAt: ISO,
          readOnly: true,
        },
      });
      await page.getByRole("button", { name: "Reload" }).click();
      await expect
        .element(page.getByRole("textbox", { name: "MEMORY.md" }))
        .toHaveValue("- Gamma clean writable line");
      await expect.element(page.getByRole("button", { name: "Save" })).toBeEnabled();
    }

    // 3. Library: expiredMetaCount increment closes open custom.md even when MEMORY.md & claims
    //    are unchanged, AND delayed post-save Library reread revalidates when a claim expires in flight!
    {
      let readCount = 0;
      let resolveDelayedReread!: (res: PavraMemoryCommandResult) => void;
      const { registry, pushMemory } = createHarness({
        initialMemory: { ...snapA, claims: [activeClaim] },
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listLibraryFiles") {
            return {
              kind: "libraryFiles",
              dir: "",
              total: 1,
              truncated: false,
              entries: [
                {
                  name: "custom.md",
                  path: "notes/custom.md",
                  kind: "file",
                  sizeBytes: 64,
                  updatedAt: ISO,
                },
              ],
            };
          }
          if (input.action === "readLibraryFile" && input.path === "notes/custom.md") {
            readCount += 1;
            if (readCount === 1) {
              return {
                kind: "libraryFileContent",
                path: "notes/custom.md",
                content: `- Kept note\n- Temp slot 201 <!-- claim:${claimUuid} -->`,
                revision: revA,
                sizeBytes: 64,
                updatedAt: ISO,
                truncated: false,
              };
            }
            if (readCount === 2) {
              return {
                kind: "libraryFileContent",
                path: "notes/custom.md",
                content: `- Kept note\n- Active claim <!-- claim:${claimUuid} -->`,
                revision: revB,
                sizeBytes: 64,
                updatedAt: ISO,
                truncated: false,
              };
            }
            if (readCount === 3) {
              // Delayed post-save reread returning stale pre-expiry text while claim expires!
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveDelayedReread = resolve;
              });
            }
            // Revalidated post-expiry read!
            return {
              kind: "libraryFileContent",
              path: "notes/custom.md",
              content: "- Kept note",
              revision: revD,
              sizeBytes: 11,
              updatedAt: ISO,
              truncated: false,
              readOnly: true,
            };
          }
          if (input.action === "writeLibraryFile" && input.path === "notes/custom.md") {
            return {
              kind: "libraryFileSaved",
              path: "notes/custom.md",
              revision: revC,
              conflict: false,
            };
          }
          return { kind: "state", snapshot: snapA };
        },
      });
      function LibClaimProbe27() {
        const progress = useAtomValue(projectEnvironment.pavraMemoryAtom(makeSession().threadRef));
        const status =
          progress._tag === "Success" && progress.value
            ? (progress.value.claims[0]?.status ?? "none")
            : "loading";
        return <output data-testid="r27-lib-claim">{status}</output>;
      }
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <LibClaimProbe27 />
            <AssistantLibraryBrowser
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
            />
          </ToastProvider>
        </RegistryContext>,
      );

      // (a) Slot-201 claim expires in claim-meta.json -> expiredMetaCount bumps 0 -> 1 with
      //     MEMORY.md & claims unchanged -> untouched custom.md closes immediately!
      await page.getByRole("button", { name: /^custom\.md/ }).click();
      await expect.element(page.getByText(/Temp slot 201/)).toBeVisible();
      pushMemory({ ...snapA, claims: [activeClaim], expiredMetaCount: 1 });
      await expect.element(page.getByText(/Temp slot 201/)).not.toBeInTheDocument();

      // (b) Reopen custom.md, edit and Save, then expire claim while post-save reread is in flight:
      //     delayed stale reread triggers one-shot revalidation and renders filtered read-only text!
      await page.getByRole("button", { name: /^custom\.md/ }).click();
      await page.getByRole("button", { name: "Edit" }).click();
      await page
        .getByRole("textbox")
        .fill(`- Kept note\n- Edited active <!-- claim:${claimUuid} -->`);
      await page.getByRole("button", { name: "Save" }).click();
      pushMemory({
        ...snapA,
        claims: [{ ...activeClaim, status: "expired" as const }],
        expiredMetaCount: 1,
      });
      await expect.element(page.getByTestId("r27-lib-claim")).toHaveTextContent("expired");
      resolveDelayedReread({
        kind: "libraryFileContent",
        path: "notes/custom.md",
        content: `- Kept note\n- Edited active <!-- claim:${claimUuid} -->`,
        revision: revC,
        sizeBytes: 64,
        updatedAt: ISO,
        truncated: false,
      });
      await expect.element(page.getByText(/Kept note/)).toBeVisible();
      await expect.element(page.getByText(/Edited active/)).not.toBeInTheDocument();
      await expect.element(page.getByRole("button", { name: "Edit" })).not.toBeInTheDocument();
      expect(readCount).toBe(4);
    }
  });

  it("closes Round 28 UI review findings (Memory conflict with new active claim, Identity same-excl B->C reload, truncated 64KiB expiry, ordinary Library save re-read, and reveal superseding pending save/reread)", async () => {
    const revA = "1".repeat(64);
    const revB = "2".repeat(64);
    const revC = "3".repeat(64);
    const revD = "4".repeat(64);
    const claimUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const newClaim = {
      claimId: claimUuid,
      kind: "fact" as const,
      salience: "medium" as const,
      confidence: 0.9 as const,
      speaker: "user" as const,
      text: "Newly added claim in conflict C",
      evidenceHandles: [{ sourceKind: "memory" as const, observedAt: ISO }],
      status: "active" as const,
      createdAt: ISO,
      updatedAt: ISO,
    };
    const snapA: PavraMemorySnapshot = {
      bindingId: "11111111-1111-4111-8111-111111111111",
      threadId: MAIN_THREAD,
      scope: "main",
      paused: false,
      revision: revA,
      content: "- Rev A baseline",
      activeVersionId: "v-a",
      versions: [
        {
          versionId: "v-a",
          revision: revA,
          createdAt: ISO,
          actor: "user",
          summary: "Rev A",
          lineCount: 1,
          charCount: 16,
        },
      ],
      claims: [],
      conflicts: [],
      dreaming: { running: false, lastRunAt: null, lastRunSummary: null },
      retrieval: {
        embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
        rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
        activeMode: "lexical",
        degradedToLexical: false,
      },
      exclusionCount: 0,
    };

    // 1. UI-R28 #2: Memory conflict C with a NEW active claim at same exclusionCount while
    //    subscription still holds A (0 claims) -> Reload latest restores C, NOT A!
    {
      const snapCWithClaim: PavraMemorySnapshot = {
        ...snapA,
        revision: revC,
        content: "- Conflict C with new active claim",
        claims: [newClaim],
        exclusionCount: 0,
      };
      const { registry } = createHarness({
        initialMemory: snapA,
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "saveMemory") {
            return { kind: "save", conflict: true, snapshot: snapCWithClaim };
          }
          return { kind: "state", snapshot: snapA };
        },
      });
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantMemoryPanel
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /Advanced/i }).click();
      await page.getByRole("button", { name: "Edit memory notes" }).click();
      await page.getByRole("textbox").fill("- User draft on A");
      await page.getByRole("button", { name: "Save" }).click();
      await expect.element(page.getByRole("button", { name: "Reload latest" })).toBeVisible();
      await page.getByRole("button", { name: "Reload latest" }).click();
      await expect
        .element(page.getByRole("textbox"))
        .toHaveValue("- Conflict C with new active claim");
      await expect.element(page.getByRole("button", { name: "Save" })).toBeEnabled();
    }

    // 2. UI-R28 #3: Identity editor A(0) -> Save in flight -> sub filtered B(1, readOnly) ->
    //    sub clean writable C(1, SAME exclusionCount!) -> older Save conflict B -> Reload shows C writable!
    {
      let resolveIdSave!: (res: PavraMemoryCommandResult) => void;
      const snapB1: PavraMemorySnapshot = {
        ...snapA,
        revision: revB,
        content: "- Filtered B1",
        exclusionCount: 1,
        contentReadOnly: true,
      };
      const snapC1: PavraMemorySnapshot = {
        ...snapA,
        revision: revC,
        content: "- Clean writable C1",
        exclusionCount: 1,
      };
      const { registry, pushMemory } = createHarness({
        initialMemory: snapA,
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listIdentityFiles") {
            return {
              kind: "identityFiles",
              files: [
                {
                  fileName: "MEMORY.md" as const,
                  exists: true,
                  charCount: 16,
                  lineCount: 1,
                  updatedAt: ISO,
                },
              ],
            };
          }
          if (input.action === "readIdentityFile" && input.fileName === "MEMORY.md") {
            return {
              kind: "identityFile",
              file: {
                fileName: "MEMORY.md",
                content: "- Rev A baseline",
                revision: revA,
                exists: true,
                lineCount: 1,
                charCount: 16,
                updatedAt: ISO,
              },
            };
          }
          if (input.action === "saveIdentityFile") {
            return new Promise<PavraMemoryCommandResult>((resolve) => {
              resolveIdSave = resolve;
            });
          }
          return { kind: "state", snapshot: snapA };
        },
      });
      function IdRevProbe28() {
        const progress = useAtomValue(projectEnvironment.pavraMemoryAtom(makeSession().threadRef));
        const rev = progress._tag === "Success" && progress.value ? progress.value.revision : "";
        return <output data-testid="r28-id-rev">{rev}</output>;
      }
      await using _screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <IdRevProbe28 />
            <AssistantIdentityView
              session={makeSession({ museSupported: true, memorySupported: true })}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              displayName="Pavra"
              sideChatTitle={null}
              identityLabel="Identity"
              onEditIdentity={() => {}}
              onCloseDialog={() => {}}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      await page.getByRole("button", { name: /MEMORY/ }).click();
      await page.getByRole("textbox", { name: "MEMORY.md" }).fill("- Identity draft A");
      await page.getByRole("button", { name: "Save" }).click();
      pushMemory(snapB1);
      await expect.element(page.getByTestId("r28-id-rev")).toHaveTextContent(revB);
      pushMemory(snapC1);
      await expect.element(page.getByTestId("r28-id-rev")).toHaveTextContent(revC);
      resolveIdSave({
        kind: "identityFileSaved",
        conflict: true,
        file: {
          fileName: "MEMORY.md",
          content: "- Filtered B1",
          revision: revB,
          exists: true,
          lineCount: 1,
          charCount: 13,
          updatedAt: ISO,
          readOnly: true,
        },
      });
      await page.getByRole("button", { name: "Reload" }).click();
      await expect
        .element(page.getByRole("textbox", { name: "MEMORY.md" }))
        .toHaveValue("- Clean writable C1");
      await expect.element(page.getByRole("button", { name: "Save" })).toBeEnabled();
    }

    // 3. Truncated 64KiB preview expiry, ordinary Library save re-read, and reveal superseding save/reread.
    {
      let plainSaved = false;
      let resolvePendingWrite!: (res: PavraMemoryCommandResult) => void;
      let resolvePendingReread!: (res: PavraMemoryCommandResult) => void;
      let fileAReads = 0;
      const { registry, pushMemory } = createHarness({
        initialMemory: { ...snapA, exclusionCount: 1 },
        liveMemory: true,
        memoryHandler: (input) => {
          if (input.action === "listLibraryFiles") {
            return {
              kind: "libraryFiles",
              dir: input.subpath ?? "",
              total: 3,
              truncated: false,
              entries: [
                {
                  name: "clipped.md",
                  path: "clipped.md",
                  kind: "file",
                  sizeBytes: 65_574,
                  updatedAt: ISO,
                },
                {
                  name: "plain.md",
                  path: "plain.md",
                  kind: "file",
                  sizeBytes: 32,
                  updatedAt: ISO,
                },
                {
                  name: "fileA.md",
                  path: "fileA.md",
                  kind: "file",
                  sizeBytes: 32,
                  updatedAt: ISO,
                },
              ],
            };
          }
          if (input.action === "readLibraryFile" && input.path === "clipped.md") {
            return {
              kind: "libraryFileContent",
              path: "clipped.md",
              content: "- Clipped boundary line <!-- claim:111",
              revision: revA,
              sizeBytes: 65_574,
              updatedAt: ISO,
              truncated: true,
              readOnly: true,
            };
          }
          if (input.action === "readLibraryFile" && input.path === "plain.md") {
            return {
              kind: "libraryFileContent",
              path: "plain.md",
              content: plainSaved ? "- Kept public line" : "- Initial line",
              revision: plainSaved ? revB : revA,
              sizeBytes: 32,
              updatedAt: ISO,
              truncated: false,
            };
          }
          if (input.action === "writeLibraryFile" && input.path === "plain.md") {
            plainSaved = true;
            return {
              kind: "libraryFileSaved",
              path: "plain.md",
              revision: revB,
              conflict: false,
            };
          }
          if (input.action === "readLibraryFile" && input.path === "fileA.md") {
            fileAReads += 1;
            if (fileAReads === 1) {
              return {
                kind: "libraryFileContent",
                path: "fileA.md",
                content: "- File A original",
                revision: revA,
                sizeBytes: 17,
                updatedAt: ISO,
                truncated: false,
              };
            }
            if (fileAReads === 2) {
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolvePendingReread = resolve;
              });
            }
            return {
              kind: "libraryFileContent",
              path: "fileA.md",
              content: "- File A second open",
              revision: revC,
              sizeBytes: 20,
              updatedAt: ISO,
              truncated: false,
            };
          }
          if (input.action === "writeLibraryFile" && input.path === "fileA.md") {
            if (fileAReads === 1) {
              return {
                kind: "libraryFileSaved",
                path: "fileA.md",
                revision: revB,
                conflict: false,
              };
            }
            return new Promise<PavraMemoryCommandResult>((resolve) => {
              resolvePendingWrite = resolve;
            });
          }
          if (input.action === "readLibraryFile" && input.path === "notes/fileB.md") {
            return {
              kind: "libraryFileContent",
              path: "notes/fileB.md",
              content: "- File B target content",
              revision: revD,
              sizeBytes: 23,
              updatedAt: ISO,
              truncated: false,
            };
          }
          return { kind: "state", snapshot: snapA };
        },
      });
      const session = makeSession({ museSupported: true, memorySupported: true });
      const screen = await render(
        <RegistryContext value={registry}>
          <ToastProvider>
            <AssistantLibraryBrowser
              session={session}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              revealTarget={null}
            />
          </ToastProvider>
        </RegistryContext>,
      );
      try {
        // (a) Truncated preview ending in clipped `<!-- claim:111` closes on expiredMetaCount!
        await page.getByRole("button", { name: /^clipped\.md/ }).click();
        await expect.element(page.getByText(/Clipped boundary line/)).toBeVisible();
        pushMemory({ ...snapA, exclusionCount: 1, expiredMetaCount: 1 });
        await expect.element(page.getByText(/Clipped boundary line/)).not.toBeInTheDocument();

        // (b) Ordinary file save re-reads server-stripped content instead of showing forgotten draft!
        await page.getByRole("button", { name: /^plain\.md/ }).click();
        await page.getByRole("button", { name: "Edit" }).click();
        await page.getByRole("textbox").fill("- Kept public line\n- Previously forgotten secret");
        await page.getByRole("button", { name: "Save" }).click();
        await expect.element(page.getByText(/Kept public line/)).toBeVisible();
        await expect.element(page.getByText(/Previously forgotten secret/)).not.toBeInTheDocument();
        await page.getByRole("button", { name: "Close" }).first().click();

        // (c1) Directory reveal while post-save reread is pending prevents File A from reopening!
        await page.getByRole("button", { name: /^fileA\.md/ }).click();
        await page.getByRole("button", { name: "Edit" }).click();
        await page.getByRole("textbox").fill("- File A edited 1");
        await page.getByRole("button", { name: "Save" }).click();
        await screen.rerender(
          <RegistryContext value={registry}>
            <ToastProvider>
              <AssistantLibraryBrowser
                session={session}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                revealTarget={{ path: "notes", kind: "directory", token: 1 }}
              />
            </ToastProvider>
          </RegistryContext>,
        );
        resolvePendingReread({
          kind: "libraryFileContent",
          path: "fileA.md",
          content: "- File A edited 1",
          revision: revB,
          sizeBytes: 17,
          updatedAt: ISO,
          truncated: false,
        });
        await expect.element(page.getByText(/File A edited 1/)).not.toBeInTheDocument();

        // (c2) File B reveal while File A writeLibraryFile is pending prevents File A from replacing File B!
        await page.getByRole("button", { name: /^fileA\.md/ }).click();
        await page.getByRole("button", { name: "Edit" }).click();
        await page.getByRole("textbox").fill("- File A edited 2");
        await page.getByRole("button", { name: "Save" }).click();
        await screen.rerender(
          <RegistryContext value={registry}>
            <ToastProvider>
              <AssistantLibraryBrowser
                session={session}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                revealTarget={{ path: "notes/fileB.md", kind: "file", token: 2 }}
              />
            </ToastProvider>
          </RegistryContext>,
        );
        resolvePendingWrite({
          kind: "libraryFileSaved",
          path: "fileA.md",
          revision: revC,
          conflict: false,
        });
        await expect.element(page.getByText(/File B target content/)).toBeVisible();
        await expect.element(page.getByText(/File A edited 2/)).not.toBeInTheDocument();
      } finally {
        await screen.unmount();
      }
    }

    // 4. Round 29 UI regressions: Identity Reload preserves newer conflict C when B arrived before
    //    saving, and Advanced Memory Reload keeps live C over delayed obsolete conflict B!
    {
      const snapB0: PavraMemorySnapshot = {
        ...snapA,
        revision: revB,
        content: "- Writable sub B0",
        exclusionCount: 0,
      };
      const snapC0: PavraMemorySnapshot = {
        ...snapA,
        revision: revC,
        content: "- Newer conflict C0",
        claims: [newClaim],
        exclusionCount: 0,
      };
      // (a) Identity: open A -> edit -> sub B(0) arrives before Save -> Save returns conflict C(0)
      //     -> Reload displays C (NOT stale B)!
      {
        const { registry: idReg, pushMemory: pushIdMem } = createHarness({
          initialMemory: snapA,
          liveMemory: true,
          memoryHandler: (input) => {
            if (input.action === "listIdentityFiles") {
              return {
                kind: "identityFiles",
                files: [
                  {
                    fileName: "MEMORY.md" as const,
                    exists: true,
                    charCount: 16,
                    lineCount: 1,
                    updatedAt: ISO,
                  },
                ],
              };
            }
            if (input.action === "readIdentityFile" && input.fileName === "MEMORY.md") {
              return {
                kind: "identityFile",
                file: {
                  fileName: "MEMORY.md",
                  content: "- Rev A baseline",
                  revision: revA,
                  exists: true,
                  lineCount: 1,
                  charCount: 16,
                  updatedAt: ISO,
                },
              };
            }
            if (input.action === "saveIdentityFile") {
              return {
                kind: "identityFileSaved",
                conflict: true,
                file: {
                  fileName: "MEMORY.md",
                  content: "- Newer conflict C0",
                  revision: revC,
                  exists: true,
                  lineCount: 1,
                  charCount: 19,
                  updatedAt: ISO,
                },
              };
            }
            return { kind: "state", snapshot: snapB0 };
          },
        });
        function IdRevProbe29() {
          const progress = useAtomValue(
            projectEnvironment.pavraMemoryAtom(makeSession().threadRef),
          );
          const rev = progress._tag === "Success" && progress.value ? progress.value.revision : "";
          return <output data-testid="r29-id-rev">{rev}</output>;
        }
        await using _idScreen = await render(
          <RegistryContext value={idReg}>
            <ToastProvider>
              <IdRevProbe29 />
              <AssistantIdentityView
                session={makeSession({ museSupported: true, memorySupported: true })}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                displayName="Pavra"
                sideChatTitle={null}
                identityLabel="Identity"
                onEditIdentity={() => {}}
                onCloseDialog={() => {}}
              />
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("button", { name: /MEMORY/ }).click();
        await page.getByRole("textbox", { name: "MEMORY.md" }).fill("- Identity edited draft");
        pushIdMem(snapB0);
        await expect.element(page.getByTestId("r29-id-rev")).toHaveTextContent(revB);
        await page.getByRole("button", { name: "Save" }).click();
        await expect.element(page.getByRole("button", { name: "Reload" })).toBeVisible();
        await page.getByRole("button", { name: "Reload" }).click();
        await expect
          .element(page.getByRole("textbox", { name: "MEMORY.md" }))
          .toHaveValue("- Newer conflict C0");
        await expect.element(page.getByRole("button", { name: "Save" })).toBeEnabled();
      }

      // (b) Advanced Memory: open A -> edit -> sub B(0) -> start Save -> sub C(0, +claim) arrives
      //     -> delayed Save returns conflict B(0) -> Reload latest displays live C (NOT obsolete B)!
      {
        let resolveDelayedMemSave!: (res: PavraMemoryCommandResult) => void;
        const { registry: memReg, pushMemory: pushMem29 } = createHarness({
          initialMemory: snapA,
          liveMemory: true,
          memoryHandler: (input) => {
            if (input.action === "saveMemory") {
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveDelayedMemSave = resolve;
              });
            }
            return { kind: "state", snapshot: snapC0 };
          },
        });
        function MemRevProbe29() {
          const progress = useAtomValue(
            projectEnvironment.pavraMemoryAtom(makeSession().threadRef),
          );
          const rev = progress._tag === "Success" && progress.value ? progress.value.revision : "";
          return <output data-testid="r29-mem-rev">{rev}</output>;
        }
        await using _memScreen = await render(
          <RegistryContext value={memReg}>
            <ToastProvider>
              <MemRevProbe29 />
              <AssistantMemoryPanel
                session={makeSession({ museSupported: true, memorySupported: true })}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                initialExpanded
              />
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("button", { name: /Advanced/i }).click();
        await page.getByRole("button", { name: "Edit memory notes" }).click();
        await page.getByRole("textbox").fill("- Advanced edited draft");
        pushMem29(snapB0);
        await expect.element(page.getByTestId("r29-mem-rev")).toHaveTextContent(revB);
        await page.getByRole("button", { name: "Save" }).click();
        pushMem29(snapC0);
        await expect.element(page.getByTestId("r29-mem-rev")).toHaveTextContent(revC);
        resolveDelayedMemSave({ kind: "save", conflict: true, snapshot: snapB0 });
        await expect.element(page.getByRole("button", { name: "Reload latest" })).toBeVisible();
        await page.getByRole("button", { name: "Reload latest" }).click();
        await expect.element(page.getByRole("textbox")).toHaveValue("- Newer conflict C0");
        await expect.element(page.getByRole("button", { name: "Save" })).toBeEnabled();
      }
    }

    // 5. Round 30 UI regressions: Quick Search drops delayed pre-Forget hits when exclusionCount
    //    advances mid-flight, AND Identity + Advanced Memory Reload keep C when A -> B -> C arrives
    //    while Save is pending and delayed conflict returns B (equal exclusionCount).
    {
      const snapB0: PavraMemorySnapshot = {
        ...snapA,
        revision: revB,
        content: "- Intermediate sub B0",
        exclusionCount: 0,
      };
      const snapC0: PavraMemorySnapshot = {
        ...snapA,
        revision: revC,
        content: "- Latest sub C0",
        claims: [newClaim],
        exclusionCount: 0,
      };
      const snapForgot1: PavraMemorySnapshot = {
        ...snapA,
        exclusionCount: 1,
      };

      // (a) Quick Search: search "deep", searchChats resolves with forgotten excerpt while
      //     listLibraryFiles is held, Forget increments exclusionCount 0 -> 1, then release files
      //     lookup -> forgotten excerpt NEVER renders!
      {
        let releaseFiles!: (res: PavraMemoryCommandResult) => void;
        let searchCallCount = 0;
        const { registry: qsReg, pushMemory: pushQsMem } = createHarness({
          initialMemory: snapA,
          liveMemory: true,
          memoryHandler: (input) => {
            if (input.action === "searchChats") {
              searchCallCount += 1;
              if (searchCallCount === 1) {
                return {
                  kind: "chatSearch",
                  query: input.query,
                  hits: [
                    {
                      threadId: MAIN_THREAD,
                      threadTitle: "Pavra",
                      isMain: true,
                      archived: false,
                      messageId: "m-forgotten-deep",
                      role: "assistant" as const,
                      excerpt: "Forgotten deep secret excerpt",
                      updatedAt: ISO,
                    },
                  ],
                  hasMore: false,
                  nextCursor: null,
                };
              }
              return {
                kind: "chatSearch",
                query: input.query,
                hits: [],
                hasMore: false,
                nextCursor: null,
              };
            }
            if (input.action === "listLibraryFiles") {
              if (searchCallCount === 1) {
                return new Promise<PavraMemoryCommandResult>((resolve) => {
                  releaseFiles = resolve;
                });
              }
              return { kind: "libraryFiles", dir: "", entries: [], total: 0, truncated: false };
            }
            return { kind: "state", snapshot: snapA };
          },
        });
        function QsExclProbe30() {
          const progress = useAtomValue(
            projectEnvironment.pavraMemoryAtom(makeSession().threadRef),
          );
          const count =
            progress._tag === "Success" && progress.value ? progress.value.exclusionCount : -1;
          return <output data-testid="r30-qs-excl">{count}</output>;
        }
        await using _qsScreen = await render(
          <RegistryContext value={qsReg}>
            <ToastProvider>
              <QsExclProbe30 />
              <AssistantQuickSearchDialog
                session={makeSession({ museSupported: true, memorySupported: true })}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                onClose={() => {}}
              />
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("searchbox").fill("deep");
        await vi.waitFor(() => {
          expect(releaseFiles).toBeTypeOf("function");
        });
        pushQsMem(snapForgot1);
        await expect.element(page.getByTestId("r30-qs-excl")).toHaveTextContent("1");
        releaseFiles({ kind: "libraryFiles", dir: "", entries: [], total: 0, truncated: false });
        await vi.waitFor(() => {
          expect(searchCallCount).toBeGreaterThanOrEqual(2);
        });
        await expect
          .element(page.getByText(/Forgotten deep secret excerpt/))
          .not.toBeInTheDocument();
      }

      // (b) Identity: open A -> edit -> start Save -> publish B then C while pending -> resolve
      //     Save with conflict B (equal exclusionCount) -> Reload displays C!
      {
        let resolveIdSave30!: (res: PavraMemoryCommandResult) => void;
        const { registry: idReg30, pushMemory: pushId30 } = createHarness({
          initialMemory: snapA,
          liveMemory: true,
          memoryHandler: (input) => {
            if (input.action === "listIdentityFiles") {
              return {
                kind: "identityFiles",
                files: [
                  {
                    fileName: "MEMORY.md" as const,
                    exists: true,
                    charCount: 16,
                    lineCount: 1,
                    updatedAt: ISO,
                  },
                ],
              };
            }
            if (input.action === "readIdentityFile" && input.fileName === "MEMORY.md") {
              return {
                kind: "identityFile",
                file: {
                  fileName: "MEMORY.md",
                  content: "- Rev A baseline",
                  revision: revA,
                  exists: true,
                  lineCount: 1,
                  charCount: 16,
                  updatedAt: ISO,
                },
              };
            }
            if (input.action === "saveIdentityFile") {
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveIdSave30 = resolve;
              });
            }
            return { kind: "state", snapshot: snapC0 };
          },
        });
        function IdRevProbe30() {
          const progress = useAtomValue(
            projectEnvironment.pavraMemoryAtom(makeSession().threadRef),
          );
          const rev = progress._tag === "Success" && progress.value ? progress.value.revision : "";
          return <output data-testid="r30-id-rev">{rev}</output>;
        }
        await using _idScreen30 = await render(
          <RegistryContext value={idReg30}>
            <ToastProvider>
              <IdRevProbe30 />
              <AssistantIdentityView
                session={makeSession({ museSupported: true, memorySupported: true })}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                displayName="Pavra"
                sideChatTitle={null}
                identityLabel="Identity"
                onEditIdentity={() => {}}
                onCloseDialog={() => {}}
              />
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("button", { name: /MEMORY/ }).click();
        await page.getByRole("textbox", { name: "MEMORY.md" }).fill("- Identity edited draft 30");
        await page.getByRole("button", { name: "Save" }).click();
        pushId30(snapB0);
        await expect.element(page.getByTestId("r30-id-rev")).toHaveTextContent(revB);
        pushId30(snapC0);
        await expect.element(page.getByTestId("r30-id-rev")).toHaveTextContent(revC);
        resolveIdSave30({
          kind: "identityFileSaved",
          conflict: true,
          file: {
            fileName: "MEMORY.md",
            content: "- Intermediate sub B0",
            revision: revB,
            exists: true,
            lineCount: 1,
            charCount: 21,
            updatedAt: ISO,
          },
        });
        await expect.element(page.getByRole("button", { name: "Reload" })).toBeVisible();
        await page.getByRole("button", { name: "Reload" }).click();
        await expect
          .element(page.getByRole("textbox", { name: "MEMORY.md" }))
          .toHaveValue("- Latest sub C0");
      }

      // (c) Advanced Memory: open A -> edit -> start Save -> publish B then C while pending ->
      //     resolve Save with conflict B (equal exclusionCount) -> Reload latest displays C!
      {
        let resolveMemSave30!: (res: PavraMemoryCommandResult) => void;
        const { registry: memReg30, pushMemory: pushMem30 } = createHarness({
          initialMemory: snapA,
          liveMemory: true,
          memoryHandler: (input) => {
            if (input.action === "saveMemory") {
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveMemSave30 = resolve;
              });
            }
            return { kind: "state", snapshot: snapC0 };
          },
        });
        function MemRevProbe30() {
          const progress = useAtomValue(
            projectEnvironment.pavraMemoryAtom(makeSession().threadRef),
          );
          const rev = progress._tag === "Success" && progress.value ? progress.value.revision : "";
          return <output data-testid="r30-mem-rev">{rev}</output>;
        }
        await using _memScreen30 = await render(
          <RegistryContext value={memReg30}>
            <ToastProvider>
              <MemRevProbe30 />
              <AssistantMemoryPanel
                session={makeSession({ museSupported: true, memorySupported: true })}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                initialExpanded
              />
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("button", { name: /Advanced/i }).click();
        await page.getByRole("button", { name: "Edit memory notes" }).click();
        await page.getByRole("textbox").fill("- Advanced edited draft 30");
        await page.getByRole("button", { name: "Save" }).click();
        pushMem30(snapB0);
        await expect.element(page.getByTestId("r30-mem-rev")).toHaveTextContent(revB);
        pushMem30(snapC0);
        await expect.element(page.getByTestId("r30-mem-rev")).toHaveTextContent(revC);
        resolveMemSave30({ kind: "save", conflict: true, snapshot: snapB0 });
        await expect.element(page.getByRole("button", { name: "Reload latest" })).toBeVisible();
        await page.getByRole("button", { name: "Reload latest" }).click();
        await expect.element(page.getByRole("textbox")).toHaveValue("- Latest sub C0");
      }
    }

    // 6. Option A / Round 31 UI: side-chat Forget invalidates main Quick Search via
    //    `searchInvalidationEpoch` (main `exclusionCount: 0`), and batched B->C reloads C.
    {
      const snapSideForgot: PavraMemorySnapshot = {
        ...snapA,
        exclusionCount: 0,
        searchInvalidationEpoch: 1,
      };
      const snapBatchedB: PavraMemorySnapshot = {
        ...snapA,
        revision: revB,
        content: "- Batched intermediate B0",
        exclusionCount: 0,
      };
      const snapBatchedC: PavraMemorySnapshot = {
        ...snapA,
        revision: revC,
        content: "- Latest batched C0",
        claims: [newClaim],
        exclusionCount: 0,
      };

      // (a) Quick Search side-chat Forget invalidation with main exclusionCount === 0
      {
        let releaseFiles31!: (res: PavraMemoryCommandResult) => void;
        let searchCallCount31 = 0;
        const { registry: qsReg31, pushMemory: pushQsMem31 } = createHarness({
          initialMemory: snapA,
          liveMemory: true,
          memoryHandler: (input) => {
            if (input.action === "searchChats") {
              searchCallCount31 += 1;
              if (searchCallCount31 === 1) {
                return {
                  kind: "chatSearch",
                  query: input.query,
                  hits: [
                    {
                      threadId: MAIN_THREAD,
                      threadTitle: "Side chat",
                      isMain: false,
                      archived: false,
                      messageId: "m-side-forgotten",
                      role: "assistant" as const,
                      excerpt: "Side chat forgotten excerpt",
                      updatedAt: ISO,
                    },
                  ],
                  hasMore: false,
                  nextCursor: null,
                };
              }
              return {
                kind: "chatSearch",
                query: input.query,
                hits: [],
                hasMore: false,
                nextCursor: null,
              };
            }
            if (input.action === "listLibraryFiles") {
              if (searchCallCount31 === 1) {
                return new Promise<PavraMemoryCommandResult>((resolve) => {
                  releaseFiles31 = resolve;
                });
              }
              return { kind: "libraryFiles", dir: "", entries: [], total: 0, truncated: false };
            }
            return { kind: "state", snapshot: snapA };
          },
        });
        function QsEpochProbe31() {
          const progress = useAtomValue(
            projectEnvironment.pavraMemoryAtom(makeSession().threadRef),
          );
          const epoch =
            progress._tag === "Success" && progress.value
              ? (progress.value.searchInvalidationEpoch ?? 0)
              : -1;
          return <output data-testid="r31-qs-epoch">{epoch}</output>;
        }
        await using _qsScreen31 = await render(
          <RegistryContext value={qsReg31}>
            <ToastProvider>
              <QsEpochProbe31 />
              <AssistantQuickSearchDialog
                session={makeSession({ museSupported: true, memorySupported: true })}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                onClose={() => {}}
              />
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("searchbox").fill("side");
        await vi.waitFor(() => {
          expect(releaseFiles31).toBeTypeOf("function");
        });
        pushQsMem31(snapSideForgot);
        await expect.element(page.getByTestId("r31-qs-epoch")).toHaveTextContent("1");
        releaseFiles31({ kind: "libraryFiles", dir: "", entries: [], total: 0, truncated: false });
        await vi.waitFor(() => {
          expect(searchCallCount31).toBeGreaterThanOrEqual(2);
        });
        await expect.element(page.getByText(/Side chat forgotten excerpt/)).not.toBeInTheDocument();
      }

      // (b) Identity: back-to-back synchronous pushId31(B); pushId31(C); without awaiting B render
      {
        let resolveIdSave31!: (res: PavraMemoryCommandResult) => void;
        const { registry: idReg31, pushMemory: pushId31 } = createHarness({
          initialMemory: snapA,
          liveMemory: true,
          memoryHandler: (input) => {
            if (input.action === "listIdentityFiles") {
              return {
                kind: "identityFiles",
                files: [
                  {
                    fileName: "MEMORY.md" as const,
                    exists: true,
                    charCount: 16,
                    lineCount: 1,
                    updatedAt: ISO,
                  },
                ],
              };
            }
            if (input.action === "readIdentityFile" && input.fileName === "MEMORY.md") {
              return {
                kind: "identityFile",
                file: {
                  fileName: "MEMORY.md",
                  content: "- Rev A baseline",
                  revision: revA,
                  exists: true,
                  lineCount: 1,
                  charCount: 16,
                  updatedAt: ISO,
                },
              };
            }
            if (input.action === "saveIdentityFile") {
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveIdSave31 = resolve;
              });
            }
            return { kind: "state", snapshot: snapBatchedC };
          },
        });
        function IdRevProbe31() {
          const progress = useAtomValue(
            projectEnvironment.pavraMemoryAtom(makeSession().threadRef),
          );
          const rev = progress._tag === "Success" && progress.value ? progress.value.revision : "";
          return <output data-testid="r31-id-rev">{rev}</output>;
        }
        await using _idScreen31 = await render(
          <RegistryContext value={idReg31}>
            <ToastProvider>
              <IdRevProbe31 />
              <AssistantIdentityView
                session={makeSession({ museSupported: true, memorySupported: true })}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                displayName="Pavra"
                sideChatTitle={null}
                identityLabel="Identity"
                onEditIdentity={() => {}}
                onCloseDialog={() => {}}
              />
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("button", { name: /MEMORY/ }).click();
        await page.getByRole("textbox", { name: "MEMORY.md" }).fill("- Identity batched draft 31");
        await page.getByRole("button", { name: "Save" }).click();
        // Synchronous back-to-back B then C in one React batch!
        pushId31(snapBatchedB);
        pushId31(snapBatchedC);
        await expect.element(page.getByTestId("r31-id-rev")).toHaveTextContent(revC);
        resolveIdSave31({
          kind: "identityFileSaved",
          conflict: true,
          file: {
            fileName: "MEMORY.md",
            content: "- Batched intermediate B0",
            revision: revB,
            exists: true,
            lineCount: 1,
            charCount: 25,
            updatedAt: ISO,
          },
        });
        await expect.element(page.getByRole("button", { name: "Reload" })).toBeVisible();
        await page.getByRole("button", { name: "Reload" }).click();
        await expect
          .element(page.getByRole("textbox", { name: "MEMORY.md" }))
          .toHaveValue("- Latest batched C0");
      }

      // (c) Advanced Memory: back-to-back synchronous pushMem31(B); pushMem31(C); without awaiting B render
      {
        let resolveMemSave31!: (res: PavraMemoryCommandResult) => void;
        const { registry: memReg31, pushMemory: pushMem31 } = createHarness({
          initialMemory: snapA,
          liveMemory: true,
          memoryHandler: (input) => {
            if (input.action === "saveMemory") {
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveMemSave31 = resolve;
              });
            }
            return { kind: "state", snapshot: snapBatchedC };
          },
        });
        function MemRevProbe31() {
          const progress = useAtomValue(
            projectEnvironment.pavraMemoryAtom(makeSession().threadRef),
          );
          const rev = progress._tag === "Success" && progress.value ? progress.value.revision : "";
          return <output data-testid="r31-mem-rev">{rev}</output>;
        }
        await using _memScreen31 = await render(
          <RegistryContext value={memReg31}>
            <ToastProvider>
              <MemRevProbe31 />
              <AssistantMemoryPanel
                session={makeSession({ museSupported: true, memorySupported: true })}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                initialExpanded
              />
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("button", { name: /Advanced/i }).click();
        await page.getByRole("button", { name: "Edit memory notes" }).click();
        await page.getByRole("textbox").fill("- Advanced batched draft 31");
        await page.getByRole("button", { name: "Save" }).click();
        // Synchronous back-to-back B then C in one React batch!
        pushMem31(snapBatchedB);
        pushMem31(snapBatchedC);
        await expect.element(page.getByTestId("r31-mem-rev")).toHaveTextContent(revC);
        resolveMemSave31({ kind: "save", conflict: true, snapshot: snapBatchedB });
        await expect.element(page.getByRole("button", { name: "Reload latest" })).toBeVisible();
        await page.getByRole("button", { name: "Reload latest" }).click();
        await expect.element(page.getByRole("textbox")).toHaveValue("- Latest batched C0");
      }

      // (d) Genuine server rollback conflict B' (new activeVersionId) after batched B -> C
      //     reloads B' instead of misclassifying it as obsolete behind C!
      {
        const verB = "00000000-0000-4000-8000-0000000000b1";
        const verC = "00000000-0000-4000-8000-0000000000c1";
        const verRollbackBPrime = "00000000-0000-4000-8000-0000000000d1";
        const snapCWithHistory: PavraMemorySnapshot = {
          ...snapBatchedC,
          activeVersionId: verC,
          versions: [
            {
              versionId: verC,
              revision: revC,
              createdAt: ISO,
              actor: "user",
              summary: "Edit C",
              lineCount: 1,
              charCount: 19,
            },
            {
              versionId: verB,
              revision: revB,
              createdAt: ISO,
              actor: "user",
              summary: "Edit B",
              lineCount: 1,
              charCount: 25,
            },
          ],
        };
        const snapRollbackBPrime: PavraMemorySnapshot = {
          ...snapBatchedB,
          content: "- Genuine rollback B prime",
          activeVersionId: verRollbackBPrime,
          versions: [
            {
              versionId: verRollbackBPrime,
              revision: revB,
              createdAt: "2026-12-27T12:05:00.000Z",
              actor: "rollback",
              summary: "Rollback to B",
              lineCount: 1,
              charCount: 26,
            },
            ...snapCWithHistory.versions,
          ],
        };
        let resolveRollbackSave!: (res: PavraMemoryCommandResult) => void;
        const { registry: rbReg, pushMemory: pushRb } = createHarness({
          initialMemory: snapA,
          liveMemory: true,
          memoryHandler: (input) => {
            if (input.action === "saveMemory") {
              return new Promise<PavraMemoryCommandResult>((resolve) => {
                resolveRollbackSave = resolve;
              });
            }
            return { kind: "state", snapshot: snapRollbackBPrime };
          },
        });
        function RbRevProbe() {
          const progress = useAtomValue(
            projectEnvironment.pavraMemoryAtom(makeSession().threadRef),
          );
          const rev = progress._tag === "Success" && progress.value ? progress.value.revision : "";
          return <output data-testid="r32-rb-rev">{rev}</output>;
        }
        await using _rbScreen = await render(
          <RegistryContext value={rbReg}>
            <ToastProvider>
              <RbRevProbe />
              <AssistantMemoryPanel
                session={makeSession({ museSupported: true, memorySupported: true })}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                initialExpanded
              />
            </ToastProvider>
          </RegistryContext>,
        );
        await page.getByRole("button", { name: /Advanced/i }).click();
        await page.getByRole("button", { name: "Edit memory notes" }).click();
        await page.getByRole("textbox").fill("- Draft before rollback");
        await page.getByRole("button", { name: "Save" }).click();
        pushRb({ ...snapBatchedB, activeVersionId: verB });
        pushRb(snapCWithHistory);
        await expect.element(page.getByTestId("r32-rb-rev")).toHaveTextContent(revC);
        resolveRollbackSave({ kind: "save", conflict: true, snapshot: snapRollbackBPrime });
        await expect.element(page.getByRole("button", { name: "Reload latest" })).toBeVisible();
        await page.getByRole("button", { name: "Reload latest" }).click();
        await expect.element(page.getByRole("textbox")).toHaveValue("- Genuine rollback B prime");
      }
    }
  });
});
