import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AssistantSession, WorkDraft } from "@t3tools/client-runtime/pavra/workspace";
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
import type { PavraJournal, PavraJournalChange } from "@t3tools/contracts/pavraJournal";
import type {
  PavraRoutine,
  PavraRoutineChange,
  PavraRoutinesSnapshot,
} from "@t3tools/contracts/pavraRoutines";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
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
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { render } from "../../test/render";
import { AssistantActivityDialog } from "./AssistantActivity";
import { AssistantGoalDetailDialog } from "./AssistantGoalDetail";
import {
  createWorkComposeForm,
  validateWorkComposeForm,
  type PavraWorkMachine,
  type WorkComposeForm,
} from "./AssistantRoutineModel";
import { RoutineComposeStepView } from "./AssistantRoutineViews";

const ENV_ID = EnvironmentId.make("env-phase2a");
const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
const GOAL_ID = "11111111-1111-4111-8111-111111111111";
const ROUTINE_ID = "22222222-2222-4222-8222-222222222222";
const MACHINE_LOCAL = "a".repeat(64);
const ISO = "2026-12-26T09:00:00.000Z";
const FUTURE_ISO = "2026-12-27T09:00:00.000Z";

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
    revision: 3,
    mainThreadId: MAIN_THREAD,
    goalTracking: true,
    displayName: "Pavra",
    preferences: "",
    reactions: [],
    spaces: [],
    chats: [],
    saved: [],
    goals: [
      {
        id: GOAL_ID,
        title: "Keep Spark healthy",
        detail: "Monitor disk and services daily",
        spaceId: null,
        completed: false,
        source: null,
        updatedAt: ISO,
      },
    ],
    activity: {
      threadId: MAIN_THREAD,
      links: [],
      proposals: [],
      events: [],
    },
    tracking: {
      threadId: MAIN_THREAD,
      watches: [],
      checks: [],
    },
  };
}

function makeRoutine(overrides?: Partial<PavraRoutine>): PavraRoutine {
  return {
    id: ROUTINE_ID,
    machineId: MACHINE_LOCAL,
    machineName: "Spark",
    text: "Check Spark disk and container health",
    schedule: {
      startAt: FUTURE_ISO,
      timeZone: "Asia/Shanghai",
      repeat: "daily",
    },
    goalId: GOAL_ID,
    reportMode: "failures_only",
    autonomy: "auto",
    nextAt: FUTURE_ISO,
    paused: false,
    runs: [{ at: ISO, taskId: "d".repeat(64), outcome: "submitted" }],
    ...overrides,
  };
}

function makeJournal(): PavraJournal {
  return {
    threadId: MAIN_THREAD,
    revision: "a".repeat(64),
    preferences: {
      autoNotes: true,
      autoBriefs: true,
      importantReminders: true,
      quietFrom: 1380,
      quietUntil: 480,
    },
    notes: [],
    shared: [],
    feed: [],
    ideas: [],
    reminders: [],
    topics: [],
    proactiveBudget: {
      dailyEditionsUsed: 1,
      dailyEditionsMax: 2,
      urgentEditionsMax: 1,
      quietHoursLabel: "23:00-08:00",
      lastEditionAt: ISO,
      heartbeatStatus: "actionable",
      heartbeatLastRunAt: ISO,
      heartbeatNextRunAt: FUTURE_ISO,
      heartbeatIntervalMinutes: 30,
      heartbeatChecklistCount: 3,
      heartbeatLastSummary: "1 worker waiting for approval on Spark",
      outreachLastAt: ISO,
      outreachLastDecision: "delivered",
      recentOutreachChanges: [
        { at: ISO, summary: "Delivered urgent check-in: worker waiting" },
        { at: ISO, summary: "Delivered urgent check-in: worker waiting" },
      ],
    },
  };
}

