import { RegistryContext } from "@effect/atom-react";
import {
  PrimaryConnectionTarget,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  PAVRA_ASSISTANT_THREAD_PREFIX,
  PAVRA_SIDE_CHAT_PREFIX,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  ThreadId,
  type PavraTaskDetails,
  type PavraTaskSummary,
  type ScopedThreadRef,
  type ServerConfig,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, type LocatorSelectors } from "vite-plus/test/browser";
import { environmentCatalog } from "~/connection/catalog";
import { connectionAtomRuntime } from "~/connection/runtime";
import "~/index.css";
import { environmentPresentations } from "~/state/presentation";
import { projectEnvironment } from "~/state/projects";
import { render } from "../../test/render";
import { PavraTaskBody, PavraTaskDialog } from "./PavraTaskProgress";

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
  "pavraAssistant" | "pavraHost" | "pavraMachine" | "pavraMemberId"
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
}: {
  readonly threadRef: ScopedThreadRef;
  readonly task: PavraTaskSummary;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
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
      canCancel={false}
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
