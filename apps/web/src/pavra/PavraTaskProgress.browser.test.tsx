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
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  PAVRA_ASSISTANT_THREAD_PREFIX,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  type PavraMachineNotesRequest,
  type PavraMachineNotesSnapshot,
  type PavraTaskDetails,
  type PavraTaskRespondInput,
  type PavraTaskSummary,
  type PavraWorkOverview,
} from "@t3tools/contracts/pavraAssistant";
import { PAVRA_SIDE_CHAT_PREFIX } from "@t3tools/contracts/pavraWorkspace";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, type LocatorSelectors } from "vite-plus/test/browser";
import { SidebarProvider } from "~/components/ui/sidebar";
import { environmentCatalog } from "~/connection/catalog";
import { connectionAtomRuntime } from "~/connection/runtime";
import "~/index.css";
import { environmentPresentations } from "~/state/presentation";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { projectEnvironment } from "~/state/projects";
import { environmentSession } from "~/state/session";
import { render } from "../../test/render";
import { AssistantEntry } from "./AssistantEntry";
import { AssistantMachinesView } from "./AssistantMachines";
import {
  PavraTaskBody,
  PavraTaskDialog,
  PavraTaskMetadata,
  PavraTaskProgress,
} from "./PavraTaskProgress";

const VIEWPORT = { width: 412, height: 915 } as const;

const HOST_ENV = EnvironmentId.make("env-host");
const MEMBER_ENV = EnvironmentId.make("env-member");
const HOST_MACHINE_ID = "a".repeat(64);
const MEMBER_MACHINE_ID = "b".repeat(64);
const TASK_ID = "c".repeat(64);
const MAIN_THREAD = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}main`);
const SIDE_THREAD = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}11111111-1111-4111-8111-111111111111`);
const SUPERVISOR_THREAD = ThreadId.make(`${PAVRA_SUPERVISOR_THREAD_PREFIX}mac`);
const WORKER_THREAD = ThreadId.make("pavra-worker-budget");
const HOST_STALE_WORKER = {
  threadId: ThreadId.make("pavra-worker-host-stale"),
  title: "Untrusted coordinator worker link",
};
const WORKER_TITLE =
  "Synthesize family Q4 budget workbook with reconciliation_sheet_2026_q4_final_verified_without_spaces_and_extra_audit_notes and highlighted duplicate line items";
const ISO = "2026-12-15T10:00:00.000Z";

type TestServerConfig = Pick<
  ServerConfig,
  | "pavraAssistant"
  | "pavraHost"
  | "pavraNode"
  | "pavraMachine"
  | "pavraMemberId"
  | "pavraTaskApprovals"
>;

const HOST_CONFIG: TestServerConfig = {
  pavraAssistant: true,
  pavraHost: {
    role: "coordinator",
    id: HOST_MACHINE_ID,
    name: "Spark",
    taskProgress: true,
    sideChatTasks: true,
  },
};

const MEMBER_CONFIG: TestServerConfig = {
  pavraMemberId: MEMBER_MACHINE_ID,
  pavraMachine: {
    role: "member",
    id: MEMBER_MACHINE_ID,
    name: "Mac",
    supervisorThreadId: SUPERVISOR_THREAD,
    taskProgress: true,
  },
};

function makePresentation(
  environmentId: EnvironmentId,
  label: string,
  serverConfig: TestServerConfig | null,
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
    connection: {
      phase,
      error: null,
      traceId: null,
    },
    serverConfig: serverConfig as EnvironmentPresentation["serverConfig"],
    refusedRouteIds: [],
  };
}

function makeTaskSummary(): PavraTaskSummary {
  return {
    id: TASK_ID,
    machineId: MEMBER_MACHINE_ID,
    machineName: "Mac",
    title: "Compile family budget",
    status: "completed",
    updatedAt: ISO,
    unreachable: false,
    history: [
      { status: "received", at: ISO },
      { status: "completed", at: ISO },
    ],
  };
}

function makeDetails(workers: PavraTaskDetails["workers"]): PavraTaskDetails {
  return {
    id: TASK_ID,
    machineId: MEMBER_MACHINE_ID,
    machineName: "Mac",
    status: "completed",
    updatedAt: ISO,
    history: [{ status: "completed", at: ISO }],
    text: "Long request instructions for compiling the spreadsheet.",
    result: "Long detailed report from the member supervisor.",
    workers,
  };
}

function seedRegistry(input: {
  readonly sourceRef: ScopedThreadRef;
  readonly task: PavraTaskSummary | string;
  readonly hostCanRead?: boolean;
  readonly memberCanRead?: boolean;
  readonly memberPhase?: "connected" | "offline";
  readonly memberWorkers?: PavraTaskDetails["workers"];
}) {
  const atoms: Array<Atom.Atom<unknown>> = [];
  const seed = <A,>(atom: Atom.Atom<A>, value: A, skipInitialRun = false) => {
    atoms.push(atom);
    return skipInitialRun
      ? Atom.initialValue(atom, value, { skipInitialRun: true })
      : Atom.initialValue(atom, value);
  };
  const presentations = new Map<EnvironmentId, EnvironmentPresentation>([
    [HOST_ENV, makePresentation(HOST_ENV, "Spark", HOST_CONFIG)],
    [
      MEMBER_ENV,
      makePresentation(MEMBER_ENV, "Mac", MEMBER_CONFIG, input.memberPhase ?? "connected"),
    ],
  ]);
  const supervisorRef = scopeThreadRef(MEMBER_ENV, SUPERVISOR_THREAD);
  const memberWorkers = input.memberWorkers ?? [{ threadId: WORKER_THREAD, title: WORKER_TITLE }];
  const memberDetails = makeDetails(memberWorkers);
  const memberLookup =
    typeof input.task === "string"
      ? {
          id: input.task,
          status: memberDetails.status!,
          updatedAt: memberDetails.updatedAt ?? null,
        }
      : input.task;
  const initialValues = [
    seed(connectionAtomRuntime, AsyncResult.success(Context.empty() as never), true),
    seed(
      environmentCatalog.catalogAtom,
      AsyncResult.success({ isReady: true, entries: new Map() }),
      true,
    ),
    seed(environmentPresentations.presentationsAtom, presentations),
    seed(projectEnvironment.pavraTaskDetails.permissionAtom(HOST_ENV), input.hostCanRead ?? true),
    seed(
      projectEnvironment.pavraTaskDetails.permissionAtom(MEMBER_ENV),
      input.memberCanRead ?? true,
    ),
    seed(projectEnvironment.pavraFetchDelivery.permissionAtom(HOST_ENV), false),
    seed(projectEnvironment.pavraAuthorizeDelivery.permissionAtom(HOST_ENV), false),
    seed(projectEnvironment.pavraFetchDelivery.permissionAtom(MEMBER_ENV), false),
    seed(projectEnvironment.pavraAuthorizeDelivery.permissionAtom(MEMBER_ENV), false),
    seed(
      projectEnvironment.pavraTaskDetailsAtom(supervisorRef, memberLookup),
      AsyncResult.success(memberDetails),
      true,
    ),
  ];
  if (
    input.sourceRef.environmentId !== supervisorRef.environmentId ||
    input.sourceRef.threadId !== supervisorRef.threadId
  ) {
    initialValues.push(
      seed(
        projectEnvironment.pavraTaskDetailsAtom(input.sourceRef, input.task),
        AsyncResult.success(makeDetails([HOST_STALE_WORKER])),
        true,
      ),
    );
  }
  const registry = AtomRegistry.make({ initialValues });
  for (const atom of atoms) registry.mount(atom);
  return {
    registry,
    [Symbol.dispose]() {
      registry.dispose();
    },
  };
}