function makeRegistry(input: {
  readonly routines?: PavraRoutinesSnapshot;
  readonly journal?: PavraJournal;
  readonly permissions?: readonly AuthEnvironmentScope[];
  readonly hostRole?: "coordinator" | "member";
  readonly onRoutineUpdate?: (change: PavraRoutineChange) => void;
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
    pavraProactiveOutreach: true,
    pavraMuse: true,
    pavraHost: {
      role: input.hostRole ?? "coordinator",
      id: MACHINE_LOCAL,
      name: "Spark",
      taskProgress: true,
      sideChatTasks: true,
      routines: true,
    },
    ...(input.hostRole === "member"
      ? {
          pavraMachine: {
            role: "member",
            id: MACHINE_LOCAL,
            name: "Member Mac",
            supervisorThreadId: ThreadId.make("pavra-supervisor-member"),
          },
        }
      : {}),
  } as unknown as ServerConfig;

  const rpcSession = {
    client: {
      [WS_METHODS.pavraUpdateRoutine]: (req: { readonly change: PavraRoutineChange }) =>
        Effect.sync(() => {
          input.onRoutineUpdate?.(req.change);
          return (
            input.routines ?? {
              threadId: MAIN_THREAD,
              revision: 2,
              items: [],
              proposals: [],
            }
          );
        }),
      [WS_METHODS.pavraUpdateJournal]: (req: { readonly change: PavraJournalChange }) =>
        Effect.sync(() => {
          input.onJournalUpdate?.(req.change);
          return input.journal ?? makeJournal();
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
    permissions: input.permissions ?? FULL_SCOPES,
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
      seed(serverEnvironment.configValueAtom(ENV_ID), serverConfig, true),
      seed(environmentPresentations.presentationsAtom, presentations),
      seed(projectEnvironment.pavraTasksAtom(threadRef), AsyncResult.success([]), true),
      ...(input.routines
        ? [
            seed(
              projectEnvironment.pavraRoutinesAtom(threadRef),
              AsyncResult.success(input.routines),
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
    ],
  });
}

describe("Phase 2A Web UI: Goal Detail linked routines and Activity Proactive Outreach / Heartbeat controls", () => {
  it("renders linked routines in Goal Detail with reportMode/autonomy badges and fires Run now, Pause, and + Add recurring task", async () => {
    const routineChanges: PavraRoutineChange[] = [];
    const openedDrafts: Array<WorkDraft | undefined> = [];
    const onClose = vi.fn();
    const routines: PavraRoutinesSnapshot = {
      threadId: MAIN_THREAD,
      revision: 1,
      items: [makeRoutine()],
      proposals: [],
    };
    const registry = makeRegistry({
      routines,
      onRoutineUpdate: (change) => routineChanges.push(change),
    });
    const session: AssistantSession = {
      threadRef: scopeThreadRef(ENV_ID, MAIN_THREAD),
      workspace: makeWorkspace(),
      tasksSupported: true,
      routinesSupported: true,
      journalSupported: true,
      proactiveSupported: true,
      proactiveOutreachSupported: true,
      museSupported: true,
      openWork: (draft) => openedDrafts.push(draft),
      save: async () => true,
      edit: () => {},
      openSpace: () => {},
      openChat: () => {},
      openSource: () => {},
      discuss: () => {},
      draft: () => {},
    };

    const screen = await render(
      <RegistryContext value={registry}>
        <ToastProvider>
          <AssistantGoalDetailDialog
            session={session}
            goalId={GOAL_ID}
            timestampFormat="24-hour"
            onClose={onClose}
          />
        </ToastProvider>
      </RegistryContext>,
    );

    await expect.element(page.getByText("Recurring tasks")).toBeVisible();
    await expect.element(page.getByText("Check Spark disk and container health")).toBeVisible();
    await expect.element(page.getByText("Failures only")).toBeVisible();
    await expect.element(page.getByText("Auto", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Run now" }).click();
    expect(routineChanges).toContainEqual({ action: "runNow", id: ROUTINE_ID });

    await page.getByRole("button", { name: "Pause work" }).click();
    expect(routineChanges).toContainEqual({ action: "pause", id: ROUTINE_ID });

    await page.getByRole("button", { name: "Add recurring task" }).click();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(openedDrafts).toContainEqual({ text: "", repeat: "daily", goalId: GOAL_ID });

    await screen.unmount();
  });

  it("renders Proactive outreach & Heartbeat status card in Main Chat Activity dialog and triggers Check heartbeat now", async () => {
    const journalChanges: PavraJournalChange[] = [];
    const journal = makeJournal();
    const registry = makeRegistry({
      journal,
      routines: { threadId: MAIN_THREAD, revision: 1, items: [], proposals: [] },
      onJournalUpdate: (change) => journalChanges.push(change),
    });
    const session: AssistantSession = {
      threadRef: scopeThreadRef(ENV_ID, MAIN_THREAD),
      workspace: makeWorkspace(),
      tasksSupported: true,
      routinesSupported: true,
      journalSupported: true,
      proactiveSupported: true,
      proactiveOutreachSupported: true,
      museSupported: true,
      openWork: () => {},
      save: async () => true,
      edit: () => {},
      openSpace: () => {},
      openChat: () => {},
      openSource: () => {},
      discuss: () => {},
      draft: () => {},
    };

    const screen = await render(
      <RegistryContext value={registry}>
        <ToastProvider>
          <AssistantActivityDialog
            session={session}
            tasksSupported
            timestampFormat="24-hour"
            editIdentity={() => {}}
            onClose={() => {}}
          />
        </ToastProvider>
      </RegistryContext>,
    );

    try {
      await expect.element(page.getByText("Proactive outreach & Heartbeat")).toBeVisible();
      await expect.element(page.getByText("Actionable")).toBeVisible();
      await expect.element(page.getByText("1 / 2")).toBeVisible();
      await expect.element(page.getByText("23:00-08:00")).toBeVisible();
      await expect.element(page.getByText("1 worker waiting for approval on Spark")).toBeVisible();
      const outreachEntries = page.getByText("Delivered urgent check-in: worker waiting");
      await expect.element(outreachEntries.first()).toBeVisible();
      expect(outreachEntries.elements()).toHaveLength(2);

      await page.getByRole("button", { name: "Check heartbeat now" }).click();
      expect(journalChanges).toContainEqual({ action: "checkHeartbeatNow" });
      await expect.element(page.getByText("Heartbeat checked")).toBeVisible();
    } finally {
      await screen.unmount();
    }
  });

  it("hides Check heartbeat now in read-only sessions and hides proactive outreach card on member hosts", async () => {
    const journalChanges: PavraJournalChange[] = [];
    const journal = makeJournal();
    const readOnlyRegistry = makeRegistry({
      journal,
      routines: { threadId: MAIN_THREAD, revision: 1, items: [], proposals: [] },
      permissions: [AuthAccessReadScope, AuthOrchestrationReadScope],
      onJournalUpdate: (change) => journalChanges.push(change),
    });
    const session: AssistantSession = {
      threadRef: scopeThreadRef(ENV_ID, MAIN_THREAD),
      workspace: makeWorkspace(),
      tasksSupported: true,
      routinesSupported: true,
      journalSupported: true,
      proactiveSupported: true,
      proactiveOutreachSupported: true,
      museSupported: true,
      openWork: () => {},
      save: async () => true,
      edit: () => {},
      openSpace: () => {},
      openChat: () => {},
      openSource: () => {},
      discuss: () => {},
      draft: () => {},
    };

    const readOnlyScreen = await render(
      <RegistryContext value={readOnlyRegistry}>
        <ToastProvider>
          <AssistantActivityDialog
            session={session}
            tasksSupported
            timestampFormat="24-hour"
            editIdentity={() => {}}
            onClose={() => {}}
          />
        </ToastProvider>
      </RegistryContext>,
    );

    try {
      await expect.element(page.getByText("Proactive outreach & Heartbeat")).toBeVisible();
      expect(page.getByRole("button", { name: "Check heartbeat now" }).elements()).toHaveLength(0);
      expect(journalChanges).toEqual([]);
    } finally {
      await readOnlyScreen.unmount();
    }

    const memberRegistry = makeRegistry({
      journal,
      routines: { threadId: MAIN_THREAD, revision: 1, items: [], proposals: [] },
      hostRole: "member",
      onJournalUpdate: (change) => journalChanges.push(change),
    });
    const memberScreen = await render(
      <RegistryContext value={memberRegistry}>
        <ToastProvider>
          <AssistantActivityDialog
            session={session}
            tasksSupported
            timestampFormat="24-hour"
            editIdentity={() => {}}
            onClose={() => {}}
          />
        </ToastProvider>
      </RegistryContext>,
    );

    try {
      expect(page.getByText("Proactive outreach & Heartbeat").elements()).toHaveLength(0);
      expect(page.getByRole("button", { name: "Check heartbeat now" }).elements()).toHaveLength(0);
    } finally {
      await memberScreen.unmount();
    }
  });

  it("allows selecting local coordinator machine, reportMode, and linked goal in RoutineComposeStepView", async () => {
    const workspace = makeWorkspace();
    const machines: readonly PavraWorkMachine[] = [
      { id: MACHINE_LOCAL, name: "Spark", state: "local", lastContactAt: ISO },
    ];
    let latestForm: WorkComposeForm = createWorkComposeForm(Date.parse(ISO), null, {
      text: "Check local Spark health",
      machineId: MACHINE_LOCAL,
      repeat: "daily",
      goalId: GOAL_ID,
      reportMode: "notify_changes",
    });
    const onChange = vi.fn((next: WorkComposeForm) => {
      latestForm = next;
    });
    const validation = validateWorkComposeForm(latestForm, machines, {
      isEditing: false,
      archived: false,
      canDispatch: true,
      canUpdate: true,
      conflict: false,
      overviewReady: true,
      overviewError: false,
      hasSnapshot: true,
      itemsCount: 0,
      nowMs: Date.parse(ISO),
    });
    expect(validation.validMachine?.state).toBe("local");
    expect(validation.canProceed).toBe(true);

    const screen = await render(
      <RoutineComposeStepView
        form={latestForm}
        goals={workspace.goals}
        museSupported
        proactiveOutreachSupported
        isEditing={false}
        machines={machines}
        overviewLoading={false}
        overviewError={false}
        routinesError={false}
        archived={false}
        conflict={false}
        routineRemoved={false}
        validation={validation}
        busy={false}
        reloadToken={0}
        onChange={onChange}
        onChangeRepeat={() => {}}
        onRetryOverview={() => {}}
        onRetryRoutines={() => {}}
        onReloadRoutine={() => {}}
      />,
    );

    await expect.element(page.getByText("Spark")).toBeVisible();
    await expect.element(page.getByText("Updates in chat")).toBeVisible();
    await expect.element(page.getByText("Linked goal")).toBeVisible();
    await expect.element(page.getByText("Keep Spark healthy")).toBeVisible();

    await page.getByRole("button", { name: "Failures only" }).click();
    expect(onChange).toHaveBeenCalled();
    expect(latestForm.reportMode).toBe("failures_only");

    await screen.unmount();

    // P1-8: Older v2.18.1 host (proactiveOutreachSupported: false, museSupported: false) hides
    // reportMode selector, Linked goal picker, reportMode badge, and Run now!
    const legacyCompose = await render(
      <RoutineComposeStepView
        form={latestForm}
        goals={workspace.goals}
        museSupported={false}
        proactiveOutreachSupported={false}
        isEditing={false}
        machines={machines}
        overviewLoading={false}
        overviewError={false}
        routinesError={false}
        archived={false}
        conflict={false}
        routineRemoved={false}
        validation={validation}
        busy={false}
        reloadToken={0}
        onChange={onChange}
        onChangeRepeat={() => {}}
        onRetryOverview={() => {}}
        onRetryRoutines={() => {}}
        onReloadRoutine={() => {}}
      />,
    );
    await expect.element(page.getByText("Updates in chat")).not.toBeInTheDocument();
    await expect.element(page.getByText("Linked goal")).not.toBeInTheDocument();
    await legacyCompose.unmount();

    const legacyRoutines: PavraRoutinesSnapshot = {
      threadId: MAIN_THREAD,
      revision: 1,
      items: [makeRoutine()],
      proposals: [],
    };
    const legacyRegistry = makeRegistry({ routines: legacyRoutines });
    const legacySession: AssistantSession = {
      threadRef: scopeThreadRef(ENV_ID, MAIN_THREAD),
      workspace: makeWorkspace(),
      tasksSupported: true,
      routinesSupported: true,
      journalSupported: true,
      proactiveSupported: true,
      proactiveOutreachSupported: false,
      museSupported: false,
      openWork: () => {},
      save: async () => true,
      edit: () => {},
      openSpace: () => {},
      openChat: () => {},
      openSource: () => {},
      discuss: () => {},
      draft: () => {},
    };
    const legacyGoalDetail = await render(
      <RegistryContext value={legacyRegistry}>
        <ToastProvider>
          <AssistantGoalDetailDialog
            session={legacySession}
            goalId={GOAL_ID}
            timestampFormat="24-hour"
            onClose={() => {}}
          />
        </ToastProvider>
      </RegistryContext>,
    );
    await expect.element(page.getByText("Check Spark disk and container health")).toBeVisible();
    await expect.element(page.getByText("Failures only")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Run now" })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Add recurring task" }))
      .not.toBeInTheDocument();
    await legacyGoalDetail.unmount();
  });
});
