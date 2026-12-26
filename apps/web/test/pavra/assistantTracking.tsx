import { createMemoryHistory } from "@tanstack/react-router";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraTaskSummary, PavraWorkQuery } from "@t3tools/contracts/pavraAssistant";
import type {
  PavraWorkspace,
  PavraWorkspaceFrame,
  PavraWorkspaceUpdate,
} from "@t3tools/contracts/pavraWorkspace";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { workspaceFrame } from "@t3tools/shared/pavra/workspaceFrames";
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

// These exercises share the same app driver and router as the other ChatView tests.
const thread = threadWithHistory("pavra-assistant-side-00000000-0000-4000-8000-000000000015", 0);
const threadId = thread.id;
const goalId = "00000000-0000-4000-8000-000000000016";
const createdAt = "2026-12-15T08:00:00.000Z";
const schedule = {
  startAt: "2035-01-12T12:00:00.000Z",
  timeZone: "Asia/Shanghai",
  repeat: "daily" as const,
};
const suggestion = {
  id: "c".repeat(64),
  title: "Prepare Android release",
  action: "createTracked" as const,
  goalId,
  createdAt,
  schedule,
  staleDays: 3 as const,
};
const view: PavraWorkspace = {
  version: 1,
  revision: 10,
  goalTracking: true,
  mainThreadId: ThreadId.make("pavra-assistant-main"),
  displayName: "Pavra",
  preferences: "",
  spaces: [],
  saved: [],
  reactions: [],
  goals: [],
  chats: [{ threadId, title: "Android", archived: false, updatedAt: createdAt, spaceId: null }],
  activity: { threadId, links: [], events: [], proposals: [] },
  tracking: { threadId, suggestions: [suggestion], watches: [], checks: [] },
  results: { threadId, items: [] },
};
const active: PavraWorkspace = {
  ...view,
  revision: 11,
  tracking: {
    threadId,
    suggestions: [],
    watches: [{ goalId, schedule, staleDays: 3, paused: false, nextAt: schedule.startAt }],
    checks: [],
  },
  goals: [
    {
      id: goalId,
      title: suggestion.title,
      detail: "",
      completed: false,
      source: null,
      spaceId: null,
      updatedAt: createdAt,
      suggested: true,
    },
  ],
};

