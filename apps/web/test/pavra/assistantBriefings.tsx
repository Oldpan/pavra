import { createMemoryHistory } from "@tanstack/react-router";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraTaskSummary, PavraWorkOverview } from "@t3tools/contracts/pavraAssistant";
import type { PavraJournal } from "@t3tools/contracts/pavraJournal";
import type { PavraRoutineUpdate, PavraRoutinesSnapshot } from "@t3tools/contracts/pavraRoutines";
import type { PavraFetchDelivery } from "@t3tools/contracts/pavraWork";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import "~/index.css";
import { startMainAppLocationTracking } from "~/components/sidebar/mainAppLocation";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  dispatchedCommands,
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
} from "../fakeEnvironment";
import { render } from "../render";

const thread = threadWithHistory("pavra-assistant-side-00000000-0000-4000-8000-000000000024", 0);
const threadId = thread.id;
const updatedAt = "2026-12-15T04:35:00.000Z";
const member = {
  id: "c".repeat(64),
  name: "Build laptop",
  state: "contacted" as const,
  lastContactAt: updatedAt,
};
const report: PavraTaskSummary = {
  id: "b".repeat(64),
  machineId: member.id,
  machineName: member.name,
  status: "completed",
  title: "Check the upgrade",
  reportPreview: "All checks passed",
  updatedAt,
  unreachable: false,
  deliveryCount: 2,
};
const file = {
  id: "a".repeat(64),
  name: "report.txt",
  mimeType: "text/plain",
  sizeBytes: 3,
  sha256: "7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed",
};
const view: PavraWorkspace = {
  version: 1,
  revision: 1,
  goalTracking: true,
  mainThreadId: ThreadId.make("pavra-assistant-main"),
  displayName: "Pavra",
  preferences: "",
  spaces: [],
  goals: [],
  saved: [],
  reactions: [],
  chats: [{ threadId, title: "Android", spaceId: null, archived: false, updatedAt }],
  activity: { threadId, proposals: [], events: [], links: [] },
  tracking: { threadId, suggestions: [], watches: [], checks: [] },
  results: { threadId, items: [] },
};
const proposal = {
  id: "1".repeat(64),
  machineId: member.id,
  machineName: member.name,
  text: "Run a nightly upgrade test and report regressions.",
  schedule: {
    startAt: "2035-01-12T12:00:00.000Z",
    repeat: "daily" as const,
    timeZone: "Asia/Shanghai",
  },
  createdAt: updatedAt,
};
const routines: PavraRoutinesSnapshot = { threadId, revision: 3, items: [], proposals: [proposal] };
const entry = {
  id: "e".repeat(64),
  reason: "report" as const,
  source: { kind: "task" as const, taskId: report.id },
  title: "Clean install passed",
  detail: "Installed and verified.",
  updatedAt,
};
const journal: PavraJournal = {
  threadId,
  revision: "2".repeat(64),
  preferences: {
    autoNotes: true,
    autoBriefs: true,
    importantReminders: true,
    quietFrom: 0,
    quietUntil: 0,
  },
  notes: [],
  shared: [],
  reminders: [],
  topics: [],
  feed: [entry],
  ideas: [
    {
      ...entry,
      id: "3".repeat(64),
      title: "Compare the last two versions",
      reason: "followUp",
      detail: "Repeat the installation steps on both builds.",
    },
  ],
  briefing: { focus: "install", read: [], feedback: [] },
};

const button = (name: string) => page.getByRole("button", { name, exact: true });
const dialog = page.getByRole("dialog");
async function closeDialog() {
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
}

