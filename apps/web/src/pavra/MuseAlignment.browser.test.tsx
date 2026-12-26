import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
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
import type {
  PavraJournal,
  PavraJournalChange,
  PavraSpacePage,
} from "@t3tools/contracts/pavraJournal";
import type {
  PavraMemoryCommandInput,
  PavraMemoryCommandResult,
  PavraMemorySnapshot,
} from "@t3tools/contracts/pavraMemory";
import type { PavraWorkspace, PavraWorkspaceChange } from "@t3tools/contracts/pavraWorkspace";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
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
import { AssistantActivityDialog } from "./AssistantActivity";
import { AssistantEditor } from "./AssistantDrawer";
import { AssistantGoals } from "./AssistantGoals";
import { AssistantJournalFeedPage } from "./AssistantJournal";
import { AssistantMemoryPanel } from "./AssistantMemoryPanel";
import { AssistantSpacePageBoundary } from "./AssistantSpacePage";

const ENV_ID = EnvironmentId.make("env-muse-align");
const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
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

function createHarness(options: {
  readonly memoryHandler?: (
    input: PavraMemoryCommandInput,
  ) => PavraMemoryCommandResult | Promise<PavraMemoryCommandResult>;
  readonly journalHandler?: (change: PavraJournalChange) => PavraJournal | Promise<PavraJournal>;
  readonly initialMemory?: PavraMemorySnapshot;
  readonly initialJournal?: PavraJournal;
  readonly initialSpacePage?: PavraSpacePage;
}) {
  const target = new PrimaryConnectionTarget({
    environmentId: ENV_ID,
    label: "Test Host",
    httpBaseUrl: "https://example.test",
    wsBaseUrl: "wss://example.test",
  });
  const serverConfig = {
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

  const threadRef = scopeThreadRef(ENV_ID, MAIN_THREAD);
  const memoryAtom = projectEnvironment.pavraMemoryAtom(threadRef);
  const journalAtom = projectEnvironment.pavraJournalAtom(threadRef);

  const rpcSession = {
    client: {
      [WS_METHODS.pavraMemoryCommand]: (cmd: PavraMemoryCommandInput) =>
        Effect.promise(async () => {
          return options.memoryHandler
            ? await options.memoryHandler(cmd)
            : ({
                kind: "state" as const,
                snapshot: options.initialMemory!,
              } satisfies PavraMemoryCommandResult);
        }),
      [WS_METHODS.pavraUpdateJournal]: (req: { readonly change: PavraJournalChange }) =>
        Effect.promise(async () => {
          return options.journalHandler
            ? await options.journalHandler(req.change)
            : options.initialJournal!;
        }),
      [WS_METHODS.pavraUpdateSpacePage]: () => Effect.succeed(options.initialSpacePage!),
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
      seed(projectEnvironment.pavraMemoryCommand.permissionAtom(ENV_ID), true),
      seed(projectEnvironment.pavraUpdateJournal.permissionAtom(ENV_ID), true),
      seed(projectEnvironment.pavraUpdateSpacePage.permissionAtom(ENV_ID), true),
      seed(projectEnvironment.pavraWorkOverview.permissionAtom(ENV_ID), false),
      seed(projectEnvironment.pavraTasksAtom(threadRef), AsyncResult.success([]), true),
      ...(options.initialMemory
        ? [seed(memoryAtom, AsyncResult.success(options.initialMemory), true)]
        : []),
      ...(options.initialJournal
        ? [seed(journalAtom, AsyncResult.success(options.initialJournal), true)]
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
  return { registry };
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
});