function TaskDialogHarness({
  threadRef,
  task,
  onOpenThread,
  canCancel = false,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly task: PavraTaskSummary;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly canCancel?: boolean;
}) {
  const [selection, select] = useState<{
    readonly id: string;
    readonly confirm: boolean;
  } | null>({ id: task.id, confirm: false });
  if (!selection) return null;
  return (
    <PavraTaskDialog
      threadRef={threadRef}
      task={task}
      selection={selection}
      select={select}
      canCancel={canCancel}
      timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
      onOpenThread={onOpenThread}
    />
  );
}

async function expectSectionOrder(scope: LocatorSelectors) {
  const workers = scope.getByRole("heading", { name: "Project threads" });
  const report = scope.getByRole("heading", { name: "Task report" });
  const request = scope.getByRole("heading", { name: "Task request" });
  const history = scope.getByRole("heading", { name: "Task history" });
  await expect.element(workers).toBeVisible();
  await expect.element(report).toBeVisible();
  await expect.element(request).toBeVisible();
  await expect.element(history).toBeVisible();

  const workersRect = workers.element().getBoundingClientRect();
  const reportRect = report.element().getBoundingClientRect();
  const requestRect = request.element().getBoundingClientRect();
  const historyRect = history.element().getBoundingClientRect();
  expect(workersRect.bottom).toBeLessThanOrEqual(reportRect.top);
  expect(reportRect.bottom).toBeLessThanOrEqual(requestRect.top);
  expect(requestRect.bottom).toBeLessThanOrEqual(historyRect.top);
  return workersRect;
}

function expectWorkerLayoutContained(containerEl: Element, buttonEl: Element, labelEl: Element) {
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(VIEWPORT.width);

  const containerRect = containerEl.getBoundingClientRect();
  const rowRect = buttonEl.parentElement!.getBoundingClientRect();
  const buttonRect = buttonEl.getBoundingClientRect();
  const labelRect = labelEl.getBoundingClientRect();

  expect(containerRect.left).toBeGreaterThanOrEqual(-1);
  expect(containerRect.right).toBeLessThanOrEqual(VIEWPORT.width + 1);
  expect(containerEl.scrollWidth).toBeLessThanOrEqual(containerEl.clientWidth + 1);

  expect(buttonRect.width).toBeGreaterThan(0);
  expect(buttonRect.left).toBeGreaterThanOrEqual(containerRect.left - 1);
  expect(buttonRect.right).toBeLessThanOrEqual(Math.min(containerRect.right, rowRect.right) + 1);
  expect(buttonEl.scrollWidth).toBeLessThanOrEqual(buttonEl.clientWidth + 1);

  expect(labelEl.scrollWidth).toBeLessThanOrEqual(labelEl.clientWidth + 1);
  const lineHeight = Number.parseFloat(getComputedStyle(labelEl).lineHeight);
  expect(lineHeight).toBeGreaterThan(0);
  expect(labelRect.height).toBeLessThanOrEqual(lineHeight * 2 + 2);
  expect(labelEl.scrollHeight).toBeGreaterThan(labelEl.clientHeight);
}

describe("PavraTaskProgress worker thread navigation", () => {
  it.each([
    { label: "main chat", env: HOST_ENV, threadId: MAIN_THREAD },
    { label: "side chat", env: HOST_ENV, threadId: SIDE_THREAD },
    { label: "member supervisor", env: MEMBER_ENV, threadId: SUPERVISOR_THREAD },
  ])(
    "opens the member worker thread and closes PavraTaskDialog from $label without overflowing 412x915",
    async ({ env, threadId }) => {
      await page.viewport(VIEWPORT.width, VIEWPORT.height);
      const sourceRef = scopeThreadRef(env, threadId);
      const task = makeTaskSummary();
      const onOpenThread = vi.fn<(threadId: ThreadId, environmentId?: EnvironmentId) => void>();
      using seeded = seedRegistry({ sourceRef, task });
      await using _screen = await render(
        <RegistryContext value={seeded.registry}>
          <TaskDialogHarness threadRef={sourceRef} task={task} onOpenThread={onOpenThread} />
        </RegistryContext>,
      );

      const dialog = page.getByRole("dialog");
      await expect.element(dialog).toBeVisible();
      await expectSectionOrder(dialog);
      await expect
        .element(dialog.getByRole("button", { name: HOST_STALE_WORKER.title }))
        .not.toBeInTheDocument();

      const workerButton = dialog.getByRole("button", { name: WORKER_TITLE });
      await expect.element(workerButton).toBeVisible();
      expectWorkerLayoutContained(
        dialog.element(),
        workerButton.element(),
        dialog.getByText(WORKER_TITLE).element(),
      );

      await workerButton.click();

      expect(onOpenThread).toHaveBeenCalledTimes(1);
      expect(onOpenThread).toHaveBeenCalledWith(WORKER_THREAD, MEMBER_ENV);
      if (env === HOST_ENV) {
        expect(onOpenThread.mock.calls[0]?.[1]).not.toBe(HOST_ENV);
      }
      await expect.element(dialog).not.toBeInTheDocument();
    },
  );

  it("closes PavraTaskDialog from Close without navigating to the worker thread", async () => {
    await page.viewport(VIEWPORT.width, VIEWPORT.height);
    const sourceRef = scopeThreadRef(HOST_ENV, MAIN_THREAD);
    const task = makeTaskSummary();
    const onOpenThread = vi.fn<(threadId: ThreadId, environmentId?: EnvironmentId) => void>();
    using seeded = seedRegistry({ sourceRef, task });
    await using _screen = await render(
      <RegistryContext value={seeded.registry}>
        <TaskDialogHarness threadRef={sourceRef} task={task} onOpenThread={onOpenThread} />
      </RegistryContext>,
    );

    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByRole("button", { name: WORKER_TITLE })).toBeVisible();

    await dialog.getByRole("button", { name: "Close", exact: true }).click();

    await expect.element(dialog).not.toBeInTheDocument();
    expect(onOpenThread).not.toHaveBeenCalled();
  });

  it("opens the member worker thread from a historical task in PavraTaskBody without overflowing 412x915", async () => {
    await page.viewport(VIEWPORT.width, VIEWPORT.height);
    const sourceRef = scopeThreadRef(HOST_ENV, SIDE_THREAD);
    const onOpenThread = vi.fn<(threadId: ThreadId, environmentId?: EnvironmentId) => void>();
    using seeded = seedRegistry({ sourceRef, task: TASK_ID });
    await using screen = await render(
      <RegistryContext value={seeded.registry}>
        <div className="w-full space-y-4 p-4">
          <PavraTaskBody
            threadRef={sourceRef}
            task={TASK_ID}
            timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
            onOpenThread={onOpenThread}
          />
        </div>
      </RegistryContext>,
    );

    const workersRect = await expectSectionOrder(screen);
    const statusBadge = screen.getByText("Report received").first();
    await expect.element(statusBadge).toBeVisible();
    expect(statusBadge.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      workersRect.top,
    );
    await expect
      .element(screen.getByRole("button", { name: HOST_STALE_WORKER.title }))
      .not.toBeInTheDocument();

    const workerButton = screen.getByRole("button", { name: WORKER_TITLE });
    await expect.element(workerButton).toBeVisible();
    expectWorkerLayoutContained(
      screen.container.firstElementChild!,
      workerButton.element(),
      screen.getByText(WORKER_TITLE).element(),
    );

    await workerButton.click();

    expect(onOpenThread).toHaveBeenCalledTimes(1);
    expect(onOpenThread).toHaveBeenCalledWith(WORKER_THREAD, MEMBER_ENV);
    expect(onOpenThread.mock.calls[0]?.[1]).not.toBe(HOST_ENV);
  });

  it.each([
    { label: "member is offline", memberPhase: "offline" as const },
    { label: "member access is denied", memberCanRead: false },
    { label: "member returns no workers", memberWorkers: [] as PavraTaskDetails["workers"] },
  ])(
    "hides Project threads without rendering an empty panel when $label",
    async ({ label: _label, ...unavailable }) => {
      await page.viewport(VIEWPORT.width, VIEWPORT.height);
      const sourceRef = scopeThreadRef(HOST_ENV, MAIN_THREAD);
      const task = makeTaskSummary();
      const onOpenThread = vi.fn<(threadId: ThreadId, environmentId?: EnvironmentId) => void>();
      using seeded = seedRegistry({ sourceRef, task, ...unavailable });
      await using _screen = await render(
        <RegistryContext value={seeded.registry}>
          <TaskDialogHarness threadRef={sourceRef} task={task} onOpenThread={onOpenThread} />
        </RegistryContext>,
      );

      const dialog = page.getByRole("dialog");
      await expect.element(dialog).toBeVisible();
      await expect.element(dialog.getByRole("heading", { name: "Task report" })).toBeVisible();
      await expect.element(dialog.getByRole("heading", { name: "Task request" })).toBeVisible();
      await expect
        .element(dialog.getByRole("heading", { name: "Project threads" }))
        .not.toBeInTheDocument();
      await expect
        .element(dialog.getByRole("button", { name: WORKER_TITLE }))
        .not.toBeInTheDocument();
      await expect
        .element(dialog.getByRole("button", { name: HOST_STALE_WORKER.title }))
        .not.toBeInTheDocument();

      const sectionHeadings = [...dialog.element().querySelectorAll("section > h3")].map(
        (heading) => heading.textContent,
      );
      expect(sectionHeadings).toEqual(["Task report", "Task request", "Task history"]);
      expect(dialog.element().querySelector("ul")).toBeNull();
    },
  );
});