async function mount(stack: AsyncDisposableStack) {
  const writes: unknown[] = [];
  const record = (input: unknown) =>
    Effect.sync(() => {
      writes.push(input);
    });
  const live = <A,>(value: A) => Stream.concat(Stream.make(value), Stream.never);
  const overview: PavraWorkOverview = {
    threadId,
    machines: [
      { id: "a".repeat(64), name: "Legacy host", state: "local", lastContactAt: null },
      member,
    ],
    reports: [report],
    nextBeforeTaskId: null,
  };
  stack.use(answerRpc(WS_METHODS.pavraSubscribeWorkspace, () => live(view)));
  stack.use(answerRpc(WS_METHODS.pavraSubscribeTasks, () => live([report])));
  stack.use(answerRpc(WS_METHODS.pavraSubscribeJournal, () => live(journal)));
  stack.use(answerRpc(WS_METHODS.pavraSubscribeRoutines, () => live(routines)));
  stack.use(answerRpc(WS_METHODS.pavraWorkOverview, () => Effect.succeed(overview)));
  stack.use(
    answerRpc(WS_METHODS.pavraTaskDetails, () =>
      Effect.succeed({
        ...report,
        text: report.title,
        result: report.reportPreview,
        deliveries: [file, { ...file, id: "d".repeat(64), name: "another.txt" }],
        workers: [],
      }),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.pavraFetchDelivery, (input: PavraFetchDelivery) =>
      record(input).pipe(Effect.as({ ...input, data: "b25l" })),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.pavraUpdateRoutine, (input: PavraRoutineUpdate) =>
      record(input).pipe(Effect.as({ ...routines, revision: 4, proposals: [] })),
    ),
  );
  stack.use(answerRpc(WS_METHODS.pavraUpdateJournal, record));
  stack.use(answerRpc(WS_METHODS.pavraDispatchTask, record));
  stack.use(answerRpc(WS_METHODS.pavraUpdateWorkspace, record));
  stack.use(
    installFakeEnvironment([thread], {
      assistant: {
        pavraWorkspace: true,
        pavraJournal: true,
        pavraHost: {
          role: "coordinator",
          name: "Host",
          id: "a".repeat(64),
          taskProgress: true,
          sideChatTasks: true,
          routines: true,
          deliveries: true,
        },
      },
      settings: { pavraAssistantModel: thread.modelSelection },
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: ["/" + ENVIRONMENT_ID + "/" + threadId] }),
  );
  await router.load();
  stack.use({ [Symbol.dispose]: startMainAppLocationTracking(router) });
  stack.use(await render(<AppRoot router={router} />, { router: false, locale: false }));
  await expect.element(page.getByRole("button", { name: /Review schedule/ })).toBeVisible();
  return writes;
}

export async function reviewBriefingAndSchedule() {
  await page.viewport(320, 720);
  await using stack = new AsyncDisposableStack();
  const writes = await mount(stack);
  const root = document.documentElement;
  const previous = root.style.fontSize;
  stack.defer(() => {
    root.style.fontSize = previous;
  });
  root.style.fontSize = "125%";
  await page.getByRole("button", { name: /Assistant status/ }).click();
  await button("My machines").click();
  await expect.element(dialog.getByText(member.name, { exact: true }).first()).toBeVisible();
  await expect.element(dialog.getByText("Legacy host", { exact: true })).not.toBeInTheDocument();
  await closeDialog();
  await button("Activity feed").click();
  await button("Feedback · " + entry.title).click();
  await page.getByRole("menuitem", { name: "Read later" }).click();
  await vi.waitFor(() =>
    expect(writes).toEqual([
      {
        threadId,
        revision: journal.revision,
        change: { action: "briefFeedback", itemId: entry.id, kind: "later" },
      },
    ]),
  );
  await button("Ideas").click();
  await button("Feedback · " + journal.ideas[0]!.title).click();
  await page.getByRole("menuitem", { name: "Review a machine task" }).click();
  await expect.element(dialog).toBeVisible();
  await closeDialog();
  await button("Chat").click();
  await page.getByRole("button", { name: /Review schedule/ }).click();
  await expect.element(dialog.getByText(proposal.text, { exact: true })).toBeVisible();
  const confirm = button("Authorize recurring work");
  await expect.element(confirm).toBeEnabled();
  // A scrollable section can overflow even if the dialog itself still fits.
  for (const el of dialog.element().querySelectorAll("div,section,main")) {
    if (el.clientWidth > 0 && /^(scroll|auto)$/.test(getComputedStyle(el).overflowY)) {
      expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth + 2);
    }
  }
  expect(writes).toHaveLength(1);
  await confirm.click();
  await vi.waitFor(() =>
    expect(writes.slice(1)).toEqual([
      {
        threadId,
        revision: routines.revision,
        change: { action: "decide", decision: "accept", id: proposal.id },
      },
    ]),
  );
  expect(dispatchedCommands().filter((c) => c.type === "message.dispatch")).toEqual([]);
}

export async function retrieveSelectedDelivery() {
  await page.viewport(393, 887);
  await using stack = new AsyncDisposableStack();
  const writes = await mount(stack);
  await button("Library").click();
  await button("Results").click();
  await button(report.title).click();
  await expect.element(dialog.getByText("another.txt", { exact: true })).toBeVisible();
  expect(writes).toEqual([]);
  await button("Retrieve via assistant · " + file.name).click();
  await expect.element(dialog.getByText("Retrieved", { exact: true })).toBeInTheDocument();
  await button("Run again").click();
  await button("Review task").click();
  await expect.element(button("Send task now")).toBeEnabled();
  await closeDialog();
  expect(writes).toEqual([{ threadId, taskId: report.id, deliveryId: file.id, offset: 0 }]);
  expect(dispatchedCommands().filter((c) => c.type === "message.dispatch")).toEqual([]);
}
