import { createMemoryHistory } from "@tanstack/react-router";
import {
  ThreadId,
  WS_METHODS,
  type PavraWorkspace,
  type PavraWorkspaceFrame,
  type PavraWorkspaceUpdate,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { workspaceFrame } from "@t3tools/shared/pavra/workspaceFrames";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import "~/index.css";
import { startMainAppLocationTracking } from "./sidebar/mainAppLocation";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  dispatchedCommands,
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";
import {
  reviewBriefingAndSchedule,
  retrieveSelectedDelivery,
} from "../../test/pavra/assistantBriefings";
import { confirmSideChatTracking, retainSideChatReport } from "../../test/pavra/assistantTracking";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

async function openBootstrapThread(codex: Record<string, unknown>) {
  await page.viewport(1360, 850);
  const thread = { ...threadWithHistory("thread-bootstrap", 0), title: "New thread" };
  const environment = installFakeEnvironment([thread], {
    providers: [codex, CLAUDE_PROVIDER],
    acceptCommands: true,
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  return {
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
    },
  };
}

// `t3` in a folder makes one empty thread there on Codex, whether or not Codex is installed.
it("the empty thread the server made on Codex uses the agent that is set up", async () => {
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    message: "Codex CLI (`codex`) is not installed or not on PATH.",
    setup: { canAuthenticate: true, canInstall: true },
  });

  await expect.element(page.getByRole("button", { name: /Opus 4\.6/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "GPT-5.4", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText(/Codex is not set up/)).not.toBeInTheDocument();

  await expect
    .element(page.getByRole("button", { name: "Toggle thread details panel" }))
    .toBeVisible();

  // The first message goes to the agent the composer shows.
  const editor = page.getByTestId("composer-editor");
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("hello{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        modelSelection: expect.objectContaining({ instanceId: CLAUDE_PROVIDER.instanceId }),
      }),
    ),
  );
});

it("keeps Codex while it is still being checked", async () => {
  // The first status before a check reads as not installed, but is not known yet.
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
  });

  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
});

it.each(["first use", "signed out"])(
  "keeps the personal assistant in its own conversation through setup (%s)",
  async (scenario) => {
    const expired = scenario === "signed out";
    await page.viewport(expired ? 1380 : 414, expired ? 880 : 896);
    const thread = threadWithHistory(
      expired ? "pavra-assistant-expired" : "pavra-assistant-setup",
      expired ? 2 : 0,
    );
    const grok = {
      ...CODEX_PROVIDER,
      driver: "cursor",
      instanceId: "cursor",
      displayName: "Grok Build",
      models: [{ slug: "grok-test", name: "Grok Test", isCustom: false, capabilities: null }],
    };
    const expected = expired
      ? { instanceId: "cursor", model: "grok-test" }
      : { instanceId: "codex", model: "gpt-5.5" };
    using _environment = installFakeEnvironment([thread], {
      assistant: true,
      acceptCommands: true,
      ...(expired
        ? {
            settings: {
              pavraAssistantModel: thread.modelSelection,
              defaultModelSelection: expected,
              providerInstances: { cursor: { driver: "cursor", enabled: true } },
            },
            providers: [{ ...CODEX_PROVIDER, auth: { status: "unauthenticated" } }, grok],
          }
        : { providers: [CODEX_PROVIDER, CLAUDE_PROVIDER] }),
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const history = createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] });
    const router = getRouter(history);
    await router.load();
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };
    await using _app = await render(<AppRoot router={router} />, { router: false });
    const setup = page.getByRole("button", { name: "Complete setup" });
    const editor = page.getByTestId("composer-editor");
    await expect.element(setup).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Toggle thread details panel" }))
      .not.toBeInTheDocument();
    expect(document.querySelector("[data-thread-details-card]")).toBeNull();
    await expect.element(editor).not.toBeInTheDocument();
    const starter = page.getByRole("button", { name: "Plan my day" });
    await expect.element(starter).not.toBeInTheDocument();
    if (expired) {
      await expect
        .element(page.getByText(`${thread.id}: question 1`, { exact: true }).first())
        .toBeVisible();
    }
    const modelLabel = expired ? /Grok Test/ : /GPT-5\.5/;
    await expect.element(page.getByText(/Grok Test|GPT-5\./)).not.toBeInTheDocument();
    await setup.click();
    if (expired) {
      await expect.element(page.getByText(/The saved model is unavailable/)).toBeVisible();
    }
    await page
      .getByRole("button", { name: expired ? "gpt-5.4" : "Choose a model", exact: true })
      .click();
    await page.getByRole("option", { name: modelLabel }).click();
    await expect.element(page.getByRole("button", { name: modelLabel })).toBeVisible();
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect.element(page.getByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
    if (!expired) {
      await starter.click();
      await vi.waitFor(() => {
        expect(editor.element().textContent).toContain("Help me plan today.");
        expect(editor.element().contains(document.activeElement)).toBe(true);
      });
      await page.getByRole("button", { name: "Get to know me" }).click();
      expect(editor.element().textContent).toContain("Help me plan today.");
      expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(
        false,
      );
      await userEvent.keyboard("{Control>}a{/Control}{Backspace}");
    }
    const expand = page.getByRole("button", { name: "Expand composer" });
    if (expand.query()) await expand.click();
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText(/Grok Test|GPT-5\./)).not.toBeInTheDocument();
    await userEvent.click(editor);
    await userEvent.keyboard("hello{Enter}");
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "message.dispatch",
          threadId: thread.id,
          modelSelection: expect.objectContaining(expected),
        }),
      ),
    );
    expect(
      dispatchedCommands().some((command) => command.type === "thread.model-selection.set"),
    ).toBe(false);
  },
);