async function mountAssistant(stack: AsyncDisposableStack, withMachines = false) {
  stack.use(
    installFakeEnvironment([thread], {
      assistant: {
        pavraWorkspace: true,
        ...(withMachines && {
          pavraMachine: {
            role: "coordinator" as const,
            name: "Spark",
            supervisorThreadId: ThreadId.make("pavra-supervisor-spark"),
            taskProgress: true as const,
            sideChatTasks: true as const,
          },
        }),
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
}

export async function confirmSideChatTracking() {
  await page.viewport(390, 844);
  await using stack = new AsyncDisposableStack();
  const confirmed = Promise.withResolvers<PavraWorkspaceFrame>();
  const writes: PavraWorkspaceUpdate[] = [];
  using _stream = answerRpc(WS_METHODS.pavraSubscribeWorkspace, () =>
    Stream.make(view).pipe(
      Stream.concat(Stream.fromEffect(Effect.promise(() => confirmed.promise))),
      Stream.concat(Stream.never),
    ),
  );
  using _save = answerRpc(WS_METHODS.pavraUpdateWorkspace, (input: PavraWorkspaceUpdate) =>
    Effect.sync(() => {
      writes.push(input);
      if (input.change.action === "decidePlan") confirmed.resolve(workspaceFrame(view, active));
    }),
  );

  await mountAssistant(stack);
  await page.getByRole("button", { name: /Review checks/ }).click();
  const dialog = page.getByRole("dialog");
  await expect
    .element(dialog.getByText("Create goal and check progress", { exact: true }))
    .toBeVisible();
  await expect.element(dialog.getByText(/3 days/)).toBeVisible();
  expect(writes).toEqual([]);
  await dialog.getByRole("button", { name: "Confirm change" }).click();
  await vi.waitFor(() =>
    expect(writes).toEqual([
      {
        threadId,
        revision: 10,
        change: { action: "decidePlan", proposalId: suggestion.id, decision: "accept" },
      },
    ]),
  );
  await expect
    .element(dialog.getByRole("button", { name: "Confirm change" }))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await page.getByRole("button", { name: "Goals", exact: true }).click();
  await page.getByText(suggestion.title, { exact: true }).click();
  await expect.element(dialog.getByText("Suggested by assistant", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Check now", exact: true }).click();
  await vi.waitFor(() =>
    expect(writes.slice(1)).toEqual([
      { threadId, revision: 11, change: { action: "controlGoalWatch", goalId, response: "check" } },
    ]),
  );
  await dialog.getByRole("button", { name: "Change schedule" }).click();
  await expect.element(dialog.getByLabelText("Date", { exact: true })).toHaveValue("2035-01-12");
  await expect.element(dialog.getByLabelText("Time of day", { exact: true })).toHaveValue("20:00");
  await dialog.getByRole("button", { name: "7 days", exact: true }).click();
  await dialog.getByRole("button", { name: "Save schedule" }).click();
  await vi.waitFor(() =>
    expect(writes[2]).toEqual({
      threadId,
      revision: 11,
      change: { action: "setGoalWatch", goalId, schedule, staleDays: 7 },
    }),
  );
  expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toEqual([]);
}

export async function retainSideChatReport() {
  await page.viewport(320, 720);
  await using stack = new AsyncDisposableStack();
  const earlier: PavraTaskSummary = {
    id: "a".repeat(64),
    machineId: "1".repeat(64),
    status: "completed",
    machineName: "Mac",
    title: "Earlier test",
    reportPreview: "Earlier report",
    unreachable: false,
    updatedAt: null,
  };
  const latest = {
    ...earlier,
    id: "b".repeat(64),
    title: "Latest test",
    reportPreview: "Installed and upgraded.",
    updatedAt: createdAt,
  };
  const source = { kind: "task" as const, taskId: latest.id };
  const withResult: PavraWorkspace = {
    ...active,
    results: {
      threadId,
      items: [
        {
          id: "d".repeat(64),
          source,
          goalId,
          kind: "report",
          title: latest.title,
          preview: latest.reportPreview,
          updatedAt: createdAt,
        },
      ],
    },
  };
  const writes: PavraWorkspaceUpdate[] = [];
  const queries: PavraWorkQuery[] = [];
  using _stream = answerRpc(WS_METHODS.pavraSubscribeWorkspace, () =>
    Stream.make(withResult).pipe(Stream.concat(Stream.never)),
  );
  using _tasks = answerRpc(WS_METHODS.pavraSubscribeTasks, () =>
    Stream.make([latest]).pipe(Stream.concat(Stream.never)),
  );
  using _overview = answerRpc(WS_METHODS.pavraWorkOverview, (input: PavraWorkQuery) =>
    Effect.sync(() => {
      queries.push(input);
      return {
        threadId,
        machines: [
          { id: "1".repeat(64), name: "Connected Mac", state: "unknown", lastContactAt: null },
        ],
        reports: input.beforeTaskId ? [earlier] : [latest],
        nextBeforeTaskId: input.beforeTaskId ? null : latest.id,
      };
    }),
  );
  using _save = answerRpc(WS_METHODS.pavraUpdateWorkspace, (input: PavraWorkspaceUpdate) =>
    Effect.sync(() => {
      writes.push(input);
    }),
  );
  await mountAssistant(stack, true);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.getByRole("button", { name: /Assistant status/ }).click();
  await expect.element(button("My machines")).toBeVisible();
  expect(queries).toEqual([]);
  await button("My machines").click();
  await expect.element(page.getByText("Connected Mac", { exact: true })).toBeVisible();
  await expect.element(page.getByText("No contact yet", { exact: true })).toBeVisible();
  await button("Back to assistant status").click();
  await expect.element(button("My machines")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await button("Library").click();
  await button("Results").click();
  await expect.element(page.getByText("All reports on this page are saved.")).toBeInTheDocument();
  await button("Older reports").click();
  await expect.element(page.getByText(earlier.title, { exact: true })).toBeVisible();
  expect(queries.at(-1)).toEqual({ threadId, beforeTaskId: latest.id });
  expect(queries.every((query) => query.threadId === threadId)).toBe(true);
  expect(writes).toEqual([]);
  await button("Save result").click();
  await vi.waitFor(() =>
    expect(writes).toEqual([
      {
        threadId,
        revision: 11,
        change: {
          action: "saveResult",
          source: { kind: "task", taskId: earlier.id },
          goalId: null,
        },
      },
    ]),
  );
  expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toEqual([]);
}
