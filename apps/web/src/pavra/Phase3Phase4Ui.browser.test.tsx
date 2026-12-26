import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { workspaceActions, type AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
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
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import type {
  PavraJournal,
  PavraJournalChange,
  PavraSpacePage,
} from "@t3tools/contracts/pavraJournal";
import type {
  PavraMemoryClaim,
  PavraMemoryCommandInput,
  PavraMemoryCommandResult,
  PavraMemorySnapshot,
} from "@t3tools/contracts/pavraMemory";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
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
import { useRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { ToastProvider } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { environmentCatalog } from "~/connection/catalog";
import { connectionAtomRuntime } from "~/connection/runtime";
import "~/index.css";
import { environmentPresentations } from "~/state/presentation";
import { projectEnvironment } from "~/state/projects";
import { environmentSession } from "~/state/session";
import { render } from "../../test/render";
import { AssistantSessionContext } from "./AssistantActions";
import { AssistantEditor } from "./AssistantDrawer";
import { AssistantGoalDetailDialog } from "./AssistantGoalDetail";
import { AssistantJournalFeedPage } from "./AssistantJournal";
import { AssistantMemoryPanel } from "./AssistantMemoryPanel";
import { AssistantSpacePageBoundary } from "./AssistantSpacePage";
import { FamilyShareActionContext } from "./FamilyShareExcerptDialog";
import { PersonalChatHeader } from "./PersonalChatHeader";

const ENV_ID = EnvironmentId.make("env-phase34");
const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
const SIDE_THREAD = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
const SPACE_ID = "22222222-2222-4222-8222-222222222222";
const EDITOR_THREAD = ThreadId.make("pavra-assistant-side-33333333-3333-4333-8333-333333333333");
const GOAL_EMPTY_ID = "44444444-4444-4444-8444-444444444444";
const GOAL_POPULATED_ID = "55555555-5555-4555-8555-555555555555";
const SUBGOAL_ID = "66666666-6666-4666-8666-666666666666";
const TASK_ID = "a".repeat(64);
const ISO = "2026-12-25T10:00:00.000Z";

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
    displayName: "Pavra",
    preferences: "",
    reactions: [],
    spaces: [{ id: SPACE_ID, title: "Trip Plan", projectId: null, updatedAt: ISO }],
    chats: [
      {
        threadId: SIDE_THREAD,
        title: "Long side chat title about winter travel",
        spaceId: SPACE_ID,
        archived: false,
        updatedAt: ISO,
      },
    ],
    goals: [],
    saved: [],
    ...overrides,
  };
}

function makeSession(overrides?: {
  readonly threadId?: ThreadId;
  readonly workspace?: PavraWorkspace;
  readonly openChat?: (id: ThreadId) => void;
  readonly proactiveSupported?: boolean;
  readonly memorySupported?: boolean;
}): AssistantSession {
  const workspace = overrides?.workspace ?? makeWorkspace();
  return {
    threadRef: { environmentId: ENV_ID, threadId: overrides?.threadId ?? MAIN_THREAD },
    workspace,
    journalSupported: true,
    tasksSupported: true,
    ...(overrides?.proactiveSupported !== undefined
      ? { proactiveSupported: overrides.proactiveSupported }
      : { proactiveSupported: true }),
    ...(overrides?.memorySupported !== undefined
      ? { memorySupported: overrides.memorySupported }
      : { memorySupported: true }),
    save: async () => true,
    openChat: overrides?.openChat ?? (() => {}),
    edit: () => {},
    openSpace: () => {},
    openSource: () => {},
    discuss: () => {},
    draft: () => {},
  };
}