it("keeps a personal plan bound to its review card when the workspace changes", async () => {
  const thread = threadWithHistory("pavra-assistant-side-00000000-0000-4000-8000-000000000007", 0);
  const threadId = thread.id;
  const timestamp = "2026-12-14T08:30:00.000Z";
  const mainThreadId = ThreadId.make("pavra-assistant-main");
  const id = "00000000-0000-4000-8000-000000000003";
  const updatedAt = timestamp;
  const plan = {
    id: "a".repeat(64),
    goalId: id,
    action: "setReminder" as const,
    createdAt: timestamp,
    title: "Review the Android build",
    schedule: {
      startAt: "2035-01-11T01:00:00.000Z",
      timeZone: "Asia/Shanghai",
      repeat: "weekly" as const,
    },
  };
  const activity = {
    threadId,
    proposals: [plan],
    events: [{ action: "create" as const, goalId: id, revision: 2, at: timestamp }],
    links: [],
  };
  const view: PavraWorkspace = {
    version: 1,
    revision: 4,
    goalTracking: true,
    mainThreadId,
    displayName: "Pavra",
    preferences: "",
    chats: [{ threadId, title: "Android", archived: false, spaceId: null, updatedAt }],
    spaces: [],
    saved: [],
    reactions: [],
    goals: [
      {
        id,
        title: plan.title,
        spaceId: null,
        detail: "Test the signed app on Mac",
        completed: false,
        updatedAt,
        source: null,
      },
    ],
    activity,
  };
  const changed = Promise.withResolvers<PavraWorkspaceFrame>();
  const decided = Promise.withResolvers<PavraWorkspaceFrame>();
  const writes: PavraWorkspaceUpdate[] = [];
  using _workspace = answerRpc(WS_METHODS.pavraSubscribeWorkspace, () =>
    Stream.make(view).pipe(
      Stream.concat(Stream.fromEffect(Effect.promise(() => changed.promise))),
      Stream.concat(Stream.fromEffect(Effect.promise(() => decided.promise))),
      Stream.concat(Stream.never),
    ),
  );
  using _write = answerRpc(WS_METHODS.pavraUpdateWorkspace, (input: PavraWorkspaceUpdate) =>
    Effect.sync(() => {
      writes.push(input);
    }),
  );
  using _environment = installFakeEnvironment([thread], {
    assistant: { pavraWorkspace: true },
    settings: { pavraAssistantModel: thread.modelSelection },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: ["/" + ENVIRONMENT_ID + "/" + threadId] }),
  );
  await router.load();
  using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };
  // AppRoot owns the memory router and its locale provider.
  await using _app = await render(<AppRoot router={router} />, { router: false, locale: false });
  await page.getByRole("button", { name: /Review suggestion/ }).click();
  const confirm = page.getByRole("button", { name: "Confirm change" });
  await expect.element(confirm).toBeVisible();
  expect(writes).toEqual([]);
  const incoming = {
    ...plan,
    id: "e".repeat(64),
    title: "A separate suggestion",
    action: "create" as const,
    goalId: "00000000-0000-4000-8000-000000000006",
  };
  const concurrent: PavraWorkspace = {
    ...view,
    revision: 5,
    activity: { ...activity, proposals: [incoming, { ...plan, stale: true }] },
  };
  changed.resolve(workspaceFrame(view, concurrent));
  await expect.element(confirm).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  await vi.waitFor(() =>
    expect(writes).toEqual([
      {
        threadId,
        revision: 5,
        change: { action: "decidePlan", proposalId: plan.id, decision: "dismiss" },
      },
    ]),
  );
  decided.resolve(
    workspaceFrame(concurrent, {
      ...concurrent,
      revision: 6,
      activity: { ...activity, proposals: [incoming] },
    }),
  );
  const reviewNext = page
    .getByRole("dialog")
    .getByRole("button", { name: /Review suggestion.*A separate suggestion/ });
  await expect.element(reviewNext).toBeVisible();
  await expect.element(confirm).not.toBeInTheDocument();
  await reviewNext.click();
  await expect
    .element(page.getByRole("dialog").getByText(incoming.title, { exact: true }))
    .toBeVisible();
  await confirm.click();
  await vi.waitFor(() =>
    expect(writes.slice(1)).toEqual([
      {
        threadId,
        revision: 6,
        change: { action: "decidePlan", proposalId: incoming.id, decision: "accept" },
      },
    ]),
  );
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it(
  "confirms and edits recurring checks in a side chat without dispatching",
  confirmSideChatTracking,
);
it(
  "queries machines on demand and retains a past report in the originating chat",
  retainSideChatReport,
);
it(
  "keeps feedback, draft work and schedule authorization separate in a side chat",
  reviewBriefingAndSchedule,
);
it(
  "retrieves only the requested file and previews a rerun without sending it",
  retrieveSelectedDelivery,
);