describe("Phase 1 2-tier Pavra UI (EN & ZH)", () => {
  const LINUX_ENV = EnvironmentId.make("env-linux");
  const LINUX_MACHINE_ID = "d".repeat(64);
  const REV_1 = "1".repeat(64);
  const REV_2 = "2".repeat(64);
  const REV_3 = "3".repeat(64);
  const DIRECT_LOCAL_TASK_ID = "4".repeat(64);
  const DIRECT_MAC_TASK_ID = "5".repeat(64);
  const LOCAL_WORKER_THREAD = ThreadId.make("pavra-worker-spark-sandbox");
  const MAC_WORKER_THREAD = ThreadId.make("pavra-worker-mac-builder");

  const HOST_2TIER_CONFIG: TestServerConfig = {
    pavraAssistant: true,
    pavraHost: {
      role: "coordinator",
      id: HOST_MACHINE_ID,
      name: "Spark",
      taskProgress: true,
      sideChatTasks: true,
      routines: true,
      deliveries: true,
      directWorkers: true,
      machineNotes: true,
    },
  };

  const MEMBER_2TIER_CONFIG: TestServerConfig = {
    pavraMemberId: MEMBER_MACHINE_ID,
    pavraNode: {
      role: "member",
      id: MEMBER_MACHINE_ID,
      name: "Mac",
      directWorkers: true,
      machineNotes: true,
      directDeliveries: true,
    },
  };

  const LEGACY_LINUX_CONFIG: TestServerConfig = {
    pavraMemberId: LINUX_MACHINE_ID,
    pavraMachine: {
      role: "member",
      id: LINUX_MACHINE_ID,
      name: "Linux",
      supervisorThreadId: ThreadId.make(`${PAVRA_SUPERVISOR_THREAD_PREFIX}linux`),
      taskProgress: true,
    },
  };

  it.each([
    { locale: "en", personalLabel: "Personal assistant", forbidden: /Machine supervisor/i },
    { locale: "zh", personalLabel: "个人助理", forbidden: /机器主管/ },
  ] as const)(
    "omits legacy Machine supervisor entries from AssistantEntry in bound mode ($locale)",
    async ({ locale, personalLabel, forbidden }) => {
      await page.viewport(1024, 915);
      const presentations = new Map<EnvironmentId, EnvironmentPresentation>([
        [HOST_ENV, makePresentation(HOST_ENV, "Spark", HOST_2TIER_CONFIG)],
        [MEMBER_ENV, makePresentation(MEMBER_ENV, "Mac", MEMBER_2TIER_CONFIG)],
        [LINUX_ENV, makePresentation(LINUX_ENV, "Linux", LEGACY_LINUX_CONFIG)],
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
          seed(connectionAtomRuntime, AsyncResult.success(Context.empty() as never), true),
          seed(
            environmentCatalog.catalogAtom,
            AsyncResult.success({ isReady: true, entries: new Map() }),
            true,
          ),
          seed(environmentPresentations.presentationsAtom, presentations),
          seed(primaryEnvironmentIdAtom, HOST_ENV),
        ],
      });
      for (const atom of atoms) registry.mount(atom);
      try {
        await using screen = await render(
          <RegistryContext value={registry}>
            <SidebarProvider defaultOpen>
              <div className="w-64">
                <AssistantEntry placement="sidebar" />
              </div>
            </SidebarProvider>
          </RegistryContext>,
          { locale },
        );
        await expect.element(screen.getByText(personalLabel)).toBeVisible();
        await expect.element(screen.getByText("Spark")).toBeVisible();
        expect(screen.container.textContent).not.toMatch(forbidden);
      } finally {
        registry.dispose();
      }
    },
  );

  it.each([
    {
      locale: "en",
      sandboxLabel: "Sandbox",
      approvalLabel: "Waiting for approval",
      inputLabel: "Waiting for input",
    },
    {
      locale: "zh",
      sandboxLabel: "沙箱",
      approvalLabel: "等待批准",
      inputLabel: "等待补充信息",
    },
  ] as const)(
    "renders @workerName, sandbox badge, waiting-for-approval/input indicators, and direct jump links ($locale)",
    async ({ locale, sandboxLabel, approvalLabel, inputLabel }) => {
      await page.viewport(VIEWPORT.width, VIEWPORT.height);
      const sourceRef = scopeThreadRef(HOST_ENV, MAIN_THREAD);
      const approvalTask: PavraTaskSummary = {
        id: DIRECT_MAC_TASK_ID,
        machineId: MEMBER_MACHINE_ID,
        machineName: "Mac",
        title: "Build Android release",
        status: "waiting",
        updatedAt: ISO,
        unreachable: false,
        workerName: "mac-builder",
        workerThreadId: MAC_WORKER_THREAD,
        workerKind: "project",
        pendingAttention: "approval",
      };
      const inputSandboxTask: PavraTaskSummary = {
        id: DIRECT_LOCAL_TASK_ID,
        machineId: HOST_MACHINE_ID,
        machineName: "Spark",
        title: "Draft travel budget",
        status: "waiting",
        updatedAt: ISO,
        unreachable: false,
        workerName: "budget-helper",
        workerThreadId: LOCAL_WORKER_THREAD,
        workerKind: "sandbox",
        pendingAttention: "input",
      };
      const macDetails: PavraTaskDetails = {
        id: DIRECT_MAC_TASK_ID,
        machineId: MEMBER_MACHINE_ID,
        machineName: "Mac",
        status: "waiting",
        updatedAt: ISO,
        text: "Build Android release",
        result: null,
        workers: [],
        workerName: "mac-builder",
        workerThreadId: MAC_WORKER_THREAD,
        workerKind: "project",
        pendingAttention: "approval",
      };

      const presentations = new Map<EnvironmentId, EnvironmentPresentation>([
        [HOST_ENV, makePresentation(HOST_ENV, "Spark", HOST_2TIER_CONFIG)],
        [MEMBER_ENV, makePresentation(MEMBER_ENV, "Mac", MEMBER_2TIER_CONFIG)],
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
          seed(connectionAtomRuntime, AsyncResult.success(Context.empty() as never), true),
          seed(
            environmentCatalog.catalogAtom,
            AsyncResult.success({ isReady: true, entries: new Map() }),
            true,
          ),
          seed(environmentPresentations.presentationsAtom, presentations),
          seed(projectEnvironment.pavraTaskDetails.permissionAtom(HOST_ENV), true),
          seed(projectEnvironment.pavraTaskDetails.permissionAtom(MEMBER_ENV), true),
          seed(projectEnvironment.pavraFetchDelivery.permissionAtom(HOST_ENV), false),
          seed(projectEnvironment.pavraAuthorizeDelivery.permissionAtom(HOST_ENV), false),
          seed(
            projectEnvironment.pavraTaskDetailsAtom(sourceRef, approvalTask),
            AsyncResult.success(macDetails),
            true,
          ),
        ],
      });
      for (const atom of atoms) registry.mount(atom);
      const onOpenThread = vi.fn<(threadId: ThreadId, environmentId?: EnvironmentId) => void>();

      try {
        await using screen = await render(
          <RegistryContext value={registry}>
            <div className="space-y-3 p-3">
              <PavraTaskMetadata
                task={approvalTask}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              />
              <PavraTaskMetadata
                task={inputSandboxTask}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              />
              <TaskDialogHarness
                threadRef={sourceRef}
                task={approvalTask}
                onOpenThread={onOpenThread}
              />
            </div>
          </RegistryContext>,
          { locale },
        );

        await expect.element(screen.getByText("@mac-builder").first()).toBeVisible();
        await expect.element(screen.getByText(approvalLabel).first()).toBeVisible();
        await expect.element(screen.getByText("@budget-helper")).toBeVisible();
        await expect.element(screen.getByText(sandboxLabel)).toBeVisible();
        await expect.element(screen.getByText(inputLabel)).toBeVisible();

        const dialog = page.getByRole("dialog");
        const directWorkerBtn = dialog.getByRole("button", {
          name: "@mac-builder · Build Android release",
        });
        await expect.element(directWorkerBtn).toBeVisible();
        await directWorkerBtn.click();
        expect(onOpenThread).toHaveBeenCalledWith(MAC_WORKER_THREAD, MEMBER_ENV);
      } finally {
        registry.dispose();
      }
    },
  );

  it.each([
    {
      locale: "en",
      localHostLabel: "Local host",
      gatewayLabel: "Direct worker gateway",
      notesButton: "Machine notes",
      saveButton: "Save notes",
      conflictText: "Machine notes changed elsewhere",
      keepDraftButton: "Keep my draft",
    },
    {
      locale: "zh",
      localHostLabel: "本机宿主",
      gatewayLabel: "直连工作网关",
      notesButton: "机器备注",
      saveButton: "保存备注",
      conflictText: "机器备注已在别处更改",
      keepDraftButton: "保留我的草稿",
    },
  ] as const)(
    "displays local coordinator + remote member and edits machine-notes with revision conflict handling ($locale)",
    async ({
      locale,
      localHostLabel,
      gatewayLabel,
      notesButton,
      saveButton,
      conflictText,
      keepDraftButton,
    }) => {
      await page.viewport(540, 915);
      const sourceRef = scopeThreadRef(HOST_ENV, MAIN_THREAD);
      const notesCalls: PavraMachineNotesRequest[] = [];
      let firstSave = true;

      const target = new PrimaryConnectionTarget({
        environmentId: HOST_ENV,
        label: "Spark",
        httpBaseUrl: "https://example.test",
        wsBaseUrl: "wss://example.test",
      });
      const rpcSession = {
        client: {
          [WS_METHODS.pavraMachineNotes]: (input: PavraMachineNotesRequest) =>
            Effect.sync((): PavraMachineNotesSnapshot => {
              notesCalls.push(input);
              if (input.action === "read") {
                return {
                  machineId: input.machineId,
                  machineName: "Mac",
                  content: "Proxy: 127.0.0.1:7897",
                  revision: REV_1,
                  conflict: false,
                };
              }
              if (firstSave) {
                firstSave = false;
                return {
                  machineId: input.machineId,
                  machineName: "Mac",
                  content: "Updated concurrently on Mac",
                  revision: REV_2,
                  conflict: true,
                };
              }
              return {
                machineId: input.machineId,
                machineName: "Mac",
                content: input.content,
                revision: REV_3,
                conflict: false,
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

      const FULL_SCOPES: readonly AuthEnvironmentScope[] = [
        AuthAccessReadScope,
        AuthAccessWriteScope,
        AuthOrchestrationReadScope,
        AuthOrchestrationOperateScope,
        AuthFilesystemReadScope,
        AuthFilesystemWriteScope,
      ];
      const sessionState = {
        authenticated: true,
        auth: { policy: "desktop-managed-local" },
        sessionMethod: "bearer-session-token",
        permissions: FULL_SCOPES,
      } as unknown as AuthSessionState;
      const httpClient = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(sessionState))),
      );
      const runtimeContext = Context.make(
        EnvironmentRegistry.EnvironmentRegistry,
        envRegistry,
      ).pipe(Context.add(HttpClient.HttpClient, httpClient));
      const preparedConnection = {
        environmentId: HOST_ENV,
        target,
        httpBaseUrl: "https://example.test",
        wsBaseUrl: "wss://example.test",
        authMode: "none" as const,
      };
      const overview: PavraWorkOverview = {
        threadId: MAIN_THREAD,
        machines: [
          { id: HOST_MACHINE_ID, name: "Spark", state: "local", lastContactAt: null },
          { id: MEMBER_MACHINE_ID, name: "Mac", state: "contacted", lastContactAt: ISO },
        ],
        reports: [],
        nextBeforeTaskId: null,
      };
      const presentations = new Map<EnvironmentId, EnvironmentPresentation>([
        [HOST_ENV, makePresentation(HOST_ENV, "Spark", HOST_2TIER_CONFIG)],
        [MEMBER_ENV, makePresentation(MEMBER_ENV, "Mac", MEMBER_2TIER_CONFIG)],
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
            environmentSession.preparedConnectionAtom(HOST_ENV),
            AsyncResult.success(Option.some(preparedConnection as never)),
            true,
          ),
          seed(
            environmentSession.transportSessionAtom(HOST_ENV),
            AsyncResult.success(Option.some(rpcSession as never)),
            true,
          ),
          seed(
            environmentSession.sessionStateAtom(HOST_ENV),
            AsyncResult.success(sessionState),
            true,
          ),
          seed(environmentPresentations.presentationsAtom, presentations),
          seed(
            projectEnvironment.pavraWorkOverviewAtom(sourceRef),
            AsyncResult.success(overview),
            true,
          ),
          seed(projectEnvironment.pavraMachineNotes.permissionAtom(HOST_ENV), true),
          seed(projectEnvironment.pavraTaskDetails.permissionAtom(HOST_ENV), true),
          seed(projectEnvironment.pavraTaskDetails.permissionAtom(MEMBER_ENV), true),
        ],
      });
      for (const atom of atoms) registry.mount(atom);

      const session = {
        threadRef: sourceRef,
        isCoordinator: true,
      } as unknown as AssistantSession;

      try {
        await using screen = await render(
          <RegistryContext value={registry}>
            <div className="p-4">
              <AssistantMachinesView
                session={session}
                tasks={[]}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                onOpenTask={() => {}}
              />
            </div>
          </RegistryContext>,
          { locale },
        );

        await expect.element(screen.getByText("Spark")).toBeVisible();
        await expect.element(screen.getByText(localHostLabel)).toBeVisible();
        await expect.element(screen.getByText("Mac")).toBeVisible();
        await expect.element(screen.getByText(gatewayLabel)).toBeVisible();

        // Click "Machine notes" for the second machine (Mac).
        const noteButtons = screen.getByRole("button", { name: notesButton });
        await noteButtons.nth(1).click();

        const dialog = page.getByRole("dialog");
        await expect.element(dialog).toBeVisible();
        const textarea = dialog.getByRole("textbox");
        await expect.element(textarea).toHaveValue("Proxy: 127.0.0.1:7897");

        await textarea.fill("Proxy: 127.0.0.1:7897\nRepo: /Users/oldpan/work");
        await dialog.getByRole("button", { name: saveButton }).click();

        // First save returns optimistic revision conflict -> user sees conflict banner and keeps draft.
        await expect.element(dialog.getByText(new RegExp(conflictText))).toBeVisible();
        await expect.element(dialog.getByText("Updated concurrently on Mac")).toBeVisible();
        await dialog.getByRole("button", { name: keepDraftButton }).click();

        // Second save retries with updated REV_2 revision and closes cleanly.
        await dialog.getByRole("button", { name: saveButton }).click();
        await expect.element(dialog).not.toBeInTheDocument();

        expect(notesCalls).toEqual([
          { action: "read", machineId: MEMBER_MACHINE_ID },
          {
            action: "save",
            machineId: MEMBER_MACHINE_ID,
            revision: REV_1,
            content: "Proxy: 127.0.0.1:7897\nRepo: /Users/oldpan/work",
          },
          {
            action: "save",
            machineId: MEMBER_MACHINE_ID,
            revision: REV_2,
            content: "Proxy: 127.0.0.1:7897\nRepo: /Users/oldpan/work",
          },
        ]);
      } finally {
        registry.dispose();
      }
    },
  );

  it("hides Machine notes button on older hosts that do not advertise machineNotes capability", async () => {
    await page.viewport(VIEWPORT.width, VIEWPORT.height);
    const sourceRef = scopeThreadRef(HOST_ENV, MAIN_THREAD);
    const legacyHostConfig: TestServerConfig = {
      pavraAssistant: true,
      pavraHost: {
        role: "coordinator",
        id: HOST_MACHINE_ID,
        name: "Spark",
        taskProgress: true,
        sideChatTasks: true,
        routines: true,
        deliveries: true,
        directWorkers: true,
      },
    };
    const overview: PavraWorkOverview = {
      threadId: MAIN_THREAD,
      machines: [
        { id: HOST_MACHINE_ID, name: "Spark", state: "local", lastContactAt: null },
        { id: MEMBER_MACHINE_ID, name: "Mac", state: "contacted", lastContactAt: ISO },
      ],
      reports: [],
      nextBeforeTaskId: null,
    };
    const presentations = new Map<EnvironmentId, EnvironmentPresentation>([
      [HOST_ENV, makePresentation(HOST_ENV, "Spark", legacyHostConfig)],
      [MEMBER_ENV, makePresentation(MEMBER_ENV, "Mac", LEGACY_LINUX_CONFIG)],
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
        seed(connectionAtomRuntime, AsyncResult.success(Context.empty() as never), true),
        seed(
          environmentCatalog.catalogAtom,
          AsyncResult.success({ isReady: true, entries: new Map() }),
          true,
        ),
        seed(environmentPresentations.presentationsAtom, presentations),
        seed(
          projectEnvironment.pavraWorkOverviewAtom(sourceRef),
          AsyncResult.success(overview),
          true,
        ),
        seed(projectEnvironment.pavraMachineNotes.permissionAtom(HOST_ENV), true),
      ],
    });
    for (const atom of atoms) registry.mount(atom);
    const session = {
      threadRef: sourceRef,
      isCoordinator: true,
    } as unknown as AssistantSession;
    try {
      await using screen = await render(
        <RegistryContext value={registry}>
          <div className="p-4">
            <AssistantMachinesView
              session={session}
              tasks={[]}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              onOpenTask={() => {}}
            />
          </div>
        </RegistryContext>,
        { locale: "en" },
      );
      await expect.element(screen.getByText("Spark")).toBeVisible();
      await expect.element(screen.getByText("Mac")).toBeVisible();
      expect(screen.container.textContent).not.toMatch(/Machine notes/i);
    } finally {
      registry.dispose();
    }
  });

  it.each([
    {
      locale: "en" as const,
      openSideLabel: "Open side chat",
      cancelLabel: "Request cancellation",
      confirmTitle: "Request cancellation?",
      manageNotice: "Started in a side chat. Open it for full history and goal links.",
    },
    {
      locale: "zh" as const,
      openSideLabel: "打开侧聊",
      cancelLabel: "请求取消",
      confirmTitle: "请求取消任务？",
      manageNotice: "此任务由侧聊发起。可打开该侧聊查看完整记录或关联目标。",
    },
  ])(
    "renders Main Chat hub side-chat origin badge, 1-click Open side chat, and unlocks cancel for side-chat tasks ($locale)",
    async ({ locale, openSideLabel, cancelLabel, confirmTitle, manageNotice }) => {
      await page.viewport(VIEWPORT.width, VIEWPORT.height);
      const sourceRef = scopeThreadRef(HOST_ENV, MAIN_THREAD);
      const sideOriginTask: PavraTaskSummary = {
        ...makeTaskSummary(),
        status: "working",
        originChatId: SIDE_THREAD,
        originChatTitle: "Mac build chat",
      };
      const ownMainTask: PavraTaskSummary = {
        ...makeTaskSummary(),
        id: "task-main-own",
        status: "working",
      };
      const onOpenThread = vi.fn();

      // Positive control: with canCancel={true}, Main Chat's own working task shows the
      // localized cancellation button by role.
      {
        using ownSeeded = seedRegistry({
          sourceRef,
          task: ownMainTask,
        });
        await using ownScreen = await render(
          <RegistryContext value={ownSeeded.registry}>
            <div className="p-4 space-y-4">
              <TaskDialogHarness
                threadRef={sourceRef}
                task={ownMainTask}
                canCancel={true}
                onOpenThread={onOpenThread}
              />
            </div>
          </RegistryContext>,
          { locale },
        );
        const ownCancelButton = page.getByRole("button", { name: cancelLabel });
        await expect.element(ownCancelButton).toBeVisible();
        expect(ownCancelButton.elements()).toHaveLength(1);
        void ownScreen;
      }

      const cancelCalls: Array<{ readonly threadId: ThreadId; readonly taskId: string }> = [];
      const target = new PrimaryConnectionTarget({
        environmentId: HOST_ENV,
        label: "Spark",
        httpBaseUrl: "https://example.test",
        wsBaseUrl: "wss://example.test",
      });
      const rpcSession = {
        client: {
          [WS_METHODS.pavraCancelTask]: (input: {
            readonly threadId: ThreadId;
            readonly taskId: string;
          }) =>
            Effect.sync(() => {
              cancelCalls.push(input);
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
        permissions: [
          AuthAccessReadScope,
          AuthAccessWriteScope,
          AuthOrchestrationReadScope,
          AuthOrchestrationOperateScope,
          AuthFilesystemReadScope,
          AuthFilesystemWriteScope,
        ] as readonly AuthEnvironmentScope[],
      } as unknown as AuthSessionState;
      const httpClient = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(sessionState))),
      );
      const runtimeContext = Context.make(
        EnvironmentRegistry.EnvironmentRegistry,
        envRegistry,
      ).pipe(Context.add(HttpClient.HttpClient, httpClient));
      const preparedConnection = {
        environmentId: HOST_ENV,
        target,
        httpBaseUrl: "https://example.test",
        wsBaseUrl: "wss://example.test",
        authMode: "none" as const,
      };
      const presentations = new Map<EnvironmentId, EnvironmentPresentation>([
        [HOST_ENV, makePresentation(HOST_ENV, "Spark", HOST_CONFIG)],
        [MEMBER_ENV, makePresentation(MEMBER_ENV, "Mac", MEMBER_CONFIG)],
      ]);
      const supervisorRef = scopeThreadRef(MEMBER_ENV, SUPERVISOR_THREAD);
      const memberDetails = makeDetails([{ threadId: WORKER_THREAD, title: WORKER_TITLE }]);
      const atoms: Array<Atom.Atom<unknown>> = [];
      const seed = <A,>(atom: Atom.Atom<A>, value: A, skipInitialRun = false) => {
        atoms.push(atom);
        return skipInitialRun
          ? Atom.initialValue(atom, value, { skipInitialRun: true })
          : Atom.initialValue(atom, value);
      };
      const cancelRegistry = AtomRegistry.make({
        initialValues: [
          seed(connectionAtomRuntime, AsyncResult.success(runtimeContext as never), true),
          seed(
            environmentCatalog.catalogAtom,
            AsyncResult.success({ isReady: true, entries: new Map() }),
            true,
          ),
          seed(
            environmentSession.preparedConnectionAtom(HOST_ENV),
            AsyncResult.success(Option.some(preparedConnection as never)),
            true,
          ),
          seed(
            environmentSession.transportSessionAtom(HOST_ENV),
            AsyncResult.success(Option.some(rpcSession as never)),
            true,
          ),
          seed(
            environmentSession.sessionStateAtom(HOST_ENV),
            AsyncResult.success(sessionState),
            true,
          ),
          seed(environmentPresentations.presentationsAtom, presentations),
          seed(projectEnvironment.pavraTaskDetails.permissionAtom(HOST_ENV), true),
          seed(projectEnvironment.pavraTaskDetails.permissionAtom(MEMBER_ENV), true),
          seed(projectEnvironment.pavraCancelTask.permissionAtom(HOST_ENV), true),
          seed(projectEnvironment.pavraFetchDelivery.permissionAtom(HOST_ENV), false),
          seed(projectEnvironment.pavraAuthorizeDelivery.permissionAtom(HOST_ENV), false),
          seed(projectEnvironment.pavraFetchDelivery.permissionAtom(MEMBER_ENV), false),
          seed(projectEnvironment.pavraAuthorizeDelivery.permissionAtom(MEMBER_ENV), false),
          seed(
            projectEnvironment.pavraTaskDetailsAtom(supervisorRef, sideOriginTask),
            AsyncResult.success(memberDetails),
            true,
          ),
          seed(
            projectEnvironment.pavraTaskDetailsAtom(sourceRef, sideOriginTask),
            AsyncResult.success(makeDetails([HOST_STALE_WORKER])),
            true,
          ),
        ],
      });
      for (const atom of atoms) cancelRegistry.mount(atom);
      try {
        await using screen = await render(
          <RegistryContext value={cancelRegistry}>
            <div className="p-4 space-y-4">
              <PavraTaskMetadata
                task={sideOriginTask}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              />
              <TaskDialogHarness
                threadRef={sourceRef}
                task={sideOriginTask}
                canCancel={true}
                onOpenThread={onOpenThread}
              />
            </div>
          </RegistryContext>,
          { locale },
        );

        await expect.element(screen.getByText("Mac build chat").first()).toBeVisible();
        await expect.element(screen.getByText(manageNotice)).toBeVisible();
        // Phase 1B: with canCancel={true}, Main Chat unlocks Cancel for side-chat tasks
        // while keeping the 1-click Open side chat button.
        const cancelButton = page.getByRole("button", { name: cancelLabel });
        await expect.element(cancelButton).toBeVisible();
        expect(cancelButton.elements()).toHaveLength(1);
        const openButtons = page.getByRole("button", { name: openSideLabel });
        await expect.element(openButtons).toBeVisible();
        expect(openButtons.elements()).toHaveLength(1);

        // Clicking Request cancellation -> Confirm dispatches pavraCancelTask from Main Chat.
        await cancelButton.click();
        await expect.element(page.getByText(confirmTitle)).toBeVisible();
        await page.getByRole("button", { name: cancelLabel }).click();
        await vi.waitFor(() => {
          expect(cancelCalls).toEqual([{ threadId: MAIN_THREAD, taskId: sideOriginTask.id }]);
        });
      } finally {
        cancelRegistry.dispose();
      }

      // Also verify clicking 1-click Open side chat invokes onOpenThread with SIDE_THREAD.
      using seeded = seedRegistry({
        sourceRef,
        task: sideOriginTask,
      });
      await using openScreen = await render(
        <RegistryContext value={seeded.registry}>
          <div className="p-4 space-y-4">
            <TaskDialogHarness
              threadRef={sourceRef}
              task={sideOriginTask}
              canCancel={true}
              onOpenThread={onOpenThread}
            />
          </div>
        </RegistryContext>,
        { locale },
      );
      await page.getByRole("button", { name: openSideLabel }).click();
      expect(onOpenThread).toHaveBeenCalledWith(SIDE_THREAD, HOST_ENV);
      void openScreen;
    },
  );

  it.each([
    {
      locale: "en" as const,
      approveOnceLabel: "Approve once",
      allowForTaskLabel: "Allow for this task",
      denyLabel: "Deny",
      sendAnswerLabel: "Send answer",
    },
    {
      locale: "zh" as const,
      approveOnceLabel: "允许一次",
      allowForTaskLabel: "本次任务允许",
      denyLabel: "拒绝",
      sendAnswerLabel: "发送回答",
    },
  ])(
    "renders inline approval and user-input cards in PavraTaskProgress and relays decisions via pavraRespondTaskRequest ($locale)",
    async ({ locale, approveOnceLabel, allowForTaskLabel, denyLabel, sendAnswerLabel }) => {
      await page.viewport(VIEWPORT.width, VIEWPORT.height);
      const sourceRef = scopeThreadRef(HOST_ENV, MAIN_THREAD);
      const respondCalls: PavraTaskRespondInput[] = [];
      const target = new PrimaryConnectionTarget({
        environmentId: HOST_ENV,
        label: "Spark",
        httpBaseUrl: "https://example.test",
        wsBaseUrl: "wss://example.test",
      });
      let failNextRespond = false;
      let refreshedTasks: readonly PavraTaskSummary[] = [];
      let refreshedDetails: PavraTaskDetails | null = null;
      const rpcSession = {
        client: {
          [WS_METHODS.pavraRespondTaskRequest]: (input: PavraTaskRespondInput) =>
            failNextRespond
              ? Effect.fail(new OrchestrationDispatchCommandError({ message: "stale request" }))
              : Effect.sync(() => {
                  respondCalls.push(input);
                }),
          [WS_METHODS.pavraSubscribeTasks]: () => Stream.make(refreshedTasks),
          [WS_METHODS.pavraTaskDetails]: () =>
            refreshedDetails
              ? Effect.succeed(refreshedDetails)
              : Effect.fail(new OrchestrationDispatchCommandError({ message: "no details" })),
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
        permissions: [
          AuthAccessReadScope,
          AuthAccessWriteScope,
          AuthOrchestrationReadScope,
          AuthOrchestrationOperateScope,
          AuthFilesystemReadScope,
          AuthFilesystemWriteScope,
        ] as readonly AuthEnvironmentScope[],
      } as unknown as AuthSessionState;
      const httpClient = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(sessionState))),
      );
      const runtimeContext = Context.make(
        EnvironmentRegistry.EnvironmentRegistry,
        envRegistry,
      ).pipe(Context.add(HttpClient.HttpClient, httpClient));
      const preparedConnection = {
        environmentId: HOST_ENV,
        target,
        httpBaseUrl: "https://example.test",
        wsBaseUrl: "wss://example.test",
        authMode: "none" as const,
      };
      const approvalHostConfig: TestServerConfig = {
        ...HOST_CONFIG,
        pavraTaskApprovals: true,
        pavraHost: {
          ...HOST_CONFIG.pavraHost!,
          taskApprovals: true,
        },
      };

      const approvalTask: PavraTaskSummary = {
        ...makeTaskSummary(),
        id: "d".repeat(64),
        status: "waiting",
        originChatId: SIDE_THREAD,
        originChatTitle: "Mac side chat",
        pendingAttention: "approval",
        pendingRequest: {
          requestId: "req-inline-approve",
          attention: "approval",
          kind: "command",
          title: "Run unit tests",
          summary: "Execute test suite on Mac",
          command: "pnpm test",
        },
      };
      const inputTask: PavraTaskSummary = {
        ...makeTaskSummary(),
        id: "e".repeat(64),
        status: "waiting",
        pendingAttention: "input",
        pendingRequest: {
          requestId: "req-inline-input",
          attention: "input",
          kind: "user-input",
          title: "Choose build flavor",
          summary: "Select the target flavor to continue",
          questions: [
            {
              id: "flavor",
              question: "Which build flavor?",
              options: [{ label: "debug" }, { label: "release" }],
            },
          ],
        },
      };

      const makeSeeded = (
        tasks: readonly PavraTaskSummary[],
        hostConfig: TestServerConfig,
        extraInitialValues?: ReadonlyArray<ReturnType<typeof Atom.initialValue>>,
      ) => {
        const presentations = new Map<EnvironmentId, EnvironmentPresentation>([
          [HOST_ENV, makePresentation(HOST_ENV, "Spark", hostConfig)],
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
              environmentSession.preparedConnectionAtom(HOST_ENV),
              AsyncResult.success(Option.some(preparedConnection as never)),
              true,
            ),
            seed(
              environmentSession.transportSessionAtom(HOST_ENV),
              AsyncResult.success(Option.some(rpcSession as never)),
              true,
            ),
            seed(
              environmentSession.sessionStateAtom(HOST_ENV),
              AsyncResult.success(sessionState),
              true,
            ),
            seed(environmentPresentations.presentationsAtom, presentations),
            seed(projectEnvironment.pavraTaskDetails.permissionAtom(HOST_ENV), true),
            seed(projectEnvironment.pavraCancelTask.permissionAtom(HOST_ENV), true),
            seed(projectEnvironment.pavraRespondTaskRequest.permissionAtom(HOST_ENV), true),
            seed(projectEnvironment.pavraFetchDelivery.permissionAtom(HOST_ENV), false),
            seed(projectEnvironment.pavraAuthorizeDelivery.permissionAtom(HOST_ENV), false),
            seed(projectEnvironment.pavraTasksAtom(sourceRef), AsyncResult.success(tasks), true),
            ...(extraInitialValues ?? []),
          ],
        });
        for (const atom of atoms) registry.mount(atom);
        return registry;
      };

      // 1. Approval card in Main Chat for a Side Chat's remote Mac task (only Spark Coordinator paired).
      const approvalRegistry = makeSeeded([approvalTask], approvalHostConfig);
      try {
        await using screen = await render(
          <RegistryContext value={approvalRegistry}>
            <PavraTaskProgress
              tasksSupported={true}
              threadRef={sourceRef}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              onOpenThread={() => {}}
            />
          </RegistryContext>,
          { locale },
        );
        await expect.element(screen.getByText("pnpm test")).toBeVisible();
        await expect.element(screen.getByRole("button", { name: approveOnceLabel })).toBeVisible();
        await expect.element(screen.getByRole("button", { name: denyLabel })).toBeVisible();
        await screen.getByRole("button", { name: allowForTaskLabel }).click();
        expect(respondCalls).toEqual([
          {
            threadId: MAIN_THREAD,
            taskId: approvalTask.id,
            requestId: "req-inline-approve",
            decision: "approve_for_task",
            assistantThreadId: MAIN_THREAD,
          },
        ]);
      } finally {
        approvalRegistry.dispose();
      }

      // 2. User-input card with selectable options.
      respondCalls.length = 0;
      const inputRegistry = makeSeeded([inputTask], approvalHostConfig);
      try {
        await using screen = await render(
          <RegistryContext value={inputRegistry}>
            <PavraTaskProgress
              tasksSupported={true}
              threadRef={sourceRef}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              onOpenThread={() => {}}
            />
          </RegistryContext>,
          { locale },
        );
        await expect.element(screen.getByText("Which build flavor?")).toBeVisible();
        await screen.getByRole("button", { name: "release" }).click();
        await screen.getByRole("button", { name: sendAnswerLabel }).click();
        expect(respondCalls).toEqual([
          {
            threadId: MAIN_THREAD,
            taskId: inputTask.id,
            requestId: "req-inline-input",
            answers: { flavor: "release" },
            assistantThreadId: MAIN_THREAD,
          },
        ]);
      } finally {
        inputRegistry.dispose();
      }

      // 3. Older server without pavraTaskApprovals hides inline approval buttons gracefully.
      const legacyRegistry = makeSeeded([approvalTask], HOST_CONFIG);
      try {
        await using screen = await render(
          <RegistryContext value={legacyRegistry}>
            <PavraTaskProgress
              tasksSupported={true}
              threadRef={sourceRef}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              onOpenThread={() => {}}
            />
          </RegistryContext>,
          { locale },
        );
        await expect.element(screen.getByText("Compile family budget")).toBeVisible();
        expect(screen.getByRole("button", { name: approveOnceLabel }).elements()).toHaveLength(0);
      } finally {
        legacyRegistry.dispose();
      }

      // 4. Truncated/unsubmittable user_input omits Send answer form and shows open-worker notice.
      const truncatedInputTask: PavraTaskSummary = {
        ...makeTaskSummary(),
        id: "f".repeat(64),
        status: "waiting",
        pendingAttention: "input",
        pendingRequest: {
          requestId: "req-truncated-input",
          attention: "input",
          kind: "user-input",
          title: "Many questions",
          summary: "Too many questions for inline reply",
          inlineSubmitSupported: false,
        },
      };
      const truncatedRegistry = makeSeeded([truncatedInputTask], approvalHostConfig);
      try {
        await using screen = await render(
          <RegistryContext value={truncatedRegistry}>
            <PavraTaskProgress
              tasksSupported={true}
              threadRef={sourceRef}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              onOpenThread={() => {}}
            />
          </RegistryContext>,
          { locale },
        );
        await expect
          .element(
            screen.getByText(
              locale === "zh"
                ? "请打开工作线程回复此请求。"
                : "Open the worker thread to answer this request.",
            ),
          )
          .toBeVisible();
        expect(screen.getByRole("button", { name: sendAnswerLabel }).elements()).toHaveLength(0);
        await expect.element(screen.getByRole("button", { name: denyLabel })).toBeVisible();
      } finally {
        truncatedRegistry.dispose();
      }

      // 5. PavraTaskDialog hides redundant taskHint when actionable inline approval card is present,
      //    and failed pavraRespondTaskRequest triggers task/details refresh so stale cards clear cleanly.
      failNextRespond = true;
      const clearedApprovalTask: PavraTaskSummary = {
        ...makeTaskSummary(),
        id: approvalTask.id,
        status: "working",
        ...(approvalTask.originChatId !== undefined
          ? { originChatId: approvalTask.originChatId }
          : {}),
        ...(approvalTask.originChatTitle !== undefined
          ? { originChatTitle: approvalTask.originChatTitle }
          : {}),
      };
      refreshedTasks = [clearedApprovalTask];
      refreshedDetails = {
        id: approvalTask.id,
        machineId: approvalTask.machineId,
        machineName: approvalTask.machineName,
        status: "working",
        text: approvalTask.title,
        result: null,
        workers: [],
      };
      const refreshDetailsAtom = projectEnvironment.pavraTaskDetailsAtom(sourceRef, approvalTask);
      const stringKeyedDetailsAtom = projectEnvironment.pavraTaskDetailsAtom(
        sourceRef,
        approvalTask.id,
      );
      expect(refreshDetailsAtom).not.toBe(stringKeyedDetailsAtom);
      const dialogRegistry = makeSeeded([approvalTask], approvalHostConfig, [
        Atom.initialValue(
          refreshDetailsAtom,
          AsyncResult.success({
            id: approvalTask.id,
            machineId: approvalTask.machineId,
            machineName: approvalTask.machineName,
            status: "waiting" as const,
            text: approvalTask.title,
            result: null,
            workers: [],
            pendingAttention: "approval" as const,
            ...(approvalTask.pendingRequest !== undefined
              ? { pendingRequest: approvalTask.pendingRequest }
              : {}),
          }),
          { skipInitialRun: true },
        ),
      ]);
      dialogRegistry.mount(refreshDetailsAtom);
      const originalRefresh = dialogRegistry.refresh.bind(dialogRegistry);
      const refreshedAtoms: Array<Atom.Atom<unknown>> = [];
      vi.spyOn(dialogRegistry, "refresh").mockImplementation((atom: Atom.Atom<unknown>) => {
        refreshedAtoms.push(atom);
        return originalRefresh(atom);
      });
      try {
        await using screen = await render(
          <RegistryContext value={dialogRegistry}>
            <PavraTaskProgress
              tasksSupported={true}
              threadRef={sourceRef}
              timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
              onOpenThread={() => {}}
            />
          </RegistryContext>,
          { locale },
        );
        await screen.getByRole("button", { name: new RegExp(approvalTask.title) }).click();
        const dialog = page.getByRole("dialog");
        await expect.element(dialog).toBeVisible();
        // Actionable inline card is rendered inside the dialog; redundant generic taskHint is hidden.
        expect(dialog.element().textContent).not.toContain(
          locale === "zh" ? "在对应机器上确认或处理。" : "Approve or answer on the machine.",
        );
        await dialog.getByRole("button", { name: approveOnceLabel }).click();
        // Failed respond triggers task/details refresh on the exact mounted summary-keyed detailsAtom
        // (not the unmounted string-keyed fallback atom) and clears the stale approval card cleanly.
        await expect
          .poll(() => dialog.getByRole("button", { name: approveOnceLabel }).elements().length)
          .toBe(0);
        expect(refreshedAtoms).toContain(projectEnvironment.pavraTasksAtom(sourceRef));
        expect(refreshedAtoms).toContain(refreshDetailsAtom);
        expect(refreshedAtoms).not.toContain(stringKeyedDetailsAtom);
      } finally {
        failNextRespond = false;
        dialogRegistry.dispose();
      }
    },
  );

  it("resets cancellation submitting state on success so a resumed worker can be cancelled again while the dialog stays open (P3-2)", async () => {
    await page.viewport(540, 915);
    const sourceRef = scopeThreadRef(HOST_ENV, MAIN_THREAD);
    const cancelCalls: Array<{ readonly threadId: ThreadId; readonly taskId: string }> = [];
    const target = new PrimaryConnectionTarget({
      environmentId: HOST_ENV,
      label: "Spark",
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    });
    const rpcSession = {
      client: {
        [WS_METHODS.pavraCancelTask]: (input: {
          readonly threadId: ThreadId;
          readonly taskId: string;
        }) =>
          Effect.sync(() => {
            cancelCalls.push(input);
            return {};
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
    const FULL_SCOPES: readonly AuthEnvironmentScope[] = [
      AuthAccessReadScope,
      AuthAccessWriteScope,
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
      AuthFilesystemReadScope,
      AuthFilesystemWriteScope,
    ];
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
      environmentId: HOST_ENV,
      target,
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
      authMode: "none" as const,
    };
    const workingTask: PavraTaskSummary = {
      ...makeTaskSummary(),
      status: "working",
      workerName: "mac-builder",
      workerKind: "project",
    };
    const details: PavraTaskDetails = {
      ...makeDetails([]),
      status: "working",
    };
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
          environmentSession.preparedConnectionAtom(HOST_ENV),
          AsyncResult.success(Option.some(preparedConnection as never)),
          true,
        ),
        seed(
          environmentSession.transportSessionAtom(HOST_ENV),
          AsyncResult.success(Option.some(rpcSession as never)),
          true,
        ),
        seed(
          environmentSession.sessionStateAtom(HOST_ENV),
          AsyncResult.success(sessionState),
          true,
        ),
        seed(
          environmentPresentations.presentationsAtom,
          new Map([[HOST_ENV, makePresentation(HOST_ENV, "Spark", HOST_CONFIG)]]),
        ),
        seed(projectEnvironment.pavraTaskDetails.permissionAtom(HOST_ENV), true),
        seed(projectEnvironment.pavraCancelTask.permissionAtom(HOST_ENV), true),
        seed(
          projectEnvironment.pavraTaskDetailsAtom(sourceRef, workingTask),
          AsyncResult.success(details),
          true,
        ),
      ],
    });
    for (const atom of atoms) registry.mount(atom);
    try {
      await using _screen = await render(
        <RegistryContext value={registry}>
          <PavraTaskDialog
            threadRef={sourceRef}
            timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
            onOpenThread={() => {}}
            task={workingTask}
            selection={{ id: workingTask.id, confirm: true }}
            select={() => {}}
            canCancel={true}
          />
        </RegistryContext>,
        { locale: "en" },
      );
      const dialog = page.getByRole("dialog");
      const confirmBtn = dialog.getByRole("button", { name: "Request cancellation" });
      await expect.element(confirmBtn).toBeVisible();
      await confirmBtn.click();
      await expect.poll(() => cancelCalls.length).toBe(1);
      // Button must re-enable after success (submitting reset to false) so a resumed worker can be cancelled again.
      await expect.element(confirmBtn).toBeEnabled();
      await confirmBtn.click();
      await expect.poll(() => cancelCalls.length).toBe(2);
    } finally {
      registry.dispose();
    }
  });
});