function makeMemorySnapshot(overrides?: Partial<PavraMemorySnapshot>): PavraMemorySnapshot {
  const claims: PavraMemoryClaim[] = Array.from({ length: 18 }, (_, index) => ({
    claimId: `claim-${index + 1}`,
    kind: index === 0 ? "preference" : "fact",
    salience: "high",
    confidence: 0.9,
    speaker: "user",
    text: `Remembered user preference item ${index + 1}`,
    evidenceHandles: [
      {
        sourceKind: "message",
        threadId: MAIN_THREAD,
        messageId: `msg-${index + 1}`,
        observedAt: ISO,
      },
    ],
    status: "active",
    createdAt: ISO,
    updatedAt: ISO,
  }));
  return {
    bindingId: "binding-phase34",
    threadId: MAIN_THREAD,
    scope: "main",
    revision: "rev-1",
    paused: true,
    content: "# Memory\n- Prefers tea",
    activeVersionId: "v2",
    versions: [
      {
        versionId: "v2",
        revision: "rev-1",
        createdAt: ISO,
        actor: "dreaming",
        summary: "Consolidated preferences",
        lineCount: 12,
        charCount: 420,
      },
      {
        versionId: "v1",
        revision: "rev-0",
        createdAt: "2026-12-24T10:00:00.000Z",
        actor: "user",
        summary: "Initial memory note",
        lineCount: 4,
        charCount: 110,
      },
    ],
    claims,
    conflicts: [
      {
        conflictId: "conflict-1",
        createdAt: ISO,
        observedAt: ISO,
        reason: "contradiction",
        baseRevision: "rev-1",
        summary: "Drink preference conflict",
        sourceFingerprint: "fp-drink-1",
        currentText: "Prefers black coffee",
        candidateText: "Prefers green tea in mornings",
        evidenceHandles: [
          {
            sourceKind: "message",
            threadId: MAIN_THREAD,
            messageId: "msg-1",
            observedAt: ISO,
          },
        ],
      },
    ],
    dreaming: {
      running: false,
      lastRunAt: null,
      lastRunSummary: null,
    },
    retrieval: {
      activeMode: "lexical",
      healthStatus: "lexical",
      degradedToLexical: false,
      embedding: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
      rerank: { enabled: false, baseUrl: "", model: "", hasApiKey: false },
    },
    exclusionCount: 0,
    ...overrides,
  };
}

function makeRegistry(input: {
  readonly memorySnapshot?: PavraMemorySnapshot;
  readonly journal?: PavraJournal;
  readonly spacePage?: PavraSpacePage;
  readonly tasks?: readonly PavraTaskSummary[];
  readonly onMemoryCommand?: (
    cmd: PavraMemoryCommandInput,
  ) => PavraMemoryCommandResult | Promise<PavraMemoryCommandResult>;
  readonly onJournalUpdate?: (change: PavraJournalChange) => void;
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
    pavraHost: {
      role: "coordinator",
      id: "h".repeat(64),
      name: "Spark",
      taskProgress: true,
      sideChatTasks: true,
    },
  } as unknown as ServerConfig;

  const rpcSession = {
    client: {
      [WS_METHODS.pavraMemoryCommand]: (cmd: PavraMemoryCommandInput) =>
        Effect.promise(async () => {
          if (input.onMemoryCommand) return await input.onMemoryCommand(cmd);
          return {
            kind: "state" as const,
            snapshot: input.memorySnapshot ?? makeMemorySnapshot(),
          };
        }),
      [WS_METHODS.pavraUpdateJournal]: (req: { readonly change: PavraJournalChange }) =>
        Effect.sync(() => {
          input.onJournalUpdate?.(req.change);
          return input.journal!;
        }),
      [WS_METHODS.pavraUpdateSpacePage]: () => Effect.succeed(input.spacePage!),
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
  const threadRef = scopeThreadRef(ENV_ID, MAIN_THREAD);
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
      ...(input.memorySnapshot
        ? [
            seed(
              projectEnvironment.pavraMemoryAtom(threadRef),
              AsyncResult.success(input.memorySnapshot),
              true,
            ),
          ]
        : []),
      ...(input.journal
        ? [
            seed(
              projectEnvironment.pavraJournalAtom(threadRef),
              AsyncResult.success(input.journal),
              true,
            ),
          ]
        : []),
      ...(input.spacePage
        ? [
            seed(
              projectEnvironment.pavraSpacePageAtom(threadRef, SPACE_ID),
              AsyncResult.success(input.spacePage),
              true,
            ),
          ]
        : []),
      ...(input.tasks
        ? [
            seed(
              projectEnvironment.pavraTasksAtom(threadRef),
              AsyncResult.success(input.tasks),
              true,
            ),
          ]
        : []),
    ],
  });
  for (const atom of atoms) registry.mount(atom);
  return {
    registry,
    [Symbol.dispose]() {
      registry.dispose();
    },
  };
}

describe("Pavra Phase 3 & Phase 4 Web UI checks (Opus Round 1)", () => {
  it("AssistantMemoryPanel: Paused state badge, focusToken expand, conflict actions, claim pagination, provenance localization, forget sweep, rollback, collapsed Advanced & Retrieval autoComplete", async () => {
    await page.viewport(960, 900);
    const snapshot = makeMemorySnapshot();
    const commands: PavraMemoryCommandInput[] = [];
    using env = makeRegistry({
      memorySnapshot: snapshot,
      onMemoryCommand: (cmd) => {
        commands.push(cmd);
        if (cmd.action === "planForget") {
          return {
            kind: "forgetPlan",
            plan: {
              planId: "plan-1",
              createdAt: ISO,
              expiresAt: ISO,
              targets: [
                {
                  targetId: "t1",
                  locationKind: "claim",
                  label: "Learned memory",
                  excerpt: "Remembered user preference item 1",
                  contentHash: "h".repeat(64),
                },
              ],
            },
          };
        }
        if (cmd.action === "executeForget") {
          return {
            kind: "forgetReceipt",
            receipt: {
              planId: cmd.planId,
              executedAt: ISO,
              removedMemoryLines: 0,
              removedClaims: 1,
              removedPrivateNotes: 0,
              removedHomeNotes: 0,
              removedSharedSummaries: 0,
              removedConflicts: 0,
              exclusionsRecorded: 1,
              providerRetentionNotice: true,
            },
            snapshot,
          };
        }
        if (cmd.action === "rollback") {
          return { kind: "rollback", conflict: false, restoredVersionId: cmd.versionId, snapshot };
        }
        if (cmd.action === "testRetrievalAdapter") {
          return {
            kind: "retrievalTest",
            result: {
              embedding: { ok: true, latencyMs: 14, message: "OK" },
            },
          };
        }
        return { kind: "state", snapshot };
      },
    });
    const session = makeSession();

    await using screen = await render(
      <ToastProvider>
        <RegistryContext.Provider value={env.registry}>
          <div className="max-w-2xl p-4">
            <AssistantMemoryPanel
              session={session}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded={false}
              focusToken={0}
            />
          </div>
        </RegistryContext.Provider>
      </ToastProvider>,
    );

    // Paused header badge uses explicit state copy ("Paused"), not action label ("Pause memory").
    await expect.element(page.getByText("Paused", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Start clean chat session")).not.toBeInTheDocument();

    // Incrementing focusToken expands an already-mounted panel reliably.
    await screen.rerender(
      <ToastProvider>
        <RegistryContext.Provider value={env.registry}>
          <div className="max-w-2xl p-4">
            <AssistantMemoryPanel
              session={session}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              initialExpanded={false}
              focusToken={1}
            />
          </div>
        </RegistryContext.Provider>
      </ToastProvider>,
    );
    await expect
      .element(page.getByRole("button", { name: "Start clean chat session" }))
      .toBeVisible();

    // Dreaming conflict resolution actions dispatch exact command.
    await page.getByRole("button", { name: "Accept proposed" }).click();
    expect(commands.at(-1)).toMatchObject({
      action: "resolveConflict",
      conflictId: "conflict-1",
      decision: "accept_candidate",
    });

    // Claims pagination shows 16 initially and reveals remaining items on "Show more".
    await expect
      .element(page.getByText("Remembered user preference item 17"))
      .not.toBeInTheDocument();
    await page.getByRole("button", { name: "Show more" }).click();
    await expect.element(page.getByText("Remembered user preference item 17")).toBeVisible();

    // Provenance dialog translates sourceKind ("Chat message", never raw "message").
    await page.getByRole("button", { name: "Why remembered" }).first().click();
    await expect.element(page.getByText(/Chat message/)).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).first().click();

    // Forget preview and confirm executes sweep.
    await page.getByRole("button", { name: "Forget" }).first().click();
    await expect.element(page.getByText("Forget preview")).toBeVisible();
    await page.getByRole("button", { name: /Forget selected copies/ }).click();
    expect(commands.some((c) => c.action === "executeForget")).toBe(true);

    // Version history uses localized units ("12 lines · 420 chars") and rollback dispatches cleanly.
    await page.getByRole("button", { name: /Version history/ }).click();
    await expect.element(page.getByText("12 lines · 420 chars")).toBeVisible();
    await page.getByRole("button", { name: "Restore" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Restore" }).click();
    expect(commands.some((c) => c.action === "rollback" && c.versionId === "v1")).toBe(true);
    await expect.element(page.getByText("Memory restored")).toBeVisible();

    // Raw memory notes editor is tucked inside collapsed Advanced section.
    await expect
      .element(page.getByRole("button", { name: "Edit memory notes" }))
      .not.toBeInTheDocument();
    await page.getByRole("button", { name: "Advanced" }).click();
    await expect.element(page.getByRole("button", { name: "Edit memory notes" })).toBeVisible();

    // Retrieval settings collapsed by default; API key inputs set autoComplete="new-password" and Test works.
    await page.getByRole("button", { name: /Retrieval settings/ }).click();
    const apiInputs = screen.container.querySelectorAll<HTMLInputElement>('input[type="password"]');
    expect(apiInputs.length).toBe(2);
    for (const input of apiInputs) {
      expect(input.getAttribute("autocomplete")).toBe("new-password");
    }
    await page.getByRole("button", { name: "Test connection" }).click();
    expect(commands.some((c) => c.action === "testRetrievalAdapter")).toBe(true);
    await expect.element(page.getByText(/Connected/)).toBeVisible();
  });

  it("PersonalChatHeader: zero overflow on 375px narrow screen with side chat + family share + find, and triggers find on desktop", async () => {
    const onFind = vi.fn();
    const session = makeSession({ threadId: SIDE_THREAD });
    const actions = workspaceActions(
      SIDE_THREAD,
      session.workspace,
      () => {},
      () => {},
      session.save,
      session.edit,
    );

    function Harness() {
      const menuRef = useRef<HTMLButtonElement | null>(null);
      return (
        <AssistantSessionContext.Provider value={session}>
          <FamilyShareActionContext.Provider value={() => {}}>
            <header className="flex w-full items-center bg-background px-3 py-2">
              <PersonalChatHeader
                actions={actions}
                activeThreadRef={session.threadRef}
                activeThreadTitle="Winter travel"
                rightPanelOpen={false}
                actionMenuButtonRef={menuRef}
                onOpenActionMenu={() => {}}
                onHeaderContextMenu={() => {}}
                onFindInThread={onFind}
              />
            </header>
          </FamilyShareActionContext.Provider>
        </AssistantSessionContext.Provider>
      );
    }

    await page.viewport(375, 812);
    await using screen = await render(<Harness />);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(375);

    const navBtn = screen.container.querySelector<HTMLElement>("[data-pavra-nav-toggle]")!;
    const centerBtn = screen.container.querySelector<HTMLElement>(
      "[data-pavra-personal-header] > div:nth-child(2) button",
    )!;
    const moreBtn = screen.container.querySelector<HTMLElement>(
      "[data-pavra-personal-header] > div:nth-child(3) button[aria-haspopup='menu']",
    )!;
    expect(navBtn.getBoundingClientRect().right).toBeLessThanOrEqual(
      centerBtn.getBoundingClientRect().left + 2,
    );
    expect(centerBtn.getBoundingClientRect().right).toBeLessThanOrEqual(
      moreBtn.getBoundingClientRect().left + 2,
    );

    // On desktop viewport (>= 640px), Find button is visible and calls onFindInThread.
    await page.viewport(960, 812);
    await page.getByRole("button", { name: "Find in thread" }).click();
    expect(onFind).toHaveBeenCalledTimes(1);
  });

  it("AssistantSpacePage: section Edit respects existing unsaved draft with Append / Replace / Cancel guard", async () => {
    await page.viewport(960, 900);
    const spacePage: PavraSpacePage = {
      spaceId: SPACE_ID,
      revision: "page-rev-1",
      editorThreadId: EDITOR_THREAD,
      editorArchived: false,
      proposal: null,
      versions: [
        {
          version: 1,
          updatedAt: ISO,
          restoredFrom: null,
          content: "# Packing List\n- [ ] Passport\n\n# Hotels\n- Kyoto Ryokan",
        },
      ],
    };
    const opened: ThreadId[] = [];
    const session = makeSession({ openChat: (id) => opened.push(id) });
    const editorRef = scopeThreadRef(ENV_ID, EDITOR_THREAD);
    useComposerDraftStore.getState().setPrompt(editorRef, "Keep my existing notes");

    using env = makeRegistry({ spacePage });
    await using _screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <div className="max-w-2xl p-4">
          <AssistantSpacePageBoundary
            session={session}
            space={session.workspace.spaces[0]!}
            viewingPage
            onOpenPage={() => {}}
            onClosePage={() => {}}
            overviewBeforeCard={null}
            overviewAfterCard={null}
          />
        </div>
      </RegistryContext.Provider>,
    );

    await page.getByRole("button", { name: "Edit section: Packing List" }).click();
    await expect.element(page.getByText("Existing draft in Space chat")).toBeVisible();
    await page.getByRole("button", { name: "Append to draft" }).click();

    const appended =
      useComposerDraftStore.getState().draftsByThreadKey[`${ENV_ID}:${EDITOR_THREAD}`]?.prompt ??
      "";
    expect(appended).toContain("Keep my existing notes");
    expect(appended).toContain("Packing List");
    expect(opened).toEqual([EDITOR_THREAD]);

    // Replace draft overwrites only when explicitly chosen.
    await page.getByRole("button", { name: "Edit section: Hotels" }).click();
    await page.getByRole("button", { name: "Replace draft" }).click();
    const replaced =
      useComposerDraftStore.getState().draftsByThreadKey[`${ENV_ID}:${EDITOR_THREAD}`]?.prompt ??
      "";
    expect(replaced).not.toContain("Keep my existing notes");
    expect(replaced).toContain("Hotels");

    // Clean up store state
    useComposerDraftStore.getState().setPrompt(editorRef, "");
  });

  it("AssistantGoalDetail & Goal Starters: collapses empty summary into 1 quiet line, omits @ prefix, and never overwrites user edits", async () => {
    await page.viewport(960, 900);
    const workspace = makeWorkspace({
      goals: [
        {
          id: GOAL_EMPTY_ID,
          title: "Quiet new goal",
          detail: "",
          spaceId: null,
          completed: false,
          source: null,
          updatedAt: ISO,
        },
        {
          id: GOAL_POPULATED_ID,
          title: "Release 2.14",
          detail: "Ship Memory and Proactive",
          spaceId: null,
          completed: false,
          source: null,
          updatedAt: ISO,
        },
        {
          id: SUBGOAL_ID,
          parentId: GOAL_POPULATED_ID,
          title: "Verify Android",
          detail: "",
          spaceId: null,
          completed: true,
          source: null,
          updatedAt: ISO,
        },
      ],
      activity: {
        threadId: MAIN_THREAD,
        proposals: [],
        events: [],
        links: [{ goalId: GOAL_POPULATED_ID, taskId: TASK_ID, title: "Build APK" }],
      },
      tracking: {
        threadId: MAIN_THREAD,
        watches: [],
        checks: [],
      },
    });
    const tasks: PavraTaskSummary[] = [
      {
        id: TASK_ID,
        machineId: "m".repeat(64),
        machineName: "Mac",
        workerName: "apk-builder",
        title: "Build APK",
        status: "completed",
        updatedAt: ISO,
        unreachable: false,
      },
    ];
    const session = makeSession({ workspace });

    // Empty goal collapses into a single quiet line.
    {
      using env = makeRegistry({ tasks: [] });
      await using _screen = await render(
        <RegistryContext.Provider value={env.registry}>
          <AssistantGoalDetailDialog
            session={session}
            goalId={GOAL_EMPTY_ID}
            timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
            onClose={() => {}}
          />
        </RegistryContext.Provider>,
      );
      await expect.element(page.getByText("No progress updates yet")).toBeVisible();
    }

    // Populated goal renders clean summary without raw "@" worker prefix.
    {
      using env = makeRegistry({ tasks });
      await using _screen = await render(
        <RegistryContext.Provider value={env.registry}>
          <AssistantGoalDetailDialog
            session={session}
            goalId={GOAL_POPULATED_ID}
            timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
            onClose={() => {}}
          />
        </RegistryContext.Provider>,
      );
      await expect.element(page.getByText("1 / 1 (100%)")).toBeVisible();
      await expect.element(page.getByText("apk-builder · Build APK")).toBeVisible();
      await expect.element(page.getByText(/@apk-builder/)).not.toBeInTheDocument();
    }

    // Goal Starters prefill empty draft, swap untouched template, and NEVER overwrite user-typed title.
    {
      await using _screen = await render(
        <AssistantEditor session={session} editor={{ type: "goal" }} onClose={() => {}} />,
      );
      const nameInput = page.getByLabelText("Name");
      await page.getByRole("button", { name: "Health" }).click();
      await expect.element(nameInput).toHaveValue("Build a steady health routine");

      // Switching category while untouched updates cleanly.
      await page.getByRole("button", { name: "Career" }).click();
      await expect.element(nameInput).toHaveValue("Advance a key work milestone");

      // Typing custom text protects it from being overwritten by another starter chip.
      await nameInput.fill("My custom marathon plan");
      await page.getByRole("button", { name: "Finance" }).click();
      await expect.element(nameInput).toHaveValue("My custom marathon plan");
      await page.getByRole("button", { name: "Something else" }).click();
      await expect.element(nameInput).toHaveValue("My custom marathon plan");
    }
  });

  it("AssistantJournal: shows Feed instructions copy, dispatches Generate fresh brief, and surfaces paused/cooldown/auto_briefs_off statuses", async () => {
    await page.viewport(960, 900);
    const changes: PavraJournalChange[] = [];
    const baseJournal: PavraJournal = {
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
      feed: [],
      ideas: [],
      shared: [],
      topics: [],
      reminders: [],
      feedBrief: {
        text: "Focus on local AI notes",
        updatedAt: ISO,
        generating: false,
        lastGeneratedAt: ISO,
        lastResult: "paused",
      },
    };
    const session = makeSession();

    const cases: Array<{
      readonly result: NonNullable<NonNullable<PavraJournal["feedBrief"]>["lastResult"]>;
      readonly expectedText: string;
    }> = [
      { result: "paused", expectedText: "Skipped because memory is paused" },
      { result: "cooldown", expectedText: "Please wait a moment before generating again" },
      { result: "auto_briefs_off", expectedText: "Automatic briefs are turned off" },
    ];

    for (const testCase of cases) {
      const journal: PavraJournal = {
        ...baseJournal,
        feedBrief: {
          ...baseJournal.feedBrief!,
          lastResult: testCase.result,
        },
      };
      using env = makeRegistry({
        journal,
        onJournalUpdate: (change) => changes.push(change),
      });
      await using _screen = await render(
        <RegistryContext.Provider value={env.registry}>
          <AssistantJournalFeedPage
            session={session}
            tab="feed"
            timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
            tasks={[]}
            initialPrefsOpen={testCase.result === "paused"}
            renderSaved={() => null}
          />
        </RegistryContext.Provider>,
      );

      await expect.element(page.getByText(testCase.expectedText)).toBeVisible();
      if (testCase.result === "paused") {
        // Preferences uses "Feed instructions" (not "Feed brief") with neutral placeholder.
        await expect.element(page.getByText("Feed instructions")).toBeVisible();
        await expect
          .element(
            page.getByPlaceholder("Topics to watch, preferred tone, and anything to leave out."),
          )
          .toBeVisible();
        await page.getByRole("button", { name: "Generate fresh brief" }).click();
        expect(changes).toContainEqual({ action: "regenerateFeed" });
      }
    }
  });
});
